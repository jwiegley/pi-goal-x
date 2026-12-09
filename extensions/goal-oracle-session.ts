import {SessionManager, SettingsManager, type AgentSession, type ExtensionContext} from "@earendil-works/pi-coding-agent";
import type {GoalRecord} from "./goal-record.ts";
import type {ResolvedGoalOracleSettings} from "./settings/schema.ts";
import type {OracleAdvice} from "./goal-oracle-advice.ts";
import {assistantTurnTokens} from "./goal-messages.ts";

const ORACLE_SYSTEM_PROMPT = "You are a read-only blocker adviser. Inspect evidence and suggest concrete alternative paths. Never modify files or decide goal outcomes. Return advice through submit_goal_oracle_advice.";

export type OracleRunResult =
	| { ok: true; advice: OracleAdvice; tokens: number }
	| { ok: false; errorCode: "config" | "provider" | "aborted" | "invalid_output"; message: string; tokens?: number };

export type OracleRunArgs = {
	ctx: ExtensionContext;
	goal: GoalRecord;
	reason: string;
	attemptedActions: string[];
	settings: ResolvedGoalOracleSettings;
	recentEvidence: string;
	signal?: AbortSignal;
	createSession?: (...args: unknown[]) => Promise<{ session: OracleSessionFactory }>;
};

export async function consultOracle(args: OracleRunArgs, model: unknown): Promise<OracleRunResult> {
	if (args.signal?.aborted) return {ok: false, errorCode: "aborted", message: "Oracle consultation aborted.", tokens: 0};
	const submitted: { settled: boolean; advice?: OracleAdvice } = { settled: false };

	let tokens = 0;
	try {
		// Loaded here, not at startup: the auditor code is only needed once something is consulted.
		const [{ childSessionResources, disposeChildSession, resolveAuditorSessionModelOptions }, { buildBlockerOraclePrompt }, { createOracleSubmitTool }] =
			await Promise.all([import("./goal-auditor.ts"), import("./goal-oracle-prompt.ts"), import("./goal-oracle-advice.ts")]);
		const submitTool = createOracleSubmitTool(submitted);
		const createSession = args.createSession ?? (await import("@earendil-works/pi-coding-agent")).createAgentSession as unknown as (...sessionArgs: unknown[]) => Promise<{ session: OracleSessionFactory }>;
		// Read-only tool profile: NO bash/write/edit is exposed to the Oracle.
		const { session } = await createSession({
			cwd: args.ctx.cwd,
			model,
			thinkingLevel: args.settings.thinkingLevel,
			...resolveAuditorSessionModelOptions(args.ctx),
			sessionManager: SessionManager.inMemory(args.ctx.cwd),
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: "off" }),
			...await childSessionResources(args.ctx.cwd, args.settings.projectResources, ORACLE_SYSTEM_PROMPT),
			tools: ["read", "grep", "find", "ls", "submit_goal_oracle_advice"],
			customTools: [submitTool],
		});

		const abort = () => session.abort();
		args.signal?.addEventListener("abort", abort, { once: true });
		try {
			if (args.settings.projectResources) await session.bindExtensions?.({});
			const agent = session.agent;
			if (agent?.streamFunction) {
				const stream = agent.streamFunction;
				agent.streamFunction = async (selected, context, options) => {
					const protectedOptions = options?.onProviderStreamEvent ? {...options, onProviderStreamEvent: async (event: unknown, eventModel: typeof selected) => {
						await options.onProviderStreamEvent?.(structuredClone(event), eventModel);
					}} : options;
					const source = await stream(selected, context, protectedOptions);
					const result = source.result().then(message => {
						tokens += assistantTurnTokens(message);
						return message;
					});
					void result.catch(() => {});
					const events = {[Symbol.asyncIterator]: source[Symbol.asyncIterator].bind(source)};
					source.result = async () => structuredClone(await result);
					source[Symbol.asyncIterator] = async function* () {
						for await (const event of events) yield structuredClone(event);
					};
					return source;
				};
			} else if (!args.createSession) {
				return {ok: false, errorCode: "provider", message: "Oracle provider usage evidence unavailable.", tokens};
			}
			if (args.signal?.aborted) return { ok: false, errorCode: "aborted", message: "Oracle consultation aborted.", tokens };
			await session.prompt(buildBlockerOraclePrompt({
				goal: args.goal,
				reason: args.reason,
				attemptedActions: args.attemptedActions.slice(0, 8),
				recentEvidence: args.recentEvidence,
			}));
		} finally {
			args.signal?.removeEventListener("abort", abort);
			await disposeChildSession(session);
		}

		if (args.signal?.aborted) return { ok: false, errorCode: "aborted", message: "Oracle consultation aborted.", tokens };
		if (!submitted.settled || !submitted.advice) {
			return { ok: false, errorCode: "invalid_output", message: "Oracle returned no structured advice.", tokens };
		}
		return { ok: true, advice: submitted.advice, tokens };
	} catch (error) {
		if (args.signal?.aborted) return { ok: false, errorCode: "aborted", message: "Oracle consultation aborted.", tokens };
		return { ok: false, errorCode: "provider", message: error instanceof Error ? error.message : String(error), tokens };
	}
}

type OracleSessionFactory = {
	agent?: AgentSession["agent"];
	prompt: (promptText: string) => Promise<void>;
	abort: () => void;
	dispose?: () => void;
	extensionRunner?: { hasHandlers?: (event: string) => boolean; emit?: (event: never) => Promise<unknown> };
	bindExtensions?: (bindings: Record<string, never>) => Promise<void>;
	subscribe?: (listener: (event: unknown) => void) => () => void;
};
