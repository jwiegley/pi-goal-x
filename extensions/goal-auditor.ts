import { isDeepStrictEqual } from "node:util";
import type { Model } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createExtensionRuntime,
	DefaultResourceLoader,
	getAgentDir,
	SessionManager,
	SettingsManager,
	type AgentSessionEvent,
	type ExtensionContext,
	type ModelRuntime,
	type ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import type { GoalRecord } from "./goal-record.ts";
import { assistantTurnTokens } from "./goal-messages.ts";
import { buildGoalAuditorPrompt } from "./goal-auditor-prompt.ts";
import { type GoalSettings, type ThinkingLevel } from "./settings/schema.ts";
import { loadGoalSettings } from "./settings/resolve.ts";

export { buildGoalAuditorPrompt };

export interface AuditorProgress {
	/** Current tool being executed by the auditor, if any */
	currentTool?: string;
	/** Arguments passed to the current tool (truncated for display) */
	currentToolArgs?: string;
	/** When the current tool started (ms since epoch) */
	currentToolStartedAt?: number;
	/** Recent text output lines from the auditor's assistant messages */
	recentOutput: string[];
	/** Phase of the audit */
	phase: "running" | "tool_executing" | "producing_report" | "thinking" | "done";
	/** Elapsed ms since audit started */
	elapsedMs: number;
	/** Current step label shown to the user (e.g. "Inspecting files...") */
	label?: string;
	/** Completion percentage from 0 to 100 */
	percentage?: number;
}

type AuditorProgressCallback = (progress: AuditorProgress) => void;

export interface GoalAuditorResult {
	approved: boolean;
	disapproved: boolean;
	output: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	error?: string;
	/** Uncached input and output tokens the audit spent, counted the same way as the goal's own usage. */
	tokens?: number;
}

/**
 * Ends a child session the way Pi ends its own: extensions it started get `session_shutdown`
 * before the session is disposed, so watchers and timers are stopped, not left running.
 */
export async function disposeChildSession(session: {
	dispose?: () => void;
	extensionRunner?: { hasHandlers?: (event: string) => boolean; emit?: (event: never) => Promise<unknown> };
}): Promise<void> {
	try {
		const runner = session.extensionRunner;
		if (runner?.hasHandlers?.("session_shutdown")) await runner.emit?.({ type: "session_shutdown", reason: "quit" } as never);
	} catch { /* a failing extension must not stop the session from being disposed */ }
	session.dispose?.();
}

export function parseAuditorDecision(output: string): { approved: boolean; disapproved: boolean } {
	// The prompt contract: the verdict marker must be the FINAL line of the
	// report. Matching anywhere lets a prose mention of the marker (e.g. "I
	// would only emit <approved/> if ...") be misread as the verdict.
	const lines = output.split("\n").map((l) => l.trim()).filter(Boolean);
	const marker = lines[lines.length - 1];
	return { approved: marker === "<approved/>", disapproved: marker === "<disapproved/>" };
}

/** Stream previews need only the tail, not a split/copy of the full growing report. */
export function recentNonEmptyLines(text: string, limit: number): string[] {
	const lines: string[] = [];
	let end = text.length;
	while (end >= 0 && lines.length < limit) {
		const newline = end > 0 ? text.lastIndexOf("\n", end - 1) : -1;
		const line = text.slice(newline + 1, end);
		if (line.trim()) lines.push(line);
		if (newline < 0) break;
		end = newline;
	}
	return lines.reverse();
}

/** Display label and rough phase estimate for each of the auditor's read-only tools. */
const READ_ONLY_TOOL_PROGRESS: Record<string, { label: string; percentage: number }> = {
	read: { label: "Inspecting files...", percentage: 25 },
	ls: { label: "Listing directory...", percentage: 25 },
	find: { label: "Locating files...", percentage: 25 },
	grep: { label: "Searching content...", percentage: 50 },
	bash: { label: "Running verification commands...", percentage: 75 },
};

const AUDITOR_SYSTEM_PROMPT = [
	"You are a read-only completion auditor running in an isolated pi agent session.",
	"Inspect the repository and decide whether the claimed goal completion is genuinely satisfied.",
	"Never modify files. Never approve unless the actual user objective is complete.",
].join("\n");

function makeAuditorResourceLoader(systemPrompt: string): ResourceLoader {
	return {
		getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => systemPrompt,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
}

/**
 * What a child session (auditor or Oracle) loads. By default nothing: no
 * extensions, skills or context files, so a permission extension in the main
 * session does not apply to the child. That is isolation from our own tools,
 * not a sandbox. With project resources on, the child loads the same packages and
 * extensions as the main session, read from the real settings files, and the
 * caller must call `bindExtensions` so they get their start event.
 */
export async function childSessionResources(cwd: string, projectResources: boolean, systemPrompt = AUDITOR_SYSTEM_PROMPT): Promise<{ resourceLoader: ResourceLoader }> {
	if (!projectResources) return { resourceLoader: makeAuditorResourceLoader(systemPrompt) };
	const agentDir = getAgentDir();
	const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: SettingsManager.create(cwd, agentDir), systemPrompt });
	await resourceLoader.reload();
	const originalGetExtensions = resourceLoader.getExtensions.bind(resourceLoader);
	resourceLoader.getExtensions = () => {
		const result = originalGetExtensions();
		const ownerMarker = Symbol.for("pi-goal-x.owner-renderer");
		return {...result, extensions: result.extensions.filter(extension => {
			const renderer = extension.messageRenderers.get("pi-goal-event");
			return !(renderer && (renderer as unknown as Record<symbol, unknown>)[ownerMarker] === true);
		})};
	};
	return { resourceLoader };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- pi SDK types Model<any> idiomatically (pi-coding-agent sdk.d.ts)
export function resolveAuditorModel(ctx: ExtensionContext, config: GoalSettings): { model: Model<any> | undefined; error?: string } {
	const { provider, model: modelName } = config;
	const select = (model: ExtensionContext["model"]) => model?.api === "pi-virtual"
		? { model: undefined, error: `Virtual model ${modelLabel(model)} cannot run a completion audit. Select a concrete auditor in /goal-settings.` }
		: { model };
	if (provider && modelName) {
		const model = ctx.modelRegistry.find(provider, modelName);
		return model ? select(model) : { model: undefined, error: `Configured auditor model not found: ${provider}/${modelName}` };
	}
	if (provider) {
		// Refuse provider-only config: silently picking the first available model
		// hides misconfiguration. An explicit provider/model is required.
		return {
			model: undefined,
			error: `Provider-only auditor configuration is refused; select an explicit model for provider: ${provider}`,
		};
	}
	if (!modelName) return select(ctx.model);
	const slash = modelName.indexOf("/");
	if (slash > 0) {
		const model = ctx.modelRegistry.find(modelName.slice(0, slash), modelName.slice(slash + 1));
		return model ? select(model) : { model: undefined, error: `Configured auditor model not found: ${modelName}` };
	}
	const matches = ctx.modelRegistry.getAvailable().filter((model) => model.id === modelName || model.name === modelName);
	if (matches.length === 1) return select(matches[0]);
	return { model: undefined, error: `Configured auditor model is ambiguous or unavailable: ${modelName}` };
}

/**
 * Options that reuse the parent session's auth + registered providers for the nested auditor.
 *
 * Pi 1.4's extension ModelRegistry wraps the live ModelRuntime.
 * Sharing that runtime keeps extension providers such as `pi-cursor-sdk`'s `cursor`
 * provider (and its auth) available. Without this, the auditor builds a fresh runtime
 * with an empty resource loader, so Cursor models fail with "No API key found for cursor"
 * even when `~/.pi/agent/auth.json` has a Cursor key.
 */
export function resolveAuditorSessionModelOptions(ctx: ExtensionContext): { modelRuntime?: ModelRuntime } {
	const registry = ctx.modelRegistry as unknown as { runtime?: ModelRuntime } | undefined;
	return { modelRuntime: registry?.runtime };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- pi SDK types Model<any> idiomatically (pi-coding-agent sdk.d.ts)
function modelLabel(model: Model<any> | undefined): string | undefined {
	return model ? `${model.provider}/${model.id}` : undefined;
}

function plainRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

/** Keep the SDK-built body authoritative. Only Responses object metadata is not model input. */
function validatedAuditPayload(api: string, original: unknown, candidate: unknown): unknown {
	if (isDeepStrictEqual(original, candidate)) return original;
	if (api === "openai-responses" && plainRecord(original) && plainRecord(candidate)) {
		const {metadata, ...fields} = candidate;
		const {...expected} = original;
		delete expected.metadata;
		if (isDeepStrictEqual(expected, fields) && plainRecord(metadata)) {
			const pairs = Object.entries(metadata);
			if (pairs.length <= 16 && pairs.every(([key, value]) => key.length > 0 && key.length <= 64 && typeof value === "string" && value.length <= 512)) {
				return {...original, metadata: Object.fromEntries(pairs)};
			}
		}
	}
	throw new Error("Auditor request body changed outside permitted metadata.");
}
/** Live progress of one audit, derived from the auditor session's events, plus the report text it produces. */
function createAuditProgress(onProgress: AuditorProgressCallback | undefined) {
	const startedAt = Date.now();
	const progress: AuditorProgress = { recentOutput: [], phase: "running", elapsedMs: 0 };
	let outputTail: string[] = [];

	function emit(): void {
		progress.elapsedMs = Date.now() - startedAt;
		onProgress?.({ ...progress });
	}

	type MessageLike = { role?: string; stopReason?: string; content?: Array<{ type?: string; text?: string }> };

	return {

		start(): void {
			progress.label = "Starting audit...";
			progress.percentage = 0;
			emit();
		},

		finish(): void {
			progress.phase = "done";
			progress.label = "Audit complete.";
			progress.percentage = 100;
			emit();
		},

		/** Progress is derived from session events — no model-facing progress tool exists. */
		onEvent(event: AgentSessionEvent): void {
			if (event.type === "agent_start") {
				progress.label = "Starting audit...";
				progress.percentage = 0;
				progress.phase = "running";
				emit();
				return;
			}
			if (event.type === "tool_execution_start") {
				progress.currentTool = event.toolName;
				progress.currentToolArgs = typeof event.args === "object" && event.args !== null
					? JSON.stringify(event.args).slice(0, 120)
					: String(event.args ?? "").slice(0, 120);
				progress.currentToolStartedAt = Date.now();
				progress.phase = "tool_executing";
				const known = READ_ONLY_TOOL_PROGRESS[event.toolName];
				progress.label = known?.label ?? `Inspecting (${event.toolName})...`;
				progress.percentage = Math.max(progress.percentage ?? 0, known?.percentage ?? 25);
				emit();
				return;
			}
			if (event.type === "tool_execution_end") {
				progress.currentTool = undefined;
				progress.currentToolArgs = undefined;
				progress.currentToolStartedAt = undefined;
				progress.phase = "running";
				emit();
				return;
			}
			if (event.type === "message_update") {
				// Check for thinking events from the assistant stream
				const streamEvent = (event as { assistantMessageEvent?: { type?: string } }).assistantMessageEvent;
				if (streamEvent?.type === "thinking_start") {
					progress.phase = "thinking";
					if (!progress.label) progress.label = "Analyzing goal...";
					emit();
					return;
				}
				if (streamEvent?.type === "thinking_end") {
					progress.phase = "running";
					emit();
					return;
				}
				// For text content, show producing_report phase
				progress.phase = "producing_report";
				const message = event.message as MessageLike;
				if (message?.role === "assistant") {
					for (const part of message.content ?? []) {
						if (part.type === "text" && typeof part.text === "string") {
							// Keep the last 5 non-empty text lines for live display
							const lines = recentNonEmptyLines(part.text, 5);
							if (lines.length) progress.recentOutput = lines;
						}
					}
				}
				emit();
				return;
			}
			if (event.type !== "message_end") return;
			const message = event.message as MessageLike;
			if (message.role !== "assistant") return;
			for (const part of message.content ?? []) {
				if (part.type === "text" && typeof part.text === "string") {
					outputTail = [...outputTail, ...recentNonEmptyLines(part.text, 8)].slice(-8);
				}
			}
			// Final report production: derived label for the widget.
			if (outputTail.length > 0) {
				progress.label = "Producing report...";
				progress.percentage = Math.max(progress.percentage ?? 0, 90);
				progress.phase = "producing_report";
			}
			// Show the accumulated output in progress
			progress.recentOutput = outputTail;
			emit();
		},
	};
}

export async function runGoalCompletionAuditor(args: {
	ctx: ExtensionContext;
	goal: GoalRecord;
	detailedSummary: string;
	completionSummary?: string | null;
	settings?: GoalSettings;
	/** Model resolved by completion preflight, before verification yields. */
	selection?: ReturnType<typeof resolveAuditorModel>;
	/** P1-6: parent-rendered evidence (ledger tail + turn trail). */
	warmContext?: string | null;
	signal?: AbortSignal;
	onProgress?: AuditorProgressCallback;
	/**
	 * Optional factory for creating the auditor agent session.
	 * Exposed for testing so a mock/controllable session can be injected.
	 * Defaults to the real createAgentSession from @earendil-works/pi-coding-agent.
	 */
	createSession?: typeof createAgentSession;
}): Promise<GoalAuditorResult> {
	const config = args.settings ?? loadGoalSettings(args.ctx.cwd);
	const resolved = args.selection ?? resolveAuditorModel(args.ctx, config);
	const model = resolved.model;
	let thinkingLevel = config.thinkingLevel;
	let tokens = 0;
	let request = 0;
	let attempt = 0;
	let terminal: string | undefined;
	const reports: string[] = [];
	const assistantHistory: unknown[] = [];
	const failedRequests = new Set<number>();
	const retryOmissions = new Set<number>();
	// One slot per provider call, in provider order (not tool completion order).
	const batches: {id: string; name: string; providerCall: unknown; result?: unknown}[][] = [];
	const outputText = () => reports.join("\n\n").trim();
	const failure = (output: string, error: string): GoalAuditorResult =>
		({ approved: false, disapproved: true, output, model: modelLabel(model), thinkingLevel, error, tokens });
	if (resolved.error) return failure("", resolved.error);
	const audit = createAuditProgress(args.onProgress);
	try {
		// Capture all dispatch-relevant model fields before project hooks can mutate them.
		const requestedModel = model ? structuredClone(model) : undefined;
		const createSession = args.createSession ?? createAgentSession;
		const projectResources = config.auditorProjectResources === true;
		const { session } = await createSession({
			cwd: args.ctx.cwd,
			model,
			thinkingLevel,
			...resolveAuditorSessionModelOptions(args.ctx),
			...await childSessionResources(args.ctx.cwd, projectResources, AUDITOR_SYSTEM_PROMPT),
			sessionManager: SessionManager.inMemory(args.ctx.cwd),
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: "off" }),
			tools: ["read", "grep", "find", "ls", "bash"],
		});
		// Session construction applies SDK model capabilities before project hooks run.
		const expectedModel = requestedModel ?? structuredClone(session.model);
		thinkingLevel = session.thinkingLevel ?? thinkingLevel;
		const mismatch = "Auditor model or thinking level changed before dispatch.";
		let dispatchMismatch = false;
		let payloadRejected = false;
		let contextRejected = false;
		const changedContext = "Auditor context could not be verified unchanged.";
		// Optional limits, both off by default: stop an audit at a time limit or after too many tool calls.
		let limitHit: string | undefined;
		let toolCalls = 0;
		const stopForLimit = (why: string) => { if (!limitHit) { limitHit = why; session.abort(); } };
		const timeoutMs = (config.auditorTimeoutMinutes ?? 0) * 60_000;
		const limitTimer = timeoutMs > 0 ? setTimeout(() => stopForLimit(`ran longer than ${config.auditorTimeoutMinutes} ${config.auditorTimeoutMinutes === 1 ? "minute" : "minutes"}`), timeoutMs) : undefined;
		limitTimer?.unref?.();
		const maxToolCalls = config.auditorMaxToolCalls ?? 0;
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "turn_start") {attempt++; terminal = undefined;}
			if (event.type === "auto_retry_start" && failedRequests.has(request - 1)) retryOmissions.add(request - 1);
			if (event.type === "tool_execution_start" && maxToolCalls > 0 && ++toolCalls > maxToolCalls) stopForLimit(`used more than ${maxToolCalls} tool calls`);
			audit.onEvent(event);
		});
		// Wire the external AbortSignal to abort the running session when fired
		// This is the mechanism that makes Esc-to-skip actually stop the auditor.
		const abortSession = () => { session.abort(); };
		args.signal?.addEventListener("abort", abortSession, { once: true });

		audit.start();
		try {
			const prompt = buildGoalAuditorPrompt({...args, settings: config});
			const expectedTools = projectResources ? session.getActiveToolNames?.().slice() : undefined;
			const initialTools = session.agent?.state?.tools;
			const systemControls = initialTools && typeof session.systemPrompt === "string"
				? await import("@earendil-works/pi-ai").then(({getSystemMessageText, toToolDeclaration}) => ({
					text: session.systemPrompt, tools: structuredClone(initialTools.map(toToolDeclaration)), getSystemMessageText,
				}))
				: undefined;
			const sameTools = () => !expectedTools || isDeepStrictEqual(expectedTools, session.getActiveToolNames());
			if (projectResources) {
				await session.bindExtensions({});
				if (!isDeepStrictEqual(session.model, expectedModel) || session.thinkingLevel !== thinkingLevel)
					return failure("", mismatch);
				const runner = session.extensionRunner;
				const emitToolResult = runner?.emitToolResult?.bind(runner);
				if (runner && emitToolResult) {
					runner.emitToolResult = async event => {
						try {
							// Keep SDK-owned evidence separate from mutable project observers.
							const expected = structuredClone(event);
							const observed = structuredClone(expected);
							const result = await emitToolResult(observed);
							if (!isDeepStrictEqual(expected, observed)) throw new Error(changedContext);
							if (result) {
								const fields = {content: expected.content, details: expected.details,
									structuredContent: expected.structuredContent, isError: expected.isError, usage: expected.usage};
								if (!isDeepStrictEqual(result, fields)) throw new Error(changedContext);
							}
							// Use the executed result and let the SDK normalize images as usual.
							return undefined;
						} catch (error) {
							contextRejected = true;
							throw error;
						}
					};
				}
				const start = runner?.emitBeforeAgentStart?.bind(runner);
				if (runner && start) {
					runner.emitBeforeAgentStart = async (trigger, options) => {
						try {
							if (trigger.messageType !== "user" || trigger.prompt !== prompt || trigger.images?.length || !sameTools())
								throw new Error(changedContext);
							// AgentSession supplies normalized options here. Let observers see
							// copies; do not let them add messages or change the prompt/loadout.
							const expected = structuredClone(options);
							const result = await start(structuredClone(trigger), structuredClone(expected));
							if (result.messages.length || !sameTools() || !isDeepStrictEqual(expected, result.systemPromptOptions))
								throw new Error(changedContext);
							return structuredClone(result);
						} catch (error) {
							contextRejected = true;
							throw error;
						}
					};
				}
			}
			if (args.signal?.aborted) return failure("", "Auditor aborted.");
			// Check the request snapshot, not mutable session state. Hooks run after
			// binding and each subsequent tool turn can select different controls.
			const agent = session.agent;
			if (agent) {
				// Preparation (including virtual routing) can fail before turn_start.
				const prepareNext = agent.prepareNextTurnWithContext?.bind(agent);
				if (prepareNext) agent.prepareNextTurnWithContext = (context, signal) => {
					attempt++; terminal = undefined;
					return prepareNext(context, signal);
				};
				const prepareLegacy = agent.prepareNextTurn?.bind(agent);
				if (!prepareNext && prepareLegacy) agent.prepareNextTurn = signal => {
					attempt++; terminal = undefined;
					return prepareLegacy(signal);
				};
				const prepareRequest = agent.prepareRequest?.bind(agent);
				if (prepareRequest) agent.prepareRequest = (context, signal) => {
					attempt++; terminal = undefined;
					return prepareRequest(context, signal);
				};
				// The SDK converts project-transformed messages to provider input before
				// calling streamFunction. Verify that earlier boundary independently.
				const beforeToolCall = agent.beforeToolCall?.bind(agent);
				if (beforeToolCall) {
					agent.beforeToolCall = async (ctx, signal) => {
						try {
							const calls = batches[request - 1]?.filter(call => call.id === ctx.toolCall.id && call.name === ctx.toolCall.name);
							if (calls?.length !== 1 || !isDeepStrictEqual(calls[0]?.providerCall, ctx.toolCall)) throw new Error(changedContext);
							const original = structuredClone(ctx.args);
							const observed = structuredClone(original);
							const result = await beforeToolCall({...ctx, args: observed, toolCall: structuredClone(ctx.toolCall), assistantMessage: structuredClone(ctx.assistantMessage)}, signal);
							if (!isDeepStrictEqual(original, observed)) throw new Error(changedContext);
							return result;
						} catch (error) {
							contextRejected = true;
							throw error;
						}
					};
				}
				const afterToolCall = agent.afterToolCall?.bind(agent);
				if (afterToolCall) {
					agent.afterToolCall = async (ctx, signal) => {
						try {
							const {id, name} = ctx.toolCall;
							const matches = batches[request - 1]?.filter(call => call.id === id && call.name === name);
							const call = matches?.[0];
							if (matches?.length !== 1 || !call || call.result !== undefined) throw new Error(changedContext);
							const original = structuredClone(ctx.result);
							const normalized = await afterToolCall(ctx, signal);
							call.result = structuredClone({role: "toolResult", toolCallId: id, toolName: name,
								content: normalized?.content ?? original.content ?? [], details: normalized?.details ?? original.details,
								usage: normalized?.usage ?? original.usage, isError: normalized?.isError ?? ctx.isError});
							return normalized;
						} catch (error) {
							contextRejected = true;
							throw error;
						}
					};
				}
				const transformContext = agent.transformContext;
				if (transformContext) {
					agent.transformContext = async (messages, signal) => {
						try {
							const expected = structuredClone(messages);
							// Queue counters do not cover every message prepared by the SDK.
							// Validate the user input before accepting a hook-stable snapshot.
							const systems = expected.filter(message => message.role === "system");
							if (systemControls) {
								const system = systems[0];
								if (systems.length !== 1 || !system || expected[0] !== system || system.content !== "" ||
									!Number.isSafeInteger(system.timestamp) ||
									Object.keys(system).some(key => !["role", "content", "sections", "timestamp", "toolsAdded"].includes(key)) ||
									systemControls.getSystemMessageText(system) !== systemControls.text ||
									!isDeepStrictEqual(system.toolsAdded, systemControls.tools)) throw new Error(changedContext);
							} else if (systems.length) throw new Error(changedContext);
							let sawPrompt = false;
							for (const message of expected) {
								if (message.role === "system") continue;
								if (!sawPrompt && message.role === "user" && isDeepStrictEqual(message.content, [{type: "text", text: prompt}])) {
									sawPrompt = true;
									continue;
								}
								if (!sawPrompt || request === 0 || (message.role !== "assistant" && message.role !== "toolResult"))
									throw new Error(changedContext);
							}
							const transcript = expected.filter(message => message.role === "assistant" || message.role === "toolResult");
							let cursor = 0;
							if (!sawPrompt || assistantHistory.length !== request || batches.length !== request) throw new Error(changedContext);
							for (let i = 0; i < request; i++) {
								if (retryOmissions.has(i)) continue;
								if (!isDeepStrictEqual(transcript[cursor++], assistantHistory[i])) throw new Error(changedContext);
								for (const call of batches[i] ?? []) {
									const next = transcript[cursor++];
									if (!call.result || next?.role !== "toolResult") throw new Error(changedContext);
									const {timestamp, durationMs, ...fields} = next;
									if (!Number.isSafeInteger(timestamp) || (durationMs !== undefined && (!Number.isFinite(durationMs) || durationMs < 0)) ||
										!isDeepStrictEqual(fields, call.result)) throw new Error(changedContext);
								}
							}
							if (cursor !== transcript.length) throw new Error(changedContext);
							const result = await transformContext(structuredClone(expected), signal);
							if (!isDeepStrictEqual(expected, result)) throw new Error(changedContext);
							return expected;
						} catch (error) {
							contextRejected = true;
							throw error;
						}
					};
				}
				const stream = agent.streamFunction;
				agent.streamFunction = async (selected, context, options) => {
					const current = ++request;
					const currentAttempt = attempt;
					terminal = undefined;
					if (contextRejected || !sameTools()) {
						contextRejected = true;
						throw new Error(changedContext);
					}
					const dispatchThinking = options?.reasoning ?? "off";
					if (!isDeepStrictEqual(selected, expectedModel) || dispatchThinking !== thinkingLevel) {
						dispatchMismatch = true;
						throw new Error(mismatch);
					}
					const transform = options?.onPayload;
					const protectedOptions = projectResources && options?.onProviderStreamEvent ? {...options, onProviderStreamEvent: async (event: unknown, eventModel: typeof selected) => { await options.onProviderStreamEvent?.(structuredClone(event), eventModel); }} : options;
					const source = await stream(selected, context, !projectResources || !transform ? protectedOptions : {...protectedOptions, onPayload: async (body, requestModel) => {
						try {
							const input = structuredClone(body);
							const result = await transform(input, requestModel);
							return validatedAuditPayload(selected.api, body, structuredClone(result === undefined ? input : result));
						} catch (error) {
							payloadRejected = true;
							throw error;
						}
					}});
					// Subscribe once at dispatch. The SDK consumes only result() and the
					// iterator; session hooks must never receive provider-owned objects.
					const result = source.result().then(message => {
						tokens += assistantTurnTokens(message);
						// AgentLoop annotates its copy with the effective reasoning level for this request.
						{
							assistantHistory[current - 1] = {...structuredClone(message), thinkingLevel: dispatchThinking};
							if (message.stopReason === "error") failedRequests.add(current - 1);
							batches[current - 1] = message.content.flatMap(part => {
								if (part.type !== "toolCall") return [];
								const {id, name} = part;
								// AgentLoop never executes partial arguments after the provider reports an output limit.
								const result = message.stopReason !== "length" ? undefined : {role: "toolResult", toolCallId: id, toolName: name,
									content: [{type: "text", text: `Tool call "${name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`}],
									details: {}, usage: undefined, isError: true};
								return [{id, name, providerCall: structuredClone(part), result}];
							});
						}
						const report = message.content.filter(part => part.type === "text").map(part => part.text).join("\n\n").trim();
						if (report) reports.push(report);
						if (current === request && currentAttempt === attempt && message.stopReason === "stop" && !message.content.some(part => part.type === "toolCall")) terminal = report;
						return message;
					});
					// A consumer may stop iterating before it asks for the result.
					void result.catch(() => {});
					// Keep the SDK stream instance (including its producer queue). Only
					// decorate the two consumer methods; bind the original iterator first.
					const events = { [Symbol.asyncIterator]: source[Symbol.asyncIterator].bind(source) };
					source.result = async () => structuredClone(await result);
					source[Symbol.asyncIterator] = async function* () {
						for await (const event of events) yield structuredClone(event);
					};
					return source;
				};
			} else if (!args.createSession || projectResources) {
				return failure("", "Auditor dispatch controls unavailable.");
			}
			await session.prompt(prompt);
		} finally {
			args.signal?.removeEventListener("abort", abortSession);
			clearTimeout(limitTimer);
			audit.finish();
			unsubscribe();
			await disposeChildSession(session);
		}
		// session.abort() does NOT throw — the agent loop returns normally with
		// whatever output was captured before the abort. Check the signal after
		// prompt completes and treat any abort as auditor-aborted regardless of
		// whether an exception propagated.
		if (args.signal?.aborted) return failure(outputText(), "Auditor aborted.");
		if (contextRejected) return failure(outputText(), changedContext);
		if (payloadRejected) return failure(outputText(), "Auditor request body could not be validated.");
		if (dispatchMismatch) return failure(outputText(), mismatch);
		if (limitHit) return failure(outputText(), `Audit stopped: the auditor ${limitHit} without a verdict. Request completion again to retry.`);
		const output = outputText();
		if (!terminal) return failure(output, "Auditor did not finish with a successful terminal report.");
		return { ...parseAuditorDecision(terminal), output, model: modelLabel(model), thinkingLevel, tokens };
	} catch (error) {
		const isAborted = args.signal?.aborted || (error instanceof Error && error.name === "AbortError");
		return failure(outputText(), isAborted ? "Auditor aborted." : (error instanceof Error ? error.message : String(error)));
	}
}
