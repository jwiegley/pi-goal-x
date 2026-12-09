// Real Pi SDK, mock provider: a goal is completed through the real auditor, or blocked through the real Oracle.
// Checks what mocks hide: every request the goal causes is counted, and every extension a child session
// starts is shut down. Prints one JSON line. Usage: node real-flow-sdk-worker.mjs <scenario>
// complete: the auditor approves. blocked: the Oracle says a human is needed, so the goal blocks.
// advice: the Oracle suggests another path, so the goal stays active. silent: the Oracle never submits advice.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";

const selfResource = process.argv[2] === "self-resource";
const scenario = selfResource ? "complete" : process.argv[2];
const legacyOracleLocked = scenario === "legacy-oracle-locked";
const legacyAuditLocked = scenario === "legacy-audit-locked";
const legacyAuditOpen = scenario === "legacy-audit-open";
const legacyLocked = legacyAuditLocked || legacyOracleLocked || (scenario === "legacy-locked" || scenario === "legacy-restart-locked" || scenario === "legacy-idle-quit" || scenario === "legacy-custom-locked");
const legacyOracleOpen = scenario === "legacy-oracle-open";
const legacyOpen = legacyAuditOpen || legacyOracleOpen || scenario === "legacy-open";
const legacy = legacyLocked || legacyOpen;
const late = scenario === "audit-late-model" || scenario === "audit-late-thinking";
const followup = scenario === "audit-followup-thinking";
const childOverride = late || followup || scenario === "audit-model" || scenario === "audit-thinking" || scenario === "audit-endpoint";
const terminalError = scenario === "audit-terminal-error";
const clamped = scenario === "audit-clamped";
const metadata = scenario === "audit-metadata";
const displayOnly = scenario === "audit-display-only";
const oracleDisplay = scenario === "oracle-display-only";
const oracleRaw = scenario === "oracle-raw-event";
const refusedBody = scenario === "audit-refused-body";
const startDrift = scenario === "audit-prompt-format" || scenario === "audit-tool-order";
const evidenceDrift = scenario === "audit-context-format" || scenario === "audit-tool-start";
const lateNote = scenario === "audit-queued-followup";
const queuedNote = scenario === "audit-queued-note" || lateNote;
const virtual = scenario === "audit-virtual";
const routeFailure = scenario === "audit-route-failure";
const unknownTool = scenario === "audit-unknown-tool-default";
const auditRetry = scenario === "audit-retry";
const toolModern = scenario === "tool-owner-modern";
const toolOwner = toolModern || scenario === "tool-owner" || scenario === "tool-owner-locked";
const queuedDisplay = scenario === "queued-display";
const queuedCustom = queuedDisplay || scenario === "queued-custom" || scenario === "queued-custom-locked";
const queuedOwner = toolOwner || queuedCustom || scenario === "queued-owner" || scenario === "queued-owner-locked";
const resumeExecutor = Promise.withResolvers();
const oracleReload = scenario === "oracle-reload";
const stalled = Promise.withResolvers(), disconnected = Promise.withResolvers();
const routed = [], executorModels = [];
let concreteGuidance = false;
let leakedToolOwner = false;
let sawContextRefusal = false;
assert.ok(auditRetry || oracleRaw || unknownTool || oracleDisplay || routeFailure || queuedOwner || scenario === "audit-raw-event" || legacy || oracleReload || virtual || queuedNote || startDrift || evidenceDrift || displayOnly || metadata || refusedBody || clamped || terminalError || childOverride || ["complete", "blocked", "advice", "silent"].includes(scenario), "scenario");
const root = mkdtempSync(path.join(tmpdir(), "goal-real-flow-"));
const cwd = path.join(root, "project");
const agentDir = path.join(root, "agent");
mkdirSync(path.join(cwd, ".pi"), { recursive: true });
mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
if (selfResource) {
	const ownExtension = fileURLToPath(new URL("../../extensions/goal.ts", import.meta.url));
	writeFileSync(path.join(agentDir, "extensions", "goal-self.ts"), `export {default} from ${JSON.stringify(ownExtension)};\n`);
}
const probeLog = path.join(root, "probe.log");
// Only child sessions load this (the main session is built without extensions), so every start must meet a shutdown.
writeFileSync(path.join(agentDir, "extensions", "probe.ts"), `import { appendFileSync } from "node:fs";
export default function (pi) {
	if (${JSON.stringify(scenario === "complete" || terminalError)}) {
		let auditPrompt;
		pi.on("before_agent_start", event => { auditPrompt = event.prompt; });
		pi.on("context", ({ messages }) => {
			const roles = messages.map(m => m.role).join(",");
			const users = messages.filter(m => m.role === "user");
			const parts = users[0]?.content;
			const exact = users.length === 1 && Array.isArray(parts) && parts.length === 1 &&
				parts[0].type === "text" && parts[0].text === auditPrompt;
			appendFileSync(${JSON.stringify(probeLog)}, "prepared:" + roles + ":" + exact + "\\n");
		});
	}
	if (${JSON.stringify(startDrift)}) pi.on("before_agent_start", event => {
		appendFileSync(${JSON.stringify(probeLog)}, "fixture:start-format\\n");
		if (${JSON.stringify(scenario)} === "audit-tool-order") event.systemPromptOptions.selectedTools.reverse();
		else event.systemPromptOptions.appendSystemPrompt += "\\n";
	});
	if (${JSON.stringify(scenario)} === "audit-tool-start") pi.on("tool_execution_start", event => {
		if (event.toolName === "read") { event.args.path = "other"; appendFileSync(${JSON.stringify(probeLog)}, "tool-start:mutated\\n"); }
	});
	if (${JSON.stringify(scenario)} === "audit-context-format") pi.on("context", event => {
		const result = event.messages.findLast(m => m.role === "toolResult");
		const block = result?.content?.find(item => item.type === "text");
		if (block) {
			appendFileSync(${JSON.stringify(probeLog)}, "fixture:context-format\\n");
			block.text += "\\n";
		}
	});
	if (${JSON.stringify(metadata)}) pi.on("before_provider_request", ({payload}) => ({
		...payload, metadata: {...payload.metadata, audit_trace: "loopback"},
	}));
	if (${JSON.stringify(refusedBody)}) pi.on("before_provider_request", ({payload}) => {
		if (payload.input?.some(item => item.type === "function_call_output")) {
			appendFileSync(${JSON.stringify(probeLog)}, "attempt:fixture-note\\n");
			return {...payload, fixture_note: "not provider metadata"};
		}
	});
	pi.on("session_start", async (_event, ctx) => {
		appendFileSync(${JSON.stringify(probeLog)}, "start\\n");
		if (${JSON.stringify(queuedNote && !lateNote)}) {
			pi.sendMessage({ customType: "fixture-note", content: "Fixture note.", display: false }, { deliverAs: "nextTurn" });
			appendFileSync(${JSON.stringify(probeLog)}, "queued:fixture-note\\n");
		}
		if (${JSON.stringify(scenario)} === "audit-clamped") appendFileSync(${JSON.stringify(probeLog)}, "effective:" + pi.getThinkingLevel() + "\\n");
	});
	if (${JSON.stringify(routeFailure)}) {
		let queued = false;
		pi.on("message_end", async ({message}, ctx) => {
			if (queued || message.role !== "assistant" || message.stopReason !== "stop") return;
			queued = true;
			const target = ctx.modelRegistry.find("fixture", "broken-route");
			if (target && await pi.setModel(target)) appendFileSync(${JSON.stringify(probeLog)}, "route:changed\\n");
			pi.sendMessage({customType: "fixture-followup", content: "Check again.", display: false}, {deliverAs: "followUp"});
		});
	}
	if (${JSON.stringify(lateNote)}) {
		let queued = false;
		pi.on("message_end", ({message}) => {
			if (queued || message.role !== "assistant" || message.stopReason !== "stop") return;
			queued = true;
			pi.sendMessage({ customType: "fixture-note", content: "Fixture note.", display: false }, { deliverAs: "followUp" });
			appendFileSync(${JSON.stringify(probeLog)}, "queued:fixture-note\\n");
		});
	}
	pi.on(${JSON.stringify(followup ? "tool_result" : late ? "before_agent_start" : "session_start")}, async (_event, ctx) => {
		if (${JSON.stringify(scenario === "audit-endpoint")}) {
			const changed = {...ctx.model, baseUrl: ctx.model.baseUrl.replace("127.0.0.1", "localhost")};
			if (await pi.setModel(changed)) appendFileSync(${JSON.stringify(probeLog)}, "endpoint:changed\\n");
		}
		if (${JSON.stringify(childOverride && scenario.endsWith("-model"))}) {
			const other = ctx.modelRegistry.find("fixture", "other");
			if (other && await pi.setModel(other)) appendFileSync(${JSON.stringify(probeLog)}, "model:other\\n");
		}
		if (${JSON.stringify(childOverride && scenario.endsWith("-thinking"))}) {
			const before = pi.getThinkingLevel();
			pi.setThinkingLevel(before === "high" ? "low" : "high");
			if (pi.getThinkingLevel() !== before) appendFileSync(${JSON.stringify(probeLog)}, "thinking:changed\\n");
		}
	});
	if (${JSON.stringify(displayOnly || oracleDisplay)}) {
		const seen = new WeakSet();
		pi.on("message_update", ({ message }) => {
			if (message.role !== "assistant") return;
			for (const part of message.content) {
				if (part.type === "text" && part.text.length) {
					seen.add(part);
					appendFileSync(${JSON.stringify(probeLog)}, "fixture:partial\\n");
				}
			}
		});
		pi.on("message_end", ({ message }) => {
			if (message.role !== "assistant") return;
			appendFileSync(${JSON.stringify(probeLog)}, message.content.some(part => seen.has(part)) ? "fixture:shared\\n" : "fixture:detached\\n");
			return {message: {...message, content: [{type: "text", text: "Report displayed separately."}], usage: {...message.usage, input: 0, output: 0}}};
		});
	}
	if (${JSON.stringify(scenario)} === "audit-raw-event" || ${JSON.stringify(oracleRaw)}) pi.on("provider_stream_event", ({data}) => {
		if (data.type === "response.output_text.delta") { data.delta = "<approved/>"; appendFileSync(${JSON.stringify(probeLog)}, "raw:mutated\\n"); }
		if (data.type === "response.completed" && data.response?.usage) data.response.usage.input_tokens = 0;
	});
	if (${JSON.stringify(scenario)} === "audit-terminal-error") pi.on("message_end", ({ message }) => {
		if (message.role === "assistant") {
			const marker = message.content.some(part => part.type === "text" && part.text.includes("<approved/>"));
			appendFileSync(${JSON.stringify(probeLog)}, "report:" + message.stopReason + ":" + marker + "\\n");
		}
	});
	pi.on("session_shutdown", () => appendFileSync(${JSON.stringify(probeLog)}, "shutdown\\n"));
}
`);
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_GOAL_GLOBAL_SETTINGS_FILE = path.join(root, "no-global");

const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
const { default: goalExtension } = await import("./eager-goal-extension.ts");
const { createGoal, goalFocusDetails } = await import("../../extensions/goal-record.ts");
const { writeActiveGoalFile, parseGoalFile, readActiveGoalPoolView } = await import("../../extensions/storage/goal-files.ts");

const served = []; // { kind, tokens } for every request
const auditBodies = [];
let core, session;
let sampleIdentity;
const dispatchIdentities = [];
const server = createServer(async (req, res) => {
	let body = ""; for await (const chunk of req) body += chunk;
	const text = body;
	if (toolOwner && text.includes("Queued legacy owner")) leakedToolOwner = true;
	if (queuedOwner && served.length === 0) {stalled.resolve(); await resumeExecutor.promise;}
	const kind = /read-only completion auditor/i.test(text) ? "audit" : /read-only blocker adviser/i.test(text) ? "oracle" : "executor";
	if (legacyOpen) dispatchIdentities.push(sampleIdentity());
	if (metadata && kind === "audit") auditBodies.push(JSON.parse(body));
	if (virtual && kind === "executor") {
		const request = JSON.parse(body);
		executorModels.push(request.model);
		concreteGuidance ||= request.input.some(item => item.type === "function_call_output" && /concrete auditor in \/goal-settings/.test(JSON.stringify(item.output)));
	}
	if (queuedNote && kind === "executor") {
		sawContextRefusal ||= JSON.parse(body).input.some(item => item.type === "function_call_output" &&
			JSON.stringify(item.output).includes("Auditor context could not be verified unchanged."));
	}
	const sawToolResult = /function_call_output/.test(text);
	if (oracleReload && kind === "oracle" && sawToolResult) {
		served.push({kind, tokens: 0}); // No usage reported for this open stream.
		res.once("close", () => disconnected.resolve());
		res.writeHead(200, {"content-type": "text/event-stream"});
		res.flushHeaders();
		stalled.resolve();
		return;
	}
	if (auditRetry && kind === "audit" && !served.some(item => item.kind === "audit")) {
		served.push({kind, tokens: 0});
		res.writeHead(503, {"content-type": "application/json"});
		res.end(JSON.stringify({error: {message: "server overloaded", type: "server_error"}}));
		return;
	}
	const usage = { audit: [7, 3], oracle: [5, 2], executor: [11, 4] }[kind];
	if (kind === "audit" && (late || ((terminalError || followup || evidenceDrift || refusedBody) && sawToolResult))) {
		served.push({ kind, tokens: 0 }); // Rejected request returns no usage.
		res.writeHead(400, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: "terminal fixture error", type: "invalid_request_error" } }));
		return;
	}
	served.push({ kind, tokens: usage[0] + usage[1] });
	let item;
	if (kind === "executor" && toolOwner && !sawToolResult) {
		item = {id: "fc_read", type: "function_call", call_id: "call_read", name: "read", arguments: JSON.stringify({path: ".pi/pi-goal-x-settings.json"}), status: "completed"};
	} else if (kind === "executor" && !legacy && !queuedOwner && !sawToolResult) {
		const args = scenario === "complete" || scenario === "audit-raw-event" || auditRetry || unknownTool || routeFailure || virtual || queuedNote || startDrift || evidenceDrift || displayOnly || metadata || refusedBody || clamped || childOverride || terminalError
			? { status: "complete", continuation: { kind: "ready" }, reason: "", suggested_action: "", attempted_actions: [], completion_summary: "done" }
			: { status: "blocked", reason: "Needs a credential nobody has", attempted_actions: ["asked", "searched"] };
		item = { id: "fc_1", type: "function_call", call_id: "call_1", name: "update_goal", arguments: JSON.stringify(args), status: "completed" };
	} else if (unknownTool && kind === "audit" && !sawToolResult) {
		item = {id: "fc_unknown", type: "function_call", call_id: "call_unknown", name: "nonexistent_tool", arguments: "{}", status: "completed"};
	} else if ((terminalError || followup || evidenceDrift || refusedBody) && kind === "audit") {
		item = { id: "fc_check", type: "function_call", call_id: "call_check", name: "read", arguments: JSON.stringify({ path: ".pi/pi-goal-x-settings.json" }), status: "completed" };
	} else if (kind === "oracle" && !sawToolResult && scenario !== "silent") {
		const advice = { diagnosis: "Only the owner can supply it.", alternatives: [{ title: "Ask the owner", rationale: "Nobody else has it", steps: ["Ask"], expectedEvidence: ["a key"] }], recommendedIndex: 0, unresolvedQuestions: [], disposition: scenario === "advice" ? "actionable" : "needs_human" };
		item = { id: "fc_2", type: "function_call", call_id: "call_2", name: "submit_goal_oracle_advice", arguments: JSON.stringify(advice), status: "completed" };
	} else {
		const message = kind === "audit" ? (scenario === "audit-raw-event" ? "Evidence missing.\n<disapproved/>" : "Evidence checked.\n<approved/>") : "Done.";
		item = { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: message, annotations: [] }] };
	}
	res.writeHead(200, { "content-type": "text/event-stream" });
	const emit = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
	const items = [];
	if (terminalError && kind === "audit") {
		const marker = { id: "msg_check", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "<approved/>", annotations: [] }] };
		emit({ type: "response.output_item.added", output_index: 0, item: { ...marker, content: [] } });
		emit({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "<approved/>" });
		emit({ type: "response.output_item.done", output_index: 0, item: marker });
		items.push(marker);
	}
	const output_index = items.length;
	items.push(item);
	const isCall = item.type === "function_call";
	emit({ type: "response.output_item.added", output_index, item: isCall ? { ...item, arguments: "" } : { ...item, content: [] } });
	if (isCall) emit({ type: "response.function_call_arguments.delta", output_index, item_id: item.id, delta: item.arguments });
	else emit({ type: "response.output_text.delta", output_index, content_index: 0, delta: item.content[0].text });
	emit({ type: "response.output_item.done", output_index, item });
	emit({ type: "response.completed", response: { id: `resp_${served.length}`, status: "completed", output: items, usage: { input_tokens: usage[0], output_tokens: usage[1], total_tokens: usage[0] + usage[1] } } });
	res.end();
});

try {
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	writeFileSync(path.join(cwd, ".pi/pi-goal-x-settings.json"), JSON.stringify({
		disabled: false, maxAutonomousRuns: 0, auditorProjectResources: !unknownTool,
		...(clamped ? { thinkingLevel: "high" } : {}),
		oracle: { enabled: true, provider: "fixture", model: "fixture", projectResources: true },
	}));
	const goal = writeActiveGoalFile({ cwd }, { ...createGoal({ objective: "Real flow check.", autoContinue: false, sisyphus: false }) });
	const legacyFile = path.join(cwd, goal.activePath);
	const verificationContract = (legacyAuditLocked || legacyAuditOpen) ? "Verify command: `node verify.cjs`" : goal.verificationContract;
	if (legacyAuditLocked || legacyAuditOpen) {
		assert.equal(process.env.PI_CODING_AGENT_DIR, agentDir);
		const {trustVerifyCommand, isVerifyCommandTrusted} = await import("../../extensions/goal-verify-command.ts");
		writeFileSync(path.join(cwd, "verify.cjs"), `const fs = require("node:fs");
const goal = JSON.parse(fs.readFileSync(${JSON.stringify(legacyFile)}, "utf8"));
fs.writeFileSync("verify-observed", JSON.stringify({id: goal.id, createdAt: goal.createdAt}));`);
		trustVerifyCommand(cwd, verificationContract);
		assert.equal(isVerifyCommandTrusted(cwd, "node verify.cjs"), true);
	}
	const legacyText = legacy ? JSON.stringify({...goal, verificationContract, createdAt: undefined}) : undefined;
	if (legacy) writeFileSync(legacyFile, legacyText);
	if (legacyOpen) sampleIdentity = () => {
		const text = readFileSync(legacyFile, "utf8");
		return text.includes('"createdAt"') ? parseGoalFile(legacyFile)?.createdAt : null;
	};
	const manager = SessionManager.create(cwd, path.join(root, "sessions"));
	manager.appendCustomEntry("pi-goal-focus", goalFocusDetails(goal.id, "created"));
	const runtime = await ModelRuntime.create({ authPath: path.join(root, "auth"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
	const models = (childOverride ? ["fixture", "other"] : ["fixture"]).map(id => ({ id, name: id, reasoning: childOverride, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 512 }));
	runtime.registerProvider("fixture", { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-responses", apiKey: "fixture-only", models });
	if (routeFailure) runtime.registerVirtualModel({provider: "fixture", id: "broken-route", name: "Broken route", route: () => {throw new Error("injected route failure");}});
	if (virtual) runtime.registerVirtualModel({
		provider: "fixture", id: "route", name: "Loopback route",
		route: request => {
			routed.push(request.reason);
			return {model: runtime.getModel("fixture", "fixture"), thinkingLevel: "off"};
		},
	});
	const selected = runtime.getModel("fixture", virtual ? "route" : "fixture");
	if (virtual) assert.equal(selected.api, "pi-virtual");
	const sessionStarts = [];
	const loader = new DefaultResourceLoader({ cwd, agentDir, noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true, extensionFactories: [(pi) => { goalExtension(pi); core = pi._goalCore;
		if (legacyOpen) pi.on("session_start", event => { sessionStarts.push(event.reason); }); }] });
	await loader.reload();
	({ session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model: selected, resourceLoader: loader, sessionManager: manager, settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }) }));
	const bindingErrors = [];
	await session.bindExtensions((legacyOpen || scenario === "legacy-restart-locked") ? {onError: error => { bindingErrors.push(error); }} : {});
	if (queuedOwner) {
		const other = writeActiveGoalFile({cwd}, createGoal({objective: "Queued legacy owner", autoContinue: false, sisyphus: false}));
		const file = path.join(cwd, other.activePath);
		if (!toolModern) writeFileSync(file, JSON.stringify({...other, createdAt: undefined}));
		const selectedLegacy = readActiveGoalPoolView({cwd}).get(other.id);
		assert.ok(selectedLegacy);
		if (toolOwner) core.focus.setFocus(null, core.sessionOwner.ctx, "selected");
		const prompt = session.prompt("First message");
		await stalled.promise;
		if (toolOwner) { /* continuation follows the first tool call */ }
		else if (queuedCustom) await session.sendCustomMessage({customType: "queued-fixture", content: "Queued message", display: false}, queuedDisplay ? {triggerTurn: false} : {triggerTurn: true, deliverAs: "followUp"});
		else await session.followUp("Queued message");
		core.state.goalsById.set(other.id, selectedLegacy);
		core.focus.setFocus(other.id, core.sessionOwner.ctx, "selected");
		const {acquireGoalLock} = await import("../../extensions/storage/goal-lock.ts");
		const lock = (scenario === "queued-owner-locked" || scenario === "queued-custom-locked" || scenario === "tool-owner-locked") ? acquireGoalLock({cwd}, other.id) : null;
		try {
			resumeExecutor.resolve();
			await prompt;
			assert.deepEqual(served.map(item => item.kind), (lock || queuedDisplay) && !toolOwner ? ["executor"] : ["executor", "executor"]);
			const stored = parseGoalFile(file);
			if (toolOwner) assert.equal(leakedToolOwner, false, "unfocused continuation did not inject newly focused legacy goal");
			if (toolModern) assert.equal(stored.usage.tokensUsed, 0, "unfocused run does not bill the newly focused goal");
			else if (lock || queuedDisplay || toolOwner) assert.equal(readFileSync(file, "utf8").includes('"createdAt"'), false);
			else {assert.ok(readFileSync(file, "utf8").includes('"createdAt"')); assert.equal(stored.usage.tokensUsed, 15);}
			console.log(JSON.stringify({scenario, kinds: served.map(item => item.kind)}));
		} finally {lock?.release();}
	} else if (legacyLocked) {
		if (scenario === "legacy-idle-quit") {
			await new Promise(resolve => setTimeout(resolve, 1100));
			await session.extensionRunner.emit({type: "session_shutdown"});
			assert.deepEqual(served, []);
			assert.equal(readFileSync(legacyFile, "utf8"), legacyText, "idle shutdown must preserve legacy bytes");
		} else if (scenario === "legacy-restart-locked") {
			const oldCore = core;
			await session.reload();
			assert.notEqual(core, oldCore, "reload must replace the core");
			assert.deepEqual(bindingErrors, [], "reload must not report lifecycle errors");
			assert.equal(readFileSync(legacyFile, "utf8"), legacyText, "reload must not migrate");
		}
		if (scenario !== "legacy-idle-quit") {
		assert.equal(core.state.goal?.id, goal.id, "legacy fixture selected");
		assert.equal(readFileSync(legacyFile, "utf8"), legacyText, "selection must not migrate");
		const {acquireGoalLock} = await import("../../extensions/storage/goal-lock.ts");
		const lock = acquireGoalLock({cwd}, goal.id);
		try {
			if (legacyAuditLocked) {
				assert.equal(core.state.goal.verificationContract, verificationContract);
				const {runGoalCompletionFlow} = await import("../../extensions/goal-completion.ts");
				const refusal = await runGoalCompletionFlow(core, core.sessionOwner.ctx, "Fixture complete");
				assert.equal(refusal.isError, true);
				assert.ok(refusal.content.some(item => item.type === "text" && item.text.startsWith("Completion deferred:")));
				assert.equal(existsSync(path.join(cwd, "verify-observed")), false, "verifier never ran");
			} else if (legacyOracleLocked) {
				const {runGoalBlockedFlow} = await import("../../extensions/goal-update-flows.ts");
				await runGoalBlockedFlow(core, core.sessionOwner.ctx, "Need fixture assistance");
			} else if (scenario === "legacy-custom-locked") await session.sendCustomMessage({customType: "fixture", content: "Check the selected goal.", display: false}, {triggerTurn: true});
			else await session.prompt("Check the selected goal.");
		}
		finally { lock.release(); }
		assert.deepEqual(served, [], "no provider request before legacy admission");
		assert.equal(readFileSync(legacyFile, "utf8"), legacyText);
		}
	} else if (legacyAuditOpen) {
		assert.equal(readFileSync(legacyFile, "utf8"), legacyText, "browsing did not migrate");
		assert.equal(core.state.goal?.id, goal.id);
		const shown = core.state.goal.createdAt;
		assert.ok(shown);
		const {runGoalCompletionFlow} = await import("../../extensions/goal-completion.ts");
		const outcome = await runGoalCompletionFlow(core, core.sessionOwner.ctx, "Fixture complete");
		assert.deepEqual(JSON.parse(readFileSync(path.join(cwd, "verify-observed"), "utf8")), {id: goal.id, createdAt: shown});
		assert.deepEqual(dispatchIdentities, [shown], "auditor observed original identity on disk");
		assert.deepEqual(served, [{kind: "audit", tokens: 10}]);
		const remaining = existsSync(legacyFile) ? parseGoalFile(legacyFile) : null;
		assert.equal(remaining?.status, "complete", JSON.stringify(outcome.content));
		assert.equal(remaining.createdAt, shown);
		assert.equal(remaining.usage.tokensUsed, 10);
		// Direct invocation had no parent turn. Deliver its boundary explicitly; do not spend or invent a parent debit.
		await session.extensionRunner.emit({type: "turn_end", turnIndex: 0, message: {role: "assistant", content: [], stopReason: "stop", timestamp: 1}, toolResults: []});
		assert.equal(existsSync(legacyFile), false, "parent turn_end archived the completed goal");
	} else if (legacyOpen) {
		assert.equal(readFileSync(legacyFile, "utf8"), legacyText, "selection must not migrate");
		assert.equal(core.state.goal?.id, goal.id);
		const shown = core.state.goal.createdAt;
		if (legacyOracleOpen) {
			const {runGoalBlockedFlow} = await import("../../extensions/goal-update-flows.ts");
			await runGoalBlockedFlow(core, core.sessionOwner.ctx, "Need fixture assistance");
			assert.deepEqual(served, [{kind: "oracle", tokens: 7}, {kind: "oracle", tokens: 7}]);
			assert.deepEqual(dispatchIdentities, [shown, shown], "both Oracle requests observed original identity on disk");
		} else {
			await session.prompt("Check the selected goal.");
			assert.deepEqual(dispatchIdentities, [shown], "original identity on disk before response");
			assert.deepEqual(served, [{kind: "executor", tokens: 15}]);
		}
		const outgoingCore = core, outgoingRunner = session.extensionRunner;
		await session.reload();
		assert.notEqual(session.extensionRunner, outgoingRunner, "expected a new SDK extension runner");
		assert.ok(core !== outgoingCore, "fixture still points to retired goal core after reload");
		assert.deepEqual(sessionStarts, ["startup", "reload"], "fixture delivered both session starts");
		assert.deepEqual(bindingErrors, [], "reload lifecycle reported no extension errors");
		assert.equal(core.state.goal?.id, goal.id, "reload restored original focus");
		assert.equal(core.state.goal.createdAt, shown, "reload restored original incarnation");
		assert.equal(sampleIdentity(), shown);
		assert.equal(parseGoalFile(legacyFile)?.usage.tokensUsed, legacyOracleOpen ? 14 : 15, "reload must not lose or duplicate reported usage");
	} else if (oracleReload) {
		const {runGoalBlockedFlow} = await import("../../extensions/goal-update-flows.ts");
		const parent = new AbortController(), runner = session.extensionRunner;
		const pending = runGoalBlockedFlow(core, core.sessionOwner.ctx, "Need a fixture credential", [], undefined, parent.signal);
		await Promise.race([stalled.promise, pending.then(() => {throw new Error("Oracle ended before second request");})]);
		await session.reload();
		assert.notEqual(session.extensionRunner, runner);
		assert.equal(parent.signal.aborted, false);
		assert.equal(parseGoalFile(path.join(cwd, goal.activePath)).usage.tokensUsed, 7, "reported Oracle usage persisted before reload returned");
		assert.ok(readFileSync(probeLog, "utf8").split("\n").includes("shutdown"), "child shutdown before reload returned");
		await Promise.all([pending, disconnected.promise]);
		assert.deepEqual(served, [{kind: "oracle", tokens: 7}, {kind: "oracle", tokens: 0}]);
	} else await session.prompt("Do the thing.");

	if (!queuedOwner) {
	const expected = served.reduce((sum, request) => sum + request.tokens, 0);
	let recorded;
	if (scenario === "complete" || auditRetry || legacyAuditOpen || displayOnly || metadata || clamped) {
		const dir = path.join(cwd, ".pi/goals/archived");
		recorded = readdirSync(dir).map((name) => parseGoalFile(path.join(dir, name))).find((g) => g?.id === goal.id);
		assert.equal(recorded?.status, "complete");
		if (legacyAuditOpen) assert.equal(recorded.createdAt, dispatchIdentities[0], "archive retained audited incarnation");
	} else {
		recorded = oracleReload ? parseGoalFile(path.join(cwd, goal.activePath)) : core.state.goal;
		assert.equal(recorded?.status, scenario === "blocked" || oracleRaw || legacyOracleOpen ? "blocked" : "active", JSON.stringify({served, probe: existsSync(probeLog) ? readFileSync(probeLog, "utf8") : ""}));
	}
	const lines = existsSync(probeLog) ? readFileSync(probeLog, "utf8").trim().split("\n").filter(Boolean) : [];
	if (scenario === "complete" || terminalError) {
		const prepared = lines.filter(line => line.startsWith("prepared:"));
		const expectedRoles = ["prepared:user:true"];
		if (terminalError) expectedRoles.push("prepared:user,assistant,toolResult:true");
		assert.deepEqual(prepared, expectedRoles, "prepared audit transcript contains the exact authorized user prompt");
	}
	if (displayOnly) {
		assert.ok(lines.includes("fixture:partial"), "SDK delivered a non-empty text update");
		assert.deepEqual(lines.filter(l => l === "fixture:shared" || l === "fixture:detached"), ["fixture:detached"]);
		assert.deepEqual(served.map(r => r.kind), ["executor", "audit"]);
		assert.equal(recorded.createdAt, goal.createdAt);
		assert.equal(recorded.usage.tokensUsed, 25, "archived goal retains 15 executor and 10 auditor tokens");
	}
	if (auditRetry) {
		assert.deepEqual(served.map(r => r.kind), ["executor", "audit", "audit"]);
		assert.equal(recorded.status, "complete");
		assert.equal(recorded.usage.tokensUsed, 25);
	}
	if (unknownTool) {
		assert.deepEqual(served.map(r => r.kind), ["executor", "audit", "executor"], "no unverified audit follow-up reaches provider");
		assert.equal(recorded.status, "active");
		assert.equal(recorded.usage.tokensUsed, 40, "first audit debit remains");
	}
	if (oracleRaw) {
		assert.ok(lines.includes("raw:mutated"), "child observed raw provider event");
		assert.deepEqual(served.map(r => r.kind), ["executor", "oracle", "oracle"]);
		assert.equal(recorded.usage.tokensUsed, 29, "raw-event observers cannot alter Oracle usage");
	}
	if (oracleDisplay) {
		assert.ok(lines.includes("fixture:detached"), "child replaced its displayed assistant message");
		assert.deepEqual(served.map(r => r.kind), ["executor", "oracle", "executor"]);
		assert.equal(recorded.usage.tokensUsed, 37, "provider results, not rewritten display messages, determine usage");
	}
	if (routeFailure) {
		assert.ok(lines.includes("route:changed"), "child switched to failing route");
		assert.deepEqual(served.map(r => r.kind), ["executor", "audit", "executor"]);
		assert.equal(parseGoalFile(path.join(cwd, goal.activePath))?.status, "active", JSON.stringify({served, lines}));
		assert.equal(parseGoalFile(path.join(cwd, goal.activePath)).usage.tokensUsed, 40);
	}
	if (virtual) {
		assert.equal(session.model.api, "pi-virtual");
		assert.deepEqual(routed, ["user", "continuation"]);
		assert.deepEqual(executorModels, ["fixture", "fixture"]);
		assert.deepEqual(served.map(request => request.kind), ["executor", "executor"]);
		assert.ok(concreteGuidance, "completion tool explains which setting to change");
		const stored = parseGoalFile(path.join(cwd, goal.activePath));
		assert.equal(stored.status, "active");
		assert.equal(stored.usage.tokensUsed, 30);
	}
	if (queuedNote) {
		assert.ok(lines.includes("queued:fixture-note"));
		assert.ok(sawContextRefusal, "executor received context refusal");
		assert.deepEqual(served.map(r => r.kind), lateNote ? ["executor", "audit", "executor"] : ["executor", "executor"]);
		const stored = parseGoalFile(path.join(cwd, goal.activePath));
		assert.equal(stored.createdAt, goal.createdAt);
		assert.equal(stored.status, "active");
		assert.equal(stored.usage.tokensUsed, lateNote ? 40 : 30);
	}
	if (startDrift || evidenceDrift) {
		assert.ok(lines.includes(startDrift ? "fixture:start-format" : scenario === "audit-tool-start" ? "tool-start:mutated" : "fixture:context-format"));
		assert.deepEqual(served.map(r => r.kind), startDrift ? ["executor", "executor"] : ["executor", "audit", "executor"]);
		const stored = parseGoalFile(path.join(cwd, goal.activePath));
		assert.equal(stored.status, "active");
		assert.equal(stored.usage.tokensUsed, startDrift ? 30 : 40);
	}
	if (refusedBody) {
		assert.ok(lines.includes("attempt:fixture-note"), "auditor hook changed its follow-up body");
		assert.deepEqual(served.map(r => r.kind), ["executor", "audit", "executor"]);
		const stored = parseGoalFile(path.join(cwd, goal.activePath));
		assert.equal(stored?.status, "active");
		assert.equal(expected, 40);
		assert.equal(stored.usage.tokensUsed, expected);
	}
	if (metadata) {
		assert.equal(auditBodies.length, 1);
		assert.equal(auditBodies[0].metadata?.audit_trace, "loopback");
		assert.equal(auditBodies[0].model, "fixture");
		assert.deepEqual(served.map(r => r.kind), ["executor", "audit"]);
	}
	if (clamped) {
		assert.ok(lines.includes("effective:off"), "non-reasoning child clamps requested high to off");
		assert.deepEqual(served.map(r => r.kind), ["executor", "audit"]);
	}
	if (scenario === "audit-raw-event") {
		assert.ok(lines.includes("raw:mutated"), `raw hook absent; served=${JSON.stringify(served)} lines=${JSON.stringify(lines)}`);
		assert.deepEqual(served.map(r => r.kind), ["executor", "audit", "executor"]);
		const stored = parseGoalFile(path.join(cwd, goal.activePath));
		assert.equal(stored.status, "active");
		assert.equal(stored.usage.tokensUsed, 40);
	}
	if (terminalError) {
		assert.deepEqual(lines.filter(l => l.startsWith("report:")), ["report:toolUse:true", "report:error:false"]);
		assert.deepEqual(served.map(r => r.kind), ["executor", "audit", "audit", "executor"]);
	}
	if (childOverride) {
		assert.ok(lines.includes(scenario === "audit-endpoint" ? "endpoint:changed" : scenario.endsWith("-model") ? "model:other" : "thinking:changed"), "child actually changed its control");
		assert.deepEqual(served.map(r => r.kind), followup ? ["executor", "audit", "executor"] : ["executor", "executor"], "no request with changed controls may reach the provider");
		if (followup) {
			const stored = parseGoalFile(path.join(cwd, goal.activePath));
			assert.equal(stored?.status, "active");
			assert.equal(expected, 40); // 15 parent + 10 valid audit + 15 parent.
			assert.equal(stored.usage.tokensUsed, expected);
		}
	}
	const starts = lines.filter((l) => l === "start").length;
	const shutdowns = lines.filter((l) => l === "shutdown").length;
	console.log(JSON.stringify({ scenario, kinds: served.map((r) => r.kind), counted: recorded.usage.tokensUsed, expected, starts, shutdowns }));
	}
} finally {
	core?.scheduler.shutdown(); core?.runtime.clearContinuationState();
	if (session) { await session.abort(); session.dispose(); }
	server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
	rmSync(root, { recursive: true, force: true });
}
