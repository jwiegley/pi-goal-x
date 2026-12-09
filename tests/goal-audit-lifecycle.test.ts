import test from "node:test";
import assert from "node:assert/strict";
import {stabilizationHarness, deferred} from "./support/stabilization-utils.ts";
import {latestAuditorResultForGoal} from "../extensions/goal-ledger.ts";
import {buildGoalHistoryBlock} from "../extensions/goal-detail.ts";
import {readGoalLedger} from "../extensions/goal-ledger.ts";
import {goalRuntimeEvents, invalidateGoalLedgerCache} from "../extensions/goal-ledger.ts";
import {archiveGoalFile, writeActiveGoalFile, parseGoalFile, readActiveGoalPoolView} from "../extensions/storage/goal-files.ts";
import {acquireGoalLock} from "../extensions/storage/goal-lock.ts";
import {createGoal} from "../extensions/goal-record.ts";
import {goalStorageContext} from "../extensions/storage/goal-root.ts";
import fs, {mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import path from "node:path";
import { mutateSettingsLayer } from "../extensions/settings/mutate.ts";
import {runGoalBlockedFlow} from "../extensions/goal-update-flows.ts";

for (const locked of [false, true]) test(`queued user dispatch admits its newly focused legacy owner (locked: ${locked})`, async () => {
	const h = stabilizationHarness();
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		const legacy = writeActiveGoalFile(h.ctx, createGoal({objective: "Legacy queued owner", autoContinue: false, sisyphus: false}));
		const file = path.join(h.cwd, legacy.activePath!);
		writeFileSync(file, JSON.stringify({...legacy, createdAt: undefined}));
		await h.start();
		await h.event("before_agent_start", {prompt: "Initial goal"});
		await h.event("agent_start"); await h.event("turn_start");
		const loaded = readActiveGoalPoolView(h.ctx).get(legacy.id)!;
		h.core.state.goalsById.set(legacy.id, loaded);
		h.core.focus.setFocus(legacy.id, h.ctx, "selected");
		let aborted = 0;
		h.ctx.abort = () => {aborted++;};
		if (locked) lock = acquireGoalLock(h.ctx, legacy.id);
		await h.event("message_start", {message: {role: "user", content: "queued"}});
		const parsed = parseGoalFile(file)!;
		if (locked) {
			assert.equal(aborted, 1);
			assert.equal(readFileSync(file, "utf8").includes('"createdAt"'), false);
		} else {
			assert.equal(aborted, 0);
			assert.ok(readFileSync(file, "utf8").includes('"createdAt"'));
			assert.equal(h.core.state.goal?.createdAt, parsed.createdAt);
		}
	} finally {lock?.release(); await h.cleanup();}
});

test("post-run automatic compaction keeps an unfocused run unfocused", async () => {
	const h = stabilizationHarness();
	try {
		await h.start();
		h.core.focus.setFocus(null, h.ctx, "selected");
		await h.event("before_agent_start", {prompt: "Unfocused"});
		await h.event("agent_start"); await h.event("turn_start");
		const goal = h.goal;
		h.core.focus.setFocus(goal.id, h.ctx, "selected");
		const message = {role: "assistant", stopReason: "stop", usage: {input: 11, output: 4}};
		await h.event("turn_end", {message}); await h.event("agent_end", {messages: [message]});
		const result = await h.event("session_before_compact", {reason: "threshold"});
		assert.equal(result?.cancel, undefined);
		await h.event("session_compact", {reason: "threshold", compactionEntry: {id: "fixture-compact", usage: {input: 9, output: 3}}});
		await h.event("agent_settled", {});
		await h.event("session_shutdown");
		assert.equal(parseGoalFile(path.join(h.cwd, goal.activePath!))?.usage.tokensUsed, 0);
	} finally {await h.cleanup();}
});

const approved = {approved: true, output: "Evidence checked. <approved/>", model: "fixture"};
const stale = () => {throw new Error("This extension ctx is stale after session replacement or reload.");};

for (const transcriptFailed of [false, true]) for (const turnEnd of ["normal", "missing", "duplicate"]) test(`parent message usage survives end-event handoff (transcript failed: ${transcriptFailed}, turn_end: ${turnEnd})`, async () => {
	const h = stabilizationHarness();
	try {
		const other = writeActiveGoalFile(h.ctx, createGoal({objective: "Other billing target", autoContinue: false, sisyphus: false}));
		await h.start();
		await h.event("before_agent_start", {prompt: "Continue current goal."});
		await h.event("agent_start"); await h.event("turn_start");
		const reported = {role: "assistant", stopReason: "stop", usage: {input: 10, output: 3}};
		await h.event("message_end", {message: reported});
		h.ctx.isIdle = () => false;
		h.ctx.hasUI = true;
		h.ctx.ui.select = async (_title: string, choices: string[]) => choices.find(label => label.includes("Other billing target"));
		await h.core.invokeGoalCommand!("goal-focus", "", h.ctx);
		assert.equal(h.core.state.focusedGoalId, other.id);
		// A transcript append failure after message_end replaces the SDK's end events.
		const ended = transcriptFailed ? {role: "assistant", stopReason: "error", usage: {input: 0, output: 0}} : reported;
		if (turnEnd !== "missing") await h.event("turn_end", {message: ended});
		if (turnEnd === "duplicate") await h.event("turn_end", {message: ended});
		await h.event("agent_end", {messages: [ended]});
		await h.event("session_shutdown");
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 13);
		assert.equal(parseGoalFile(path.join(h.cwd, other.activePath!))?.usage.tokensUsed, 0);
	} finally {await h.cleanup();}
});

test("aborting the registered completion tool retires late approval but retains auditor usage", {timeout: 3000}, async () => {
	const started = deferred<void>(), release = deferred<void>();
	const controller = new AbortController();
	let childSignal: AbortSignal | undefined, dialogs = 0;
	const h = stabilizationHarness(async ({signal}) => {
		childSignal = signal;
		started.resolve();
		await release.promise;
		return {...approved, tokens: 31};
	});
	let pending: Promise<any> | undefined;
	try {
		await h.start();
		h.ctx.ui.custom = async () => {dialogs++; return "continue_working";};
		pending = h.tools.get("update_goal").execute("complete", {status: "complete"}, controller.signal, undefined, h.ctx);
		await Promise.race([started.promise, pending!.then(() => {throw new Error("Completion returned before auditor dispatch");})]);
		controller.abort();
		release.resolve();
		await pending;
		assert.equal(childSignal?.aborted, true, "parent cancellation must reach the running auditor");
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(disk?.status, "active");
		assert.equal(disk?.usage.tokensUsed, 31);
		assert.equal(dialogs, 0, "parent cancellation must not offer Escape bypass");
		assert.equal(h.ledger().some(e => e.type === "audit_result" && e.verdict === "approved"), false);
	} finally {release.resolve(); try {await pending;} finally {await h.cleanup();}}
});

test("aborting the registered blocked tool stops the Oracle and retains its reported usage", {timeout: 3000}, async t => {
	const stub = await import("./stubs/pi-coding-agent.ts");
	const sdk = await import("@earendil-works/pi-coding-agent");
	assert.equal(sdk.createAgentSession, stub.createAgentSession, "use the project test adapter, never a live provider");
	const h = stabilizationHarness(), controller = new AbortController();
	const started = deferred<void>(), stopped = deferred<void>();
	let listener: ((event: unknown) => void) | undefined, aborts = 0, disposals = 0;
	let pending: Promise<any> | undefined;
	const agent = {streamFunction: async () => ({result: async () => ({role: "assistant", usage: {input: 17, output: 6}}), async *[Symbol.asyncIterator]() {}})};
	t.mock.method(stub.fixtureSessions, "create", async () => ({session: {
		agent,
		subscribe(next: (event: unknown) => void) {listener = next; return () => {listener = undefined;};},
		async prompt() {
			await (await agent.streamFunction()).result();
			listener?.({type: "message_end", message: {role: "assistant", usage: {input: 0, output: 0}}});
			started.resolve(); await stopped.promise;
		},
		abort() {aborts++; stopped.resolve();},
		dispose() {disposals++;},
	}}));
	try {
		for (const [key, value] of [["enabled", true], ["provider", "fixture"], ["model", "fixture"]] as const)
			mutateSettingsLayer({scope: "project", cwd: h.cwd, mutation: {op: "set", path: ["oracle", key], value}});
		h.ctx.modelRegistry.find = () => ({provider: "fixture", id: "fixture"});
		await h.start();
		pending = h.tools.get("update_goal").execute("block", {status: "blocked", reason: "Need a different path"}, controller.signal, undefined, h.ctx);
		await Promise.race([started.promise, pending!.then(() => {throw new Error("Oracle returned before child prompt");})]);
		controller.abort();
		assert.equal(aborts, 1, "parent tool cancellation must stop the in-flight Oracle");
		await pending;
		assert.equal(disposals, 1);
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(disk?.status, "active");
		assert.equal(disk?.usage.tokensUsed, 23);
		assert.deepEqual(h.ledger().filter(e => e.type === "oracle_failed").map(e => e.errorCode), ["aborted"]);
		assert.equal(h.ledger().filter(e => e.type === "oracle_result").length, 0);
	} finally {stopped.resolve(); try {await pending;} finally {await h.cleanup();}}
});
test("Oracle charges original goal after focus changes while consultation is pending", {timeout: 3000}, async () => {
	const h = stabilizationHarness();
	const started = deferred<void>(), settled = deferred<void>();
	try {
		mutateSettingsLayer({scope: "project", cwd: h.cwd, mutation: {op: "set", path: ["oracle", "enabled"], value: true}});
		const other = writeActiveGoalFile(h.ctx, createGoal({objective: "New Oracle focus", autoContinue: false, sisyphus: false}));
		await h.start();
		const consult = runGoalBlockedFlow(h.core, h.ctx, "Need external credentials", [], async () => {
			started.resolve(); await settled.promise;
			return {ok: false, errorCode: "provider", message: "fixture failure", tokens: 23};
		});
		await started.promise;
		h.core.focus.setFocus(other.id, h.ctx, "selected");
		settled.resolve();
		await consult;
		await h.event("session_shutdown");
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 23);
		assert.equal(parseGoalFile(path.join(h.cwd, other.activePath!))?.usage.tokensUsed, 0);
		assert.equal(h.ledger().filter(e => e.type === "oracle_failed").length, 0);
	} finally {settled.resolve(); await h.cleanup();}
});

for (const disposition of ["needs_human", "actionable"] as const) test(`Oracle cannot apply ${disposition} to revised objective after billing`, async () => {
	const h = stabilizationHarness();
	const {consumeOracleFollowupMarker} = await import("../extensions/goal-oracle.ts");
	try {
		mutateSettingsLayer({scope: "project", cwd: h.cwd, mutation: {op: "set", path: ["oracle", "enabled"], value: true}});
		await h.start();
		const result = await runGoalBlockedFlow(h.core, h.ctx, "Need another path", [], async () => {
			writeActiveGoalFile(h.ctx, {...h.core.state.goal!, objective: "Revised during consultation"});
			return {ok: true, tokens: 23, advice: {disposition, diagnosis: "Obsolete diagnosis", alternatives: [{title: "Old plan", rationale: "Old objective", steps: ["Old step"], expectedEvidence: []}], recommendedIndex: 0, unresolvedQuestions: []}};
		});
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(disk?.objective, "Revised during consultation");
		assert.equal(disk?.usage.tokensUsed, 23);
		assert.equal(disk?.status, "active");
		assert.equal(consumeOracleFollowupMarker(h.ctx, h.goal), undefined);
		assert.doesNotMatch(JSON.stringify(result.content), /Obsolete diagnosis|Old step/);
		assert.equal(h.ledger().some(e => e.type === "goal_blocked"), false);
	} finally {consumeOracleFollowupMarker(h.ctx, h.goal); await h.cleanup();}
});

for (const boundary of ["storage root", "incarnation"] as const) test(`armed Oracle marker cannot cross ${boundary}`, async () => {
	const a = stabilizationHarness();
	const b = boundary === "storage root" ? stabilizationHarness() : a;
	try {
		mutateSettingsLayer({scope: "project", cwd: a.cwd, mutation: {op: "set", path: ["oracle", "enabled"], value: true}});
		await a.start();
		const original = a.core.state.goal!;
		await runGoalBlockedFlow(a.core, a.ctx, "Fixture missing", [], async () => ({
			ok: true, tokens: 23, advice: {disposition: "actionable", diagnosis: "Use manifest", alternatives: [{title: "Manifest", rationale: "local", steps: ["Read manifest"], expectedEvidence: []}], recommendedIndex: 0, unresolvedQuestions: []},
		}));
		assert.equal(a.ledger().filter(e => e.type === "oracle_result").length, 1);
		if (b !== a) {
			writeActiveGoalFile(b.ctx, {...b.goal, createdAt: original.createdAt});
			await b.start();
		} else {
			const successor = {...a.core.state.goal!, createdAt: new Date(Date.parse(original.createdAt) + 1000).toISOString()};
			writeActiveGoalFile(a.ctx, successor);
			await a.call("get_goal", {});
			assert.equal(a.core.state.goal?.createdAt, successor.createdAt);
		}
		const work = {toolName: "read", input: {path: "manifest"}};
		await b.event("before_agent_start", {prompt: "Read manifest"});
		await b.event("agent_start"); await b.event("turn_start");
		await b.event("tool_call", work);
		await b.event("turn_end", {message: {role: "assistant", stopReason: "stop"}});
		assert.equal(b.ledger().filter(e => e.type === "oracle_followup_attempted").length, 0, "unrelated work cannot consume original marker");
		if (b !== a) {
			await a.event("before_agent_start", {prompt: "Try recommended step"});
			await a.event("agent_start"); await a.event("turn_start");
			await a.event("tool_call", work);
			await a.event("turn_end", {message: {role: "assistant", stopReason: "stop"}});
			assert.equal(a.ledger().filter(e => e.type === "oracle_followup_attempted").length, 1);
		}
	} finally {if (b !== a) await b.cleanup(); await a.cleanup();}
});
for (const scenario of ["reminder", "followup", "successor", "departing run", "followup ledger contention"] as const) test(`recovered Oracle outcome respects ${scenario}`, async () => {
	const h = stabilizationHarness();
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	const reason = "Need another path";
	const args = {status: "blocked", reason};
	try {
		mutateSettingsLayer({scope: "project", cwd: h.cwd, mutation: {op: "set", path: ["oracle", "enabled"], value: true}});
		await h.start();
		await runGoalBlockedFlow(h.core, h.ctx, reason, [], async () => {
			lock = acquireGoalLock(h.ctx, h.goal.id);
			return {ok: true, tokens: 23, advice: {disposition: scenario === "successor" ? "needs_human" : "actionable", diagnosis: "Fixture missing", alternatives: [{title: "Local fixture", rationale: "Offline", steps: ["Read fixture manifest"], expectedEvidence: []}], recommendedIndex: 0, unresolvedQuestions: []}};
		});
		lock!.release(); lock = undefined;
		assert.equal(h.core.reconcileFocusedGoalFromDisk(h.ctx), true);
		assert.equal(h.core.state.goal?.usage.tokensUsed, 23);
		assert.equal(h.ledger().filter(e => e.type === "oracle_result").length, 1);
		if (scenario === "successor") {
			const original = h.core.state.goal!;
			writeActiveGoalFile(h.ctx, {...original, createdAt: new Date(Date.parse(original.createdAt) + 1000).toISOString()});
			let calls = 0;
			await runGoalBlockedFlow(h.core, h.ctx, reason, [], async () => {
				calls++; return {ok: false, errorCode: "provider", message: "successor consult", tokens: 0};
			});
			assert.equal(calls, 1, "same-ID successor needs its own consultation");
			assert.equal(h.core.state.goal?.status, "active");
			return;
		}
		const block = async () => {
			await h.event("tool_call", {toolName: "update_goal", input: args});
			return h.call("update_goal", args);
		};
		const replay = await block();
		if (scenario === "reminder") assert.match(replay.content[0].text, /Read fixture manifest/);
		await block();
		assert.equal(h.core.state.goal?.status, "active", "block request cannot count as its own follow-up");
		assert.equal(h.ledger().filter(e => e.type === "oracle_followup_attempted").length, 0);
		if (scenario === "departing run") {
			const owner = h.core.state.goal!;
			const other = writeActiveGoalFile(h.ctx, createGoal({objective: "Other running goal", autoContinue: false, sisyphus: false}));
			h.core.reconcileFocusedGoalFromDisk(h.ctx);
			h.core.focus.setFocus(other.id, h.ctx, "selected");
			await h.event("before_agent_start", {prompt: "Work on other goal."});
			await h.event("agent_start"); await h.event("turn_start");
			assert.equal(h.core.runningGoalId, other.id);
			h.ctx.hasUI = true;
			h.ctx.ui.select = async (_title: string, options: string[]) => options.find(option => option.includes(owner.id));
			await h.core.invokeGoalCommand!("goal-focus", "", h.ctx);
			assert.equal(h.core.state.focusedGoalId, owner.id);
			await h.event("tool_call", {toolName: "read", input: {path: "unrelated"}});
			assert.equal(h.ledger().filter(e => e.type === "oracle_followup_attempted").length, 0, "departing run must not consume newly focused goal's advice");
			await h.event("turn_end", {message: {role: "assistant", stopReason: "stop"}});
			await h.event("agent_end", {messages: []});
			await h.event("agent_settled", {aborted: false});
		}
		await h.event("before_agent_start", {prompt: "Try recommended step."});
		await h.event("agent_start"); await h.event("turn_start");
		const {hasPendingOracleAdviceForFocusedGoal: pending} = await import("../extensions/goal-oracle.ts");
		assert.equal(pending(h.ctx, h.goal), true, "original marker must survive until owner acts");
		const service = h.core.goalService;
		const append = service.appendEvents;
		const contended = scenario === "followup ledger contention";
		let rejected = 0;
		if (contended) service.appendEvents = function(ctx, events, opts) {
			if (events.some(e => e.type === "oracle_followup_attempted")) { rejected++; return false; }
			return append.call(this, ctx, events, opts);
		};
		let gate;
		try {
			gate = await h.event("tool_call", {toolName: "read", input: {path: "manifest"}});
			if (contended) {
				assert.equal(rejected, 1);
				assert.equal(h.ledger().filter(e => e.type === "oracle_followup_attempted").length, 0);
			}
		} finally { if (contended) service.appendEvents = append; }
		assert.equal(pending(h.ctx, h.goal), false, "owner read must consume its marker: " + JSON.stringify(gate));
		const reply = await block();
		assert.equal(h.core.state.goal?.status, "blocked", JSON.stringify({reply: reply.content, events: h.ledger().map(e => e.type)}));
		assert.deepEqual(h.ledger().flatMap(e => e.type === "oracle_followup_attempted" ? [e.firstToolName] : []), ["read"]);
		assert.equal(h.ledger().filter(e => e.type === "oracle_result").length, 1);
	} finally {lock?.release(); await h.cleanup();}
});
test("registered blocked requests wait for a dirty turn to flush before dispatching the Oracle", async t => {
	const stub = await import("./stubs/pi-coding-agent.ts");
	const sdk = await import("@earendil-works/pi-coding-agent");
	assert.equal(sdk.createAgentSession, stub.createAgentSession);
	const h = stabilizationHarness();
	let lock: ReturnType<typeof acquireGoalLock> | undefined, dispatches = 0;
	t.mock.method(stub.fixtureSessions, "create", async () => {
		dispatches++;
		throw new Error("Fixture failure before any usage");
	});
	try {
		for (const [key, value] of [["enabled", true], ["provider", "fixture"], ["model", "fixture"]] as const)
			mutateSettingsLayer({scope: "project", cwd: h.cwd, mutation: {op: "set", path: ["oracle", key], value}});
		h.ctx.modelRegistry.find = () => ({provider: "fixture", id: "fixture"});
		await h.start(); await h.event("turn_start");
		assert.equal(h.core.goalService.apply(h.ctx, {reconcile: false, mutate: g => ({...g, skipAuditor: true})}).ok, true);
		lock = acquireGoalLock(h.ctx, h.goal.id);
		const block = () => h.call("update_goal", {status: "blocked", reason: "Need another path"});
		await block(); await block();
		assert.equal(dispatches, 0, "unflushed requirements must not reach the Oracle");
		lock.release(); lock = undefined;
		await block();
		assert.equal(dispatches, 1, "retry may consult after successful flush");
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(disk?.skipAuditor, true);
		assert.equal(disk?.usage.tokensUsed, 0);
		assert.deepEqual(h.ledger().flatMap(e => e.type === "oracle_failed" ? [e.attempt] : []), [1]);
	} finally {lock?.release(); await h.cleanup();}
});
for (const success of [false, true]) test(`Oracle outcome survives contended billing (success: ${success})`, async () => {
	const h = stabilizationHarness();
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		mutateSettingsLayer({scope: "project", cwd: h.cwd, mutation: {op: "set", path: ["oracle", "enabled"], value: true}});
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 23}, h.ctx);
		await runGoalBlockedFlow(h.core, h.ctx, "Need another path", [], async () => {
			lock = acquireGoalLock(h.ctx, h.goal.id);
			if (!success) return {ok: false, errorCode: "provider", message: "fixture failure", tokens: 23};
			return {ok: true, tokens: 23, advice: {disposition: "actionable", diagnosis: "Try the local fixture", alternatives: [{title: "Local", rationale: "Offline", steps: ["Read fixture"], expectedEvidence: []}], recommendedIndex: 0, unresolvedQuestions: []}};
		});
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 0);
		let extraDispatches = 0;
		await runGoalBlockedFlow(h.core, h.ctx, "Need another path", [], async () => {
			extraDispatches++;
			return {ok: false, errorCode: "provider", message: "unexpected repeat consultation", tokens: 7};
		});
		assert.equal(extraDispatches, 0, "pending outcome must prevent repeat consultation before lock release");
		lock!.release(); lock = undefined;
		assert.equal(h.core.reconcileFocusedGoalFromDisk(h.ctx), true);
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(disk?.usage.tokensUsed, 23);
		assert.equal(disk?.status, "budget_limited");
		assert.deepEqual(h.ledger().flatMap(e => e.type === "oracle_failed" ? [e.attempt] : []), success ? [] : [1]);
		assert.deepEqual(h.ledger().flatMap(e => e.type === "oracle_result" ? [e.disposition] : []), success ? ["actionable"] : []);
		const {hasPendingOracleAdviceForFocusedGoal} = await import("../extensions/goal-oracle.ts");
		assert.equal(hasPendingOracleAdviceForFocusedGoal(h.ctx, h.goal), false);
	} finally {lock?.release(); await h.cleanup();}
});

for (const [lockGoal, tokens] of [[true, 23], [false, 23], [false, 0]] as const)
test(`Oracle failure survives ledger contention (goal lock: ${lockGoal}, tokens: ${tokens})`, async () => {
	const h = stabilizationHarness(), storage = goalStorageContext(h.ctx);
	const {goalLedgerPath} = await import("../extensions/goal-ledger.ts");
	const appendLock = path.join(path.dirname(goalLedgerPath(storage)), ".goal-events.lock.sqlite");
	let lock: ReturnType<typeof acquireGoalLock> | undefined, blocked = false, calls = 0;
	const used = () => parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed;
	const block = () => runGoalBlockedFlow(h.core, h.ctx, "Need another path", [], async () => {
		if (++calls === 1 && lockGoal) lock = acquireGoalLock(storage, h.goal.id);
		return {ok: false, errorCode: "provider", message: "fixture failure", tokens};
	});
	try {
		for (const [key, value] of [["enabled", true], ["maxFailedAttemptsPerBlocker", 1]] as const)
			mutateSettingsLayer({scope: "project", cwd: h.cwd, mutation: {op: "set", path: ["oracle", key], value}});
		mkdirSync(appendLock); blocked = true;
		await h.start();
		await block();
		assert.equal(used(), lockGoal ? 0 : tokens);
		lock?.release(); lock = undefined;
		h.core.reconcileFocusedGoalFromDisk(h.ctx);
		assert.equal(used(), tokens, "debit must commit despite ledger contention");
		await block(); await block();
		assert.equal(calls, 1, "unrecorded outcome must prevent repeat consultation");
		assert.equal(used(), tokens);
		const file = path.join(h.cwd, h.goal.activePath!);
		const pause = !lockGoal && tokens === 0;
		if (pause) writeActiveGoalFile(storage, {...parseGoalFile(file)!, status: "paused"});
		fs.rmdirSync(appendLock); blocked = false;
		if (pause) {
			h.core.reconcileFocusedGoalFromDisk(h.ctx);
			assert.equal(parseGoalFile(file)?.status, "paused");
			assert.deepEqual(h.ledger().flatMap(e => e.type === "oracle_failed" ? [e.attempt] : []), [1]);
			writeActiveGoalFile(storage, {...parseGoalFile(file)!, status: "active"});
		}
		await block();
		assert.equal(calls, 1, "recovered failure counts toward consultation cap");
		assert.equal(h.core.state.goal?.status, "blocked");
		assert.equal(used(), tokens);
		assert.deepEqual(h.ledger().flatMap(e => e.type === "oracle_failed" && e.message === "fixture failure" ? [e.attempt] : []), [1]);
	} finally {
		if (blocked) fs.rmdirSync(appendLock);
		lock?.release();
		await h.cleanup();
	}
});
for (const reason of ["quit", "reload"] as const) test(`${reason} settles budget transition after deferred Oracle debit and contended outcome`, async () => {
	const h = stabilizationHarness(), storage = goalStorageContext(h.ctx);
	const {goalLedgerPath} = await import("../extensions/goal-ledger.ts");
	const appendLock = path.join(path.dirname(goalLedgerPath(storage)), ".goal-events.lock.sqlite");
	let lock: ReturnType<typeof acquireGoalLock> | undefined, blocked = false;
	let closing: Promise<unknown> | undefined;
	const disk = () => parseGoalFile(path.join(h.cwd, h.goal.activePath!));
	try {
		mutateSettingsLayer({scope: "project", cwd: h.cwd, mutation: {op: "set", path: ["oracle", "enabled"], value: true}});
		mkdirSync(appendLock); blocked = true;
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 23}, h.ctx);
		await runGoalBlockedFlow(h.core, h.ctx, "Need another path", [], async () => {
			lock = acquireGoalLock(storage, h.goal.id);
			return {ok: false, errorCode: "provider", message: "fixture failure", tokens: 23};
		});
		assert.equal(disk()?.usage.tokensUsed, 0);
		lock!.release(); lock = undefined;
		assert.equal(h.core.reconcileFocusedGoalFromDisk(h.ctx), false);
		assert.equal(disk()?.usage.tokensUsed, 23);
		closing = Promise.resolve(h.event("session_shutdown", {reason}));
		fs.rmdirSync(appendLock); blocked = false;
		await closing;
		assert.equal(disk()?.usage.tokensUsed, 23);
		assert.equal(disk()?.status, "budget_limited", "shutdown must persist exhausted budget");
		assert.deepEqual(h.ledger().flatMap(e => e.type === "goal_budget_limited" ? [[e.budget, e.tokensUsed]] : []), [[23, 23]]);
		assert.deepEqual(h.ledger().flatMap(e => e.type === "oracle_failed" ? [e.attempt] : []), [1]);
	} finally {
		if (blocked) fs.rmdirSync(appendLock);
		lock?.release();
		await closing;
		await h.cleanup();
	}
});
test("Oracle failure still counts when its debit exhausts the budget", async () => {
	const h = stabilizationHarness();
	try {
		mutateSettingsLayer({scope: "project", cwd: h.cwd, mutation: {op: "set", path: ["oracle", "enabled"], value: true}});
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 23}, h.ctx);
		await runGoalBlockedFlow(h.core, h.ctx, "Need external credentials", [], async () => ({ok: false, errorCode: "provider", message: "fixture failure", tokens: 23}));
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(disk?.usage.tokensUsed, 23);
		assert.equal(disk?.status, "budget_limited");
		assert.deepEqual(h.ledger().flatMap(e => e.type === "oracle_failed" ? [e.attempt] : []), [1]);
	} finally {await h.cleanup();}
});

test("Oracle records actionable advice without arming it when the debit exhausts the budget", async () => {
	const h = stabilizationHarness();
	try {
		mutateSettingsLayer({scope: "project", cwd: h.cwd, mutation: {op: "set", path: ["oracle", "enabled"], value: true}});
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 23}, h.ctx);
		await runGoalBlockedFlow(h.core, h.ctx, "Need another path", [], async () => ({
			ok: true, tokens: 23,
			advice: {disposition: "actionable", diagnosis: "Try the local fixture", alternatives: [{title: "Local", rationale: "Available offline", steps: ["Read fixture"], expectedEvidence: []}], recommendedIndex: 0, unresolvedQuestions: []},
		}));
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(disk?.usage.tokensUsed, 23);
		assert.equal(disk?.status, "budget_limited");
		assert.deepEqual(h.ledger().flatMap(e => e.type === "oracle_result" ? [e.disposition] : []), ["actionable"]);
		const {hasPendingOracleAdviceForFocusedGoal} = await import("../extensions/goal-oracle.ts");
		assert.equal(hasPendingOracleAdviceForFocusedGoal(h.ctx, h.goal), false);
	} finally {await h.cleanup();}
});

for (const [control, initial, changed] of [
	["disableTasks", true, false], ["disableContracts", true, false], ["auditorProjectResources", false, true],
	["auditorTimeoutMinutes", 1, 2], ["auditorMaxToolCalls", 2, 3],
] as const) test(`completion rejects changed effective ${control} during audit`, async () => {
	const pending = deferred<any>(), started = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;});
	let completion: Promise<any> | undefined;
	try {
		await h.start();
		const set = (value: boolean | number) => mutateSettingsLayer({scope: "project", cwd: h.cwd, mutation: {op: "set", path: [control], value}});
		set(initial);
		completion = h.call("update_goal", {status: "complete"});
		await started.promise;
		set(changed);
		pending.resolve({...approved, tokens: 19});
		const result = await completion;
		assert.notEqual(result.terminate, true);
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(disk?.status, "active");
		assert.equal(disk?.usage.tokensUsed, 19);
	} finally {pending.resolve(approved); await completion; await h.cleanup();}
});
for (const event of ["session_start", "session_tree", "session_shutdown"]) test(`${event}: stale getters cannot skip cleanup`, async () => {
	const h = stabilizationHarness();
	try {
		let invalidated = false;
		const ctx = new Proxy(h.ctx, {get(target, key) {if (invalidated && (key === "hasUI" || key === "cwd" || key === "sessionManager")) return stale(); return Reflect.get(target, key);}});
		await h.event("session_start", {reason: "start"}, ctx);
		let unsubscribed = 0;
		h.core.terminalInputUnsubscribe = () => {unsubscribed++;};
		invalidated = true;
		await h.event(event, {reason: "start"}, ctx);
		assert.equal(unsubscribed, 1);
		assert.equal(h.core.terminalInputUnsubscribe, null);
		assert.equal(h.core.view.auditAnimationTimer, null);
		assert.equal(h.core.view.widgetRef.current, null);
	} finally {await h.cleanup();}
});

test("unexpected teardown errors stay observable after every local cleanup step", async () => {
	const h = stabilizationHarness();
	try {
		await h.start();
		h.core.terminalInputUnsubscribe = () => {throw new Error("unsubscribe failed");};
		h.core.view.auditAnimationTimer = setInterval(() => {}, 1000);
		await assert.rejects(h.event("session_shutdown"), /unsubscribe failed/);
		assert.equal(h.core.terminalInputUnsubscribe, null);
		assert.equal(h.core.view.auditAnimationTimer, null);
		assert.equal(h.core.view.widgetRef.current, null);
	} finally {await h.cleanup();}
});

for (const includeTurnEnd of [false, true]) test(`quit abort drains the original run without pausing new focus (turn_end: ${includeTurnEnd})`, {timeout: 3000}, async () => {
	const h = stabilizationHarness();
	try {
		await h.start();
		await h.event("agent_start"); await h.event("turn_start");
		const other = writeActiveGoalFile(h.ctx, createGoal({objective: "Other focus", autoContinue: false, sisyphus: false}));
		h.core.state.goalsById.set(other.id, other);
		h.core.focus.setFocus(other.id, h.ctx, "selected");
		const controller = new AbortController(), aborted = deferred<void>();
		h.ctx.signal = controller.signal; h.ctx.isIdle = () => false;
		h.ctx.abort = () => {controller.abort(); aborted.resolve();};
		const quitting = h.event("session_shutdown", {reason: "quit"});
		await aborted.promise;
		const message = {role: "assistant", stopReason: "aborted", usage: {input: 10, output: 3, totalTokens: 13}};
		await h.event("message_end", {message});
		if (includeTurnEnd) await h.event("turn_end", {message});
		await h.event("agent_end", {messages: [message]}); await quitting;
		const disk = parseGoalFile(path.join(h.cwd, other.activePath!));
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 13);
		assert.equal(disk?.usage.tokensUsed, 0);
		assert.equal(disk?.status, "active");
		assert.equal(h.ledger().filter(e => e.type === "goal_paused" && e.goalId === other.id).length, 0);
	} finally {await h.cleanup();}
});

test("clean quit bills reported usage at settlement when both transcript appends suppress end events", {timeout: 3000}, async () => {
	const h = stabilizationHarness(), aborted = deferred<void>();
	let closed = false, quitting: Promise<unknown> | undefined;
	try {
		await h.start();
		await h.event("agent_start"); await h.event("turn_start");
		h.ctx.isIdle = () => false;
		h.ctx.abort = () => {aborted.resolve();};
		quitting = h.event("session_shutdown", {reason: "quit"}).then(() => {closed = true;});
		await aborted.promise;
		await h.event("message_end", {message: {role: "assistant", stopReason: "stop", usage: {input: 10, output: 3}}});
		// The host fails to append both the real and the synthetic assistant message:
		// neither turn_end nor agent_end is delivered. The outer run still settles.
		await h.event("agent_settled", {aborted: true});
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.equal(closed, true, "settlement must release quit without agent_end");
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 13);
	} finally {
		if (quitting && !closed) await h.event("agent_end", {messages: []});
		await quitting;
		await h.cleanup();
	}
});
test("clean quit drains parent usage before returning", {timeout: 3000}, async () => {
	const h = stabilizationHarness();
	try {
		await h.start();
		await h.event("agent_start");
		await h.event("turn_start");
		h.ctx.isIdle = () => false;
		let aborted = 0, closed = false;
		h.ctx.abort = () => {aborted++;};
		const quitting = h.event("session_shutdown", {reason: "quit"}).then(() => {closed = true;});
		await new Promise<void>(resolve => setImmediate(resolve));
		const early = closed;
		const message = {role: "assistant", stopReason: "aborted", usage: {input: 10, output: 3, totalTokens: 13}};
		await h.event("turn_end", {message});
		await h.event("agent_end", {messages: [message]});
		await quitting;
		assert.equal(early, false, "quit returned before final usage");
		assert.equal(aborted, 1);
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 13);
	} finally {await h.cleanup();}
});

test("replacement waits for clean quit to bill outgoing root; idle quit needs no abort", {timeout: 3000}, async () => {
	const h = stabilizationHarness(), incoming = stabilizationHarness();
	try {
		await h.start();
		await h.event("agent_start");
		await h.event("turn_start");
		h.ctx.isIdle = () => false;
		h.ctx.abort = () => {};
		const quitting = h.event("session_shutdown", {reason: "quit"});
		const starting = h.event("session_start", {reason: "start"}, incoming.ctx);
		await h.event("agent_end", {messages: [{role: "assistant", stopReason: "aborted", usage: {input: 7, output: 4, totalTokens: 11}}]});
		await Promise.all([quitting, starting]);
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 11);
		assert.ok(h.core.sessionOwner && "manager" in h.core.sessionOwner);
		assert.equal(h.core.sessionOwner.manager, incoming.ctx.sessionManager);
		incoming.ctx.abort = () => assert.fail("idle quit must not abort");
		await h.event("session_shutdown", {reason: "quit"}, incoming.ctx);
		assert.equal(parseGoalFile(path.join(incoming.cwd, incoming.goal.activePath!))?.usage.tokensUsed, 0);
	} finally {await h.cleanup(); await incoming.cleanup();}
});

test("shutdown aborts a real pending audit, records one outcome and ignores late callbacks", async () => {
	const pending = deferred<any>(), started = deferred<any>();
	let args: any;
	const h = stabilizationHarness(async options => {args = options; started.resolve(null); return pending.promise;});
	try {
		await h.start();
		const result = h.call("update_goal", {status: "complete"});
		await started.promise;
		let closed = false;
		const shutdown = h.event("session_shutdown").then(() => {closed = true;});
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.equal(args.signal.aborted, true);
		assert.equal(h.ledger().filter(e => e.type === "audit_result" || e.type === "audit_skipped").length, 1);
		args.onProgress({phase: "running", recentOutput: ["late"]});
		const returnedBeforeBilling = closed;
		pending.resolve({...approved, tokens: 31});
		await shutdown;
		assert.equal(returnedBeforeBilling, false, "clean shutdown must wait for the cancelled provider's usage");
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 31);
		await result;
		assert.equal(h.ledger().filter(e => e.type === "audit_result" || e.type === "audit_skipped").length, 1);
		assert.equal(h.core.view.auditProgress, null);
		assert.equal(h.core.view.auditAnimationTimer, null);
		assert.equal(h.core.state.goal?.status, "active");
	} finally {pending.resolve(approved); await h.cleanup();}
});

test("a throwing auditor is settled and releases all audit resources", async () => {
	const h = stabilizationHarness(async () => {throw new Error("auditor crashed");});
	try {
		await h.start();
		const result = await h.call("update_goal", {status: "complete"});
		assert.match(result.content[0].text, /auditor crashed/);
		assert.equal(h.core.view.auditAnimationTimer, null);
		assert.equal(h.core.view.auditProgress, null);
		assert.equal(h.ledger().filter(e => e.type === "audit_result").length, 1);
	} finally {await h.cleanup();}
});

test("a replacement completion with the auditor disabled retires the running attempt", async () => {
	const pending = deferred<any>(), started = deferred<any>();
	let signal!: AbortSignal;
	const h = stabilizationHarness(async args => {signal = args.signal; started.resolve(null); return pending.promise;});
	let first: Promise<any> | undefined;
	try {
		await h.start(); first = h.call("update_goal", {status: "complete"}); await started.promise;
		h.core.focus.updateFocused({...h.core.state.goal!, skipAuditor: true}, h.ctx);
		await h.call("update_goal", {status: "complete"});
		assert.equal(signal.aborted, true, "the replaced independent auditor must actually stop");
		assert.equal(h.core.state.activeAudit, null);
		assert.equal(h.core.view.auditAnimationTimer, null);
		assert.equal(h.core.state.goal?.status, "complete");
		const settled = h.ledger().filter(e => e.type === "audit_result" || e.type === "audit_skipped");
		assert.equal(settled.length, 2, "each accepted attempt has exactly one outcome");
		await h.event("turn_end", {message: {role: "assistant", stopReason: "stop", usage: {input: 0, output: 0}}});
		const archive = h.ledger().find(e => e.type === "goal_archived" && e.goalId === h.goal.id);
		assert.ok(archive?.type === "goal_archived" && archive.archivePath);
		const file = path.join(h.cwd, archive.archivePath);
		const before = parseGoalFile(file)!;
		pending.resolve({...approved, tokens: 31}); await first;
		await h.event("session_shutdown");
		const saved = parseGoalFile(file)!;
		assert.equal(saved.createdAt, before.createdAt);
		assert.equal(saved.usage.tokensUsed, before.usage.tokensUsed + 31);
		assert.deepEqual(h.ledger().filter(e => e.type === "audit_result" || e.type === "audit_skipped"), settled);
	} finally {pending.resolve(approved); await first; await h.cleanup();}
});

test("a newer audit start supersedes an older verdict in every history reader", async () => {
	const h = stabilizationHarness();
	try {
		const events: any = [{type: "audit_result", goalId: h.goal.id, verdict: "approved", report: "old success", at: "2026-10-26T00:00:00Z"}, {type: "audit_started", goalId: h.goal.id, at: "2026-10-27T00:00:00Z"}];
		assert.equal(latestAuditorResultForGoal(events, h.goal.id), undefined);
		const text = buildGoalHistoryBlock(h.goal, events);
		assert.match(text, /no recorded result/i);
		assert.doesNotMatch(text, /Last audit: approved/);
	} finally {await h.cleanup();}
});

test("overlapping sessions cannot attribute an older result to the newest audit", async () => {
	const a = deferred<any>(), b = deferred<any>(), aStarted = deferred<any>(), bStarted = deferred<any>();
	const first = stabilizationHarness(async () => {aStarted.resolve(null); return a.promise;});
	const second = stabilizationHarness(async () => {bStarted.resolve(null); return b.promise;});
	let firstResult: Promise<any> | undefined, secondResult: Promise<any> | undefined;
	try {
		await first.start();
		firstResult = first.call("update_goal", {status: "complete"});
		await aStarted.promise;
		const shared = {...second.ctx, cwd: first.cwd};
		await second.event("session_start", {reason: "start"}, shared);
		secondResult = second.call("update_goal", {status: "complete"}, shared);
		await bStarted.promise;
		a.resolve({...approved, approved: false, output: "older rejection"});
		await firstResult;
		assert.equal(latestAuditorResultForGoal(readGoalLedger({cwd: first.cwd}).events, first.goal.id), undefined, "newest audit still has no outcome");
	} finally {
		a.resolve(approved); b.resolve(approved);
		await Promise.allSettled([firstResult, secondResult]);
		await second.cleanup(); await first.cleanup();
	}
});

for (const external of [false, true]) test(`project replacement flushes the original ${external ? "external" : "default"} storage owner`, async () => {
	const h = stabilizationHarness(), incoming = stabilizationHarness();
	try {
		if (external) {
			h.ctx.goalStorageRoot = path.join(h.cwd, "custom-pool");
			mkdirSync(h.ctx.goalStorageRoot, {recursive: true});
			writeActiveGoalFile(h.ctx, h.goal);
			const entries = h.ctx.sessionManager.getBranch();
			h.ctx.sessionManager.getBranch = () => entries.map((entry: any) => ({...entry, data: {...entry.data, storageRoot: h.ctx.goalStorageRoot}}));
		}
		writeActiveGoalFile(incoming.ctx, {...incoming.goal, objective: "Replacement project's independent work"});
		const beforeIncoming = incoming.disk();
		await h.start();
		await h.call("set_goal_tasks", {tasks: [{id: "task", title: "Finish"}], block_completion: true});
		await h.event("turn_end", {message: {role: "assistant", stopReason: "stop"}});
		await h.event("turn_start");
		await h.call("update_goal_task", {task_id: "task", status: "complete", evidence: "verified"});
		await h.event("session_start", {reason: "start"}, incoming.ctx);
		const outgoing = readGoalLedger(external ? {cwd: h.cwd, goalStorageRoot: h.ctx.goalStorageRoot} : {cwd: h.cwd});
		assert.ok(outgoing.events.some(e => e.type === "task_complete"));
		assert.equal(incoming.disk(), beforeIncoming, "incoming file is never the outgoing transaction's destination");
		assert.equal(h.core.state.goal?.objective, "Replacement project's independent work");
		await h.event("session_shutdown", {}, h.ctx);
		assert.equal(h.core.state.goal?.objective, "Replacement project's independent work", "late shutdown cannot retire the replacement");
	} finally {await h.event("session_shutdown", {}, incoming.ctx); await h.cleanup(); await incoming.cleanup();}
});

test("late audit progress and finally cannot touch the replacement audit with equal external IDs", async () => {
	const old = deferred<any>(), next = deferred<any>(), firstStarted = deferred<any>(), nextStarted = deferred<any>();
	const callbacks: any[] = [];
	const h = stabilizationHarness(async args => {
		callbacks.push(args);
		if (callbacks.length === 1) {firstStarted.resolve(null); return old.promise;}
		nextStarted.resolve(null); return next.promise;
	});
	const incoming = stabilizationHarness();
	let first: Promise<any> | undefined, second: Promise<any> | undefined;
	try {
		await h.start(); first = h.call("update_goal", {status: "complete"}); await firstStarted.promise;
		await h.event("session_start", {reason: "start"}, incoming.ctx);
		second = h.call("update_goal", {status: "complete"}, incoming.ctx); await nextStarted.promise;
		const progress = h.core.view.auditProgress, timer = h.core.view.auditAnimationTimer;
		callbacks[0].onProgress({phase: "running", recentOutput: ["obsolete"]});
		old.resolve(approved); await first;
		assert.equal(h.core.view.auditProgress, progress);
		assert.equal(h.core.view.auditAnimationTimer, timer);
		assert.equal(callbacks[0].signal.aborted, true);
		assert.equal(h.core.state.goal?.status, "active");
		assert.equal(h.ledger().filter(e => e.type === "audit_result").length, 1);
		assert.equal(incoming.ledger().filter(e => e.type === "audit_result").length, 0);
	} finally {
		old.resolve(approved); next.resolve({...approved, approved: false});
		await Promise.allSettled([first, second]);
		await h.event("session_shutdown", {}, incoming.ctx); await h.cleanup(); await incoming.cleanup();
	}
});

test("parent cancellation releases an open Escape choice without resetting other modals", {timeout: 3000}, async () => {
	const started = deferred<void>(), interrupted = deferred<void>(), shown = deferred<void>(), closed = deferred<string>();
	const controller = new AbortController();
	const h = stabilizationHarness(async () => {
		started.resolve(); await interrupted.promise;
		return {approved: false, output: "", error: "Auditor aborted.", tokens: 31};
	});
	let tool: Promise<any> | undefined;
	try {
		await h.start();
		h.ctx.hasUI = true; h.ctx.mode = "tui";
		h.ctx.ui.custom = async () => {shown.resolve(); return closed.promise;};
		tool = h.tools.get("update_goal").execute("complete", {status: "complete"}, controller.signal, undefined, h.ctx);
		await started.promise;
		h.core.view.abortAudit(); interrupted.resolve();
		await shown.promise;
		h.core.state.enterModal();
		controller.abort(); closed.resolve("continue_working");
		await tool;
		assert.equal(h.core.state.goalModalDepth, 1, "release only the cancelled choice");
		h.core.state.exitModal();
		assert.equal(h.core.state.goalModalDepth, 0);
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(disk?.status, "active");
		assert.equal(disk?.usage.tokensUsed, 31);
	} finally {interrupted.resolve(); closed.resolve("continue_working"); try {await tool;} finally {await h.cleanup();}}
});

test("child-only auditor abort does not open the Escape choice", async () => {
	const h = stabilizationHarness(async () => ({approved: false, output: "", error: "Auditor aborted.", tokens: 31}));
	let dialogs = 0;
	try {
		await h.start();
		h.ctx.hasUI = true; h.ctx.mode = "tui";
		h.ctx.ui.custom = async () => {dialogs++; return "continue_working";};
		await h.call("update_goal", {status: "complete"});
		assert.equal(dialogs, 0);
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(disk?.status, "active");
		assert.equal(disk?.usage.tokensUsed, 31);
	} finally {await h.cleanup();}
});
test("session replacement while the Escape choice is pending retires exactly one attempt", async () => {
	const pending = deferred<any>(), started = deferred<any>(), choice = deferred<string>(), shown = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;}), incoming = stabilizationHarness();
	let result: Promise<any> | undefined;
	try {
		h.ctx.hasUI = true;
		h.ctx.mode = "tui";
		h.ctx.ui.custom = async () => {shown.resolve(null); return choice.promise;};
		await h.start(); result = h.call("update_goal", {status: "complete"}); await started.promise;
		h.core.view.abortAudit(); pending.resolve({...approved, approved: false, error: "Auditor aborted."}); await shown.promise;
		await h.event("session_start", {reason: "start"}, incoming.ctx);
		h.core.state.goalModalDepth = 1;
		choice.resolve("complete_without_audit"); await result;
		assert.equal(h.core.state.goalModalDepth, 1, "old dialog cannot consume the new modal lease");
		assert.equal(h.core.state.goal?.status, "active");
		assert.equal(h.ledger().filter(e => e.type === "audit_result" || e.type === "audit_skipped").length, 1);
	} finally {choice.resolve("continue_working"); pending.resolve(approved); await result; await h.event("session_shutdown", {}, incoming.ctx); await h.cleanup(); await incoming.cleanup();}
});

for (const mode of ["rpc", "tui"] as const) test(`clean quit cancels pending set_goal_tasks confirmation (${mode})`, {timeout: 3000}, async () => {
	const h = stabilizationHarness(), controller = new AbortController();
	const shown = deferred<void>(), dismissed = deferred<string | undefined>();
	let dismissals = 0, parent: Promise<void> | undefined, quitting: Promise<void> | undefined;
	try {
		h.ctx.hasUI = true; h.ctx.mode = mode;
		h.ctx.isIdle = () => false;
		h.ctx.abort = () => controller.abort();
		h.ctx.ui.select = async (_title: string, _items: string[], opts?: {signal?: AbortSignal}) => {
			opts?.signal?.addEventListener("abort", () => {dismissals++; dismissed.resolve(undefined);}, {once: true});
			shown.resolve(); return dismissed.promise;
		};
		h.ctx.ui.setWorkingVisible = () => {};
		h.ctx.ui.custom = async (factory: any) => {
			const component = factory({getShowHardwareCursor: () => false, setShowHardwareCursor() {}, requestRender() {}}, {}, {},
				(value: string | undefined) => {dismissals++; dismissed.resolve(value);});
			shown.resolve(); try {return await dismissed.promise;} finally {component.dispose();}
		};
		await h.start(); await h.event("agent_start"); await h.event("turn_start");
		const result = h.tools.get("set_goal_tasks").execute("tasks", {tasks: [{id: "new", title: "Unconfirmed"}]}, controller.signal, undefined, h.ctx);
		parent = result.then(async () => {
			const message = {role: "assistant", stopReason: "aborted", usage: {input: 10, output: 3}};
			await h.event("turn_end", {message}); await h.event("agent_end", {messages: [message]});
		});
		await shown.promise; quitting = h.event("session_shutdown", {reason: "quit"});
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.equal(dismissals, 1, "quit must cancel the outstanding confirmation without a user reply");
		await parent; await quitting;
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.deepEqual(disk?.taskList, h.goal.taskList);
		assert.equal(disk?.usage.tokensUsed, 13);
	} finally {dismissed.resolve(undefined); await parent; await quitting; await h.cleanup();}
});

test("clean quit closes the Escape dialog without input before draining parent usage", {timeout: 3000}, async () => {
	const shown = deferred<void>(), dismissed = deferred<string | undefined>();
	const h = stabilizationHarness(async () => {
		h.core.view.abortAudit();
		return {...approved, approved: false, error: "Auditor aborted.", tokens: 31};
	});
	let result: Promise<any> | undefined, quitting: Promise<void> | undefined, parent: Promise<void> | undefined;
	let dismissals = 0;
	try {
		h.ctx.hasUI = true;
		h.ctx.mode = "tui";
		h.ctx.isIdle = () => false;
		h.ctx.abort = () => {};
		h.ctx.ui.setWorkingVisible = () => {};
		h.ctx.ui.custom = async (factory: any) => {
			const tui = {getShowHardwareCursor: () => false, setShowHardwareCursor() {}, requestRender() {}};
			const component = factory(tui, {}, {}, (value: string | undefined) => {dismissals++; dismissed.resolve(value);});
			shown.resolve();
			try {return await dismissed.promise;} finally {component.dispose();}
		};
		await h.start();
		await h.event("agent_start"); await h.event("turn_start");
		result = h.call("update_goal", {status: "complete"});
		await shown.promise;
		// Pi cannot deliver agent_end until the pending tool returns.
		parent = result!.then(async () => {
			const message = {role: "assistant", stopReason: "aborted", usage: {input: 10, output: 3, totalTokens: 13}};
			await h.event("turn_end", {message}); await h.event("agent_end", {messages: [message]});
		});
		quitting = h.event("session_shutdown", {reason: "quit"});
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.equal(dismissals, 1, "shutdown must dismiss the pending dialog without user input");
		await parent; await quitting;
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(disk?.status, "active");
		assert.equal(disk?.usage.tokensUsed, 44);
		assert.equal(h.ledger().filter(e => e.type === "audit_skipped").length, 0);
	} finally {dismissed.resolve("continue_working"); await result; await parent; await quitting; await h.cleanup();}
});

test("Escape bypass reports a skipped audit, not completion, when requirements changed in the dialog", async () => {
	const h = stabilizationHarness(async () => {
		h.core.view.abortAudit();
		return {approved: false, output: "", error: "Auditor aborted."};
	});
	const messages: string[] = [];
	try {
		await h.start();
		h.ctx.hasUI = true;
		h.ctx.mode = "tui";
		h.core.auditMessages.enqueue = (_ctx, message) => {messages.push(String(message.content));};
		h.ctx.ui.custom = async () => {
			writeActiveGoalFile(h.ctx, {...h.core.state.goal!, objective: "Changed requirement"});
			return "complete_without_audit";
		};
		const result = await h.call("update_goal", {status: "complete"});
		assert.match(result.content[0].text, /changed during the audit/i);
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.status, "active");
		assert.ok(h.ledger().some(e => e.type === "audit_skipped"));
		assert.ok(messages.some(text => /audit skipped/i.test(text)));
		assert.ok(!messages.some(text => /goal completed/i.test(text)));
	} finally {await h.cleanup();}
});
test("a retired resume selector cannot open a dialog for the replacement's paused goal", async () => {
	const h = stabilizationHarness(), incoming = stabilizationHarness();
	const selected = deferred<any>(), shown = deferred<any>();
	let confirms = 0, resuming: Promise<any> | undefined;
	try {
		h.ctx.hasUI = true;
		h.ctx.mode = "tui";
		h.ctx.sessionManager.getBranch = () => [];
		h.ctx.ui.select = async () => {shown.resolve(null); return selected.promise;};
		h.ctx.ui.confirm = async () => {confirms++; return true;};
		writeActiveGoalFile(h.ctx, {...h.goal, id: "second-goal", activePath: undefined});
		writeActiveGoalFile(incoming.ctx, {...incoming.goal, status: "paused"});
		resuming = h.event("session_start", {reason: "resume"});
		await shown.promise;
		await h.event("session_start", {reason: "start"}, incoming.ctx);
		selected.resolve(undefined); await resuming;
		assert.equal(confirms, 0, "an old startup flow must stop before the next UI step");
		assert.equal(h.core.state.goal?.status, "paused");
		assert.equal(h.core.state.goalModalDepth, 0);
	} finally {selected.resolve(undefined); await resuming; await h.event("session_shutdown", {}, incoming.ctx); await h.cleanup(); await incoming.cleanup();}
});

for (const response of ["answer", "cancel", "error"]) test(`a retired command shortcut ${response} cannot dispatch or release a replacement modal`, async () => {
	const h = stabilizationHarness(), incoming = stabilizationHarness();
	const answer = deferred<any>(), shown = deferred<any>();
	let calls = 0;
	try {
		h.ctx.hasUI = true;
		h.ctx.mode = "tui";
		mutateSettingsLayer({scope: "project", cwd: h.cwd, mutation: {op: "set", path: ["keybindings", "commands", "goal-direct"], value: "f8"}});
		h.ctx.ui.input = async () => {shown.resolve(null); return answer.promise;};
		h.core.invokeGoalCommand = async () => {calls++;};
		await h.start();
		h.input("\x1b[19~"); await shown.promise;
		assert.equal(h.core.state.goalModalDepth, 1);
		await h.event("session_start", {}, incoming.ctx);
		h.core.state.goalModalDepth = 1;
		const notices = h.notices.length;
		if (response === "error") answer.reject(new Error("old dialog failed"));
			else answer.resolve(response === "cancel" ? undefined : "Old topic");
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.equal(calls, 0, "an old answer cannot invoke a command against replacement state");
		assert.equal(h.core.state.goalModalDepth, 1, "an old finally cannot release replacement ownership");
		assert.equal(h.notices.length, notices, "an old rejection cannot notify through the invalidated host");
	} finally {answer.resolve(undefined); await new Promise<void>(resolve => setImmediate(resolve)); await h.event("session_shutdown", {}, incoming.ctx); await h.cleanup(); await incoming.cleanup();}
});

test("a command shortcut releases its own modal when the command changes focus", async () => {
	const h = stabilizationHarness();
	const dispatched = deferred<any>();
	try {
		h.ctx.hasUI = true;
		h.ctx.mode = "tui";
		mutateSettingsLayer({scope: "project", cwd: h.cwd, mutation: {op: "set", path: ["keybindings", "commands", "goal-direct"], value: "f8"}});
		h.ctx.ui.input = async () => "New topic";
		h.core.invokeGoalCommand = async () => {h.core.focus.setFocus(null, h.ctx, "selected"); dispatched.resolve(null);};
		await h.start(); h.input("\x1b[19~"); await dispatched.promise;
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.equal(h.core.state.goalModalDepth, 0, "legitimate command focus changes still release their modal");
	} finally {await h.cleanup();}
});

test("audit approval cannot overwrite tasks changed by another writer", async () => {
	const pending = deferred<any>(), started = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;});
	try {
		await h.start(); const result = h.call("update_goal", {status: "complete"}); await started.promise;
		writeActiveGoalFile(h.ctx, {...h.core.state.goal!, revision: (h.core.state.goal?.revision ?? 0) + 1, taskList: {tasks: [{id: "new", title: "Unreviewed requirement", status: "pending"}], blockCompletion: true, proposedAt: new Date().toISOString()}});
		pending.resolve({...approved, tokens: 123});
		assert.match((await result).content[0].text, /changed during the audit/);
		assert.equal(h.core.state.goal?.status, "active");
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 123);
		assert.match(h.disk(), /Unreviewed requirement/);
	} finally {pending.resolve(approved); await h.cleanup();}
});

test("audit approval survives its own token budget transition", async () => {
	const h = stabilizationHarness(async () => ({...approved, tokens: 123}));
	try {
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 123}, h.ctx);
		const result = await h.call("update_goal", {status: "complete"});
		assert.match(result.content[0].text, /Goal complete/);
		assert.equal(h.core.state.goal?.status, "complete");
		assert.equal(h.core.state.goal?.usage.tokensUsed, 123);
	} finally {await h.cleanup();}
});

test("completion accepts its final accounting budget transition", async () => {
	const h = stabilizationHarness(async () => approved);
	try {
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 123}, h.ctx);
		h.core.progress.charge = ctx => h.core.progress.chargeTokens(ctx, 123).budgetTransition;
		const result = await h.call("update_goal", {status: "complete"});
		assert.match(result.content[0].text, /Goal complete/);
		assert.equal(h.core.state.goal?.usage.tokensUsed, 123);
	} finally {await h.cleanup();}
});
test("an external budget-limited transition during an audit is not approved", async () => {
	const pending = deferred<any>(), started = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;});
	try {
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 123}, h.ctx);
		const result = h.call("update_goal", {status: "complete"}); await started.promise;
		const goal = h.core.state.goal!;
		writeActiveGoalFile(h.ctx, {...goal, status: "budget_limited", revision: (goal.revision ?? 0) + 1, usage: {...goal.usage, tokensUsed: 123}});
		pending.resolve({...approved, tokens: 0});
		assert.match((await result).content[0].text, /changed during the audit/);
		assert.equal(h.core.state.goal?.status, "budget_limited");
	} finally {pending.resolve(approved); await h.cleanup();}
});

test("budget transition preserves a concurrent usage-only write", async () => {
	const h = stabilizationHarness(async () => ({...approved, tokens: 123}));
	try {
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 123}, h.ctx);
		const apply = h.core.goalService.apply.bind(h.core.goalService);
		let edited = false;
		h.core.goalService.apply = (ctx, spec) => {
			const goal = h.core.state.goal;
			if (!edited && goal?.status === "active" && goal.usage.tokensUsed === 123) {
				edited = true;
				writeActiveGoalFile(h.ctx, {...goal, revision: (goal.revision ?? 0) + 1, usage: {...goal.usage, tokensUsed: 140}});
			}
			return apply(ctx, spec);
		};
		const result = await h.call("update_goal", {status: "complete"});
		assert.match(result.content[0].text, /Goal complete/);
		assert.equal(h.core.state.goal?.usage.tokensUsed, 140);
		assert.equal(h.ledger().filter(e => e.type === "goal_budget_limited").length, 1);
	} finally {await h.cleanup();}
});
test("budget enforcement retries after a second lock failure", async () => {
	const h = stabilizationHarness(async () => ({...approved, tokens: 123}));
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 123}, h.ctx);
		const apply = h.core.goalService.apply.bind(h.core.goalService);
		h.core.goalService.apply = (ctx, spec) => {
			if (!lock && h.core.state.goal?.usage.tokensUsed === 123) lock = acquireGoalLock(h.ctx, h.goal.id);
			return apply(ctx, spec);
		};
		const result = await h.call("update_goal", {status: "complete"});
		assert.match(result.content[0].text, /usage could not be persisted/i);
		lock?.release(); lock = undefined;
		h.core.goalService.apply = apply;
		await h.call("get_goal", {});
		assert.equal(h.core.state.goal?.status, "budget_limited");
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 123);
		assert.equal(h.ledger().filter(e => e.type === "goal_budget_limited").length, 1);
	} finally {lock?.release(); await h.cleanup();}
});

test("audit charge preserves same-revision control edits", async () => {
	const h = stabilizationHarness(async () => ({...approved, tokens: 123}));
	try {
		await h.start();
		const charge = h.core.progress.chargeTokens.bind(h.core.progress);
		h.core.progress.chargeTokens = (...args) => {
			const goal = h.core.state.goal!;
			writeActiveGoalFile(h.ctx, {...goal, verificationContract: "Changed by another writer"});
			return charge(...args);
		};
		const result = await h.call("update_goal", {status: "complete"});
		assert.match(result.content[0].text, /changed during the audit/);
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.verificationContract, "Changed by another writer");
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 123);
	} finally {await h.cleanup();}
});
test("budget transition does not overwrite a same-revision objective edit", async () => {
	const h = stabilizationHarness(async () => ({...approved, tokens: 123}));
	try {
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 123}, h.ctx);
		const apply = h.core.goalService.apply.bind(h.core.goalService);
		let edited = false;
		h.core.goalService.apply = (ctx, spec) => {
			const goal = h.core.state.goal;
			if (!edited && goal?.status === "active" && goal.usage.tokensUsed === 123) {
				edited = true;
				writeActiveGoalFile(h.ctx, {...goal, objective: "Changed before budget transition"});
			}
			return apply(ctx, spec);
		};
		const result = await h.call("update_goal", {status: "complete"});
		assert.match(result.content[0].text, /changed during the audit/);
		assert.match(h.disk(), /Changed before budget transition/);
	} finally {await h.cleanup();}
});
for (const bump of [0, 1]) test(`deferred archive keeps concurrent usage and final parent tokens (revision bump ${bump})`, async () => {
	const h = stabilizationHarness(async () => approved);
	try {
		await h.start();
		await h.event("turn_start");
		await h.call("update_goal", {status: "complete"});
		const completed = h.core.state.goal!;
		assert.equal(completed.status, "complete");
		const initial = completed.usage.tokensUsed;
		writeActiveGoalFile(h.ctx, {...completed, revision: (completed.revision ?? 0) + bump,
			usage: {...completed.usage, tokensUsed: initial + 100}});
		await h.event("turn_end", {message: {role: "assistant", stopReason: "stop", usage: {input: 10, output: 7}}});
		const events = h.ledger().filter(e => e.type === "goal_archived" && e.goalId === completed.id);
		assert.equal(events.length, 1);
		const event = events[0];
		assert.ok(event?.type === "goal_archived" && event.archivePath);
		assert.equal(parseGoalFile(path.join(h.cwd, event.archivePath))?.usage.tokensUsed, initial + 117);
	} finally {await h.cleanup();}
});

for (const replaced of [false, true]) test(`successful parent turn charges its externally archived goal without a ledger pointer (same-ID replacement: ${replaced})`, async () => {
	const h = stabilizationHarness();
	try {
		await h.start();
		await h.event("turn_start");
		const storage = goalStorageContext(h.ctx);
		const lock = acquireGoalLock(storage, h.goal.id);
		let archivePath: string;
		try {
			// Another writer completes and archives the record; its best-effort ledger append never lands.
			const fresh = parseGoalFile(path.join(h.cwd, h.goal.activePath!))!;
			const completed = writeActiveGoalFile(storage, {...fresh, status: "complete"});
			archivePath = archiveGoalFile(storage, completed).archivedPath!;
			if (replaced) writeActiveGoalFile(storage, {...fresh, createdAt: "2030-01-01T00:00:00.000Z",
				objective: "Replacement goal", usage: {tokensUsed: 83, activeSeconds: 7}});
		} finally {lock.release();}
		if (replaced) {
			h.core.reconcileFocusedGoalFromDisk(h.ctx);
			assert.equal(h.core.state.goal?.createdAt, "2030-01-01T00:00:00.000Z");
		}
		await h.event("turn_end", {message: {role: "assistant", stopReason: "stop", usage: {input: 10, output: 7}}});
		await h.event("session_shutdown", {reason: "quit"});
		const archived = parseGoalFile(path.join(h.cwd, archivePath));
		assert.equal(archived?.createdAt, h.goal.createdAt);
		assert.equal(archived?.usage.tokensUsed, h.goal.usage.tokensUsed + 17);
		if (replaced) {
			const successor = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
			assert.equal(successor?.createdAt, "2030-01-01T00:00:00.000Z");
			assert.deepEqual(successor?.usage, {tokensUsed: 83, activeSeconds: 7});
		} else assert.equal(fs.existsSync(path.join(h.cwd, h.goal.activePath!)), false);
	} finally {await h.cleanup();}
});

for (const qualified of [false, true]) test(`shutdown finds archived usage owner beside oversized foreign archive (qualified: ${qualified})`, async () => {
	const h = stabilizationHarness(), storage = goalStorageContext(h.ctx);
	let foreign: string | undefined, closing: Promise<unknown> | undefined, timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const {archivedPathForGoal, MAX_CHECKED_GOAL_FILE_BYTES} = await import("../extensions/storage/goal-files.ts");
		const finish = h.core.goalService.beginAuditDebit(storage, h.goal);
		const completed = writeActiveGoalFile(storage, {...h.goal, status: "complete"});
		const normal = archivedPathForGoal(storage, completed);
		const rel = qualified ? normal.replace(/\.md$/, "_abcd0123abcd0123.md") : normal;
		const archived = archiveGoalFile(storage, {...completed, archivedPath: rel});
		assert.equal(archived.archivedPath, rel);
		const filename = path.join(h.cwd, rel);
		foreign = path.join(path.dirname(filename), "goal_2030010100000000_foreign-goal.md");
		writeFileSync(foreign, "");
		fs.truncateSync(foreign, MAX_CHECKED_GOAL_FILE_BYTES + 1);
		finish(17);
		closing = Promise.resolve(h.event("session_shutdown", {reason: "quit"}));
		await Promise.race([closing, new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error("unrelated archive prevented shutdown from billing owner")), 2000);
		})]);
		assert.equal(parseGoalFile(filename)?.usage.tokensUsed, h.goal.usage.tokensUsed + 17);
		assert.equal(fs.statSync(foreign).size, MAX_CHECKED_GOAL_FILE_BYTES + 1);
	} finally {
		clearTimeout(timer);
		if (foreign) rmSync(foreign, {force: true});
		await closing;
		await h.cleanup();
	}
});
for (const reason of ["quit", "reload"] as const) test(`${reason} finishes pending archive recovery and bills late usage without a second repair`, async () => {
	const h = stabilizationHarness();
	const {goalLedgerPath} = await import("../extensions/goal-ledger.ts");
	const {runRecoveryReport, runRecoveryRepair} = await import("../extensions/goal-recovery.ts");
	const storage = goalStorageContext(h.ctx);
	const appendLock = path.join(path.dirname(goalLedgerPath(storage)), ".goal-events.lock.sqlite");
	let blocked = false;
	let closing: Promise<void> | undefined;
	let deadline: ReturnType<typeof setTimeout> | undefined;
	const repair = () => runRecoveryRepair(storage, runRecoveryReport(storage), async () => true);
	try {
		const finish = h.core.goalService.beginAuditDebit(storage, h.goal);
		writeActiveGoalFile(storage, {...h.goal, status: "complete"});
		mkdirSync(appendLock); blocked = true;
		const first = await repair();
		assert.deepEqual(first.failures.map(f => [f.operation, f.stage]), [["append_recovery_ledger", "append"]]);
		const [marker] = runRecoveryReport(storage).pendingRecoveryLedger;
		assert.ok(marker);
		const archive = path.join(h.cwd, marker.archivePath);
		const before = readFileSync(archive);
		finish(17);
		let returned = false;
		closing = Promise.resolve(h.event("session_shutdown", {reason})).then(() => { returned = true; });
		await new Promise(resolve => setTimeout(resolve, 60));
		assert.equal(returned, false, "shutdown must retain the debit while ledger backfill cannot run");
		assert.deepEqual(readFileSync(archive), before, "pending recovery digest must remain valid while ledger is unavailable");
		fs.rmdirSync(appendLock); blocked = false;
		await Promise.race([closing, new Promise<never>((_, reject) => {
			deadline = setTimeout(() => reject(new Error(reason + " did not finish archive recovery after ledger became writable")), 2000);
		})]);
		h.core.goalService.endSession(storage);
		assert.equal(parseGoalFile(archive)?.usage.tokensUsed, h.goal.usage.tokensUsed + 17);
		assert.deepEqual(runRecoveryReport(storage).pendingRecoveryLedger, []);
		assert.deepEqual(h.ledger().map(e => e.type), ["goal_completed", "goal_archived"]);
	} finally {
		clearTimeout(deadline);
		if (blocked) fs.rmdirSync(appendLock);
		// Rescue only after assertions, so a regression cannot strand the test worker.
		if (runRecoveryReport(storage).pendingRecoveryLedger.length) await repair();
		await closing;
		await h.cleanup();
	}
});
for (const reason of ["quit", "reload"] as const) for (const tokens of [0, 23]) test(`${reason} retains archived Oracle history with ${tokens} pending tokens`, async () => {
	const h = stabilizationHarness(), storage = goalStorageContext(h.ctx);
	const {goalLedgerPath} = await import("../extensions/goal-ledger.ts");
	const appendLock = path.join(path.dirname(goalLedgerPath(storage)), ".goal-events.lock.sqlite");
	let blocked = false;
	try {
		mkdirSync(appendLock); blocked = true;
		const goal = h.goal, service = h.core.goalService;
		const fields = {goalId: goal.id, fingerprint: "archived-original", at: goal.createdAt};
		const events = [
			{...fields, type: "oracle_followup_attempted", adviceId: "original-advice", firstToolName: "read"},
			{...fields, type: "oracle_failed", attempt: 1, errorCode: "provider", message: "fixture failure"},
		] as const;
		for (const event of events) {
			assert.equal(service.appendEvents(storage, [event], {immediate: true}), false);
			service.deferOutcomeWithUsage(storage, goal, event);
		}
		if (tokens) service.retainExternalUsage(storage, goal, tokens, 0);
		const original = archiveGoalFile(storage, writeActiveGoalFile(storage, {...goal, status: "complete"}));
		const successorAt = "2030-01-01T00:00:00.000Z";
		const successor = writeActiveGoalFile(storage, {...goal, createdAt: successorAt, updatedAt: successorAt, usage: {tokensUsed: 83, activeSeconds: 7}});
		const active = path.join(h.cwd, successor.activePath!), before = readFileSync(active);
		fs.rmdirSync(appendLock); blocked = false;
		await h.event("session_shutdown", {reason});
		assert.deepEqual(readFileSync(active), before);
		assert.equal(parseGoalFile(path.join(h.cwd, original.archivedPath!))?.usage.tokensUsed, goal.usage.tokensUsed + tokens);
		assert.deepEqual(h.ledger().filter(e => "fingerprint" in e && e.fingerprint === fields.fingerprint), [...events]);
	} finally {
		if (blocked) fs.rmdirSync(appendLock);
		await h.cleanup();
	}
});
for (const reason of ["quit", "reload"] as const) test(`${reason} bills predecessor archive despite successor recovery marker`, async () => {
	const h = stabilizationHarness(), storage = goalStorageContext(h.ctx);
	const {goalLedgerPath} = await import("../extensions/goal-ledger.ts");
	const {runRecoveryReport, runRecoveryRepair} = await import("../extensions/goal-recovery.ts");
	const appendLock = path.join(path.dirname(goalLedgerPath(storage)), ".goal-events.lock.sqlite");
	const repair = () => runRecoveryRepair(storage, runRecoveryReport(storage), async () => true);
	let blocked = false, closing: Promise<unknown> | undefined, timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const finish = h.core.goalService.beginAuditDebit(storage, h.goal);
		const original = archiveGoalFile(storage, writeActiveGoalFile(storage, {...h.goal, status: "complete"}));
		const successorAt = "2030-01-01T00:00:00.000Z";
		writeActiveGoalFile(storage, {...h.goal, createdAt: successorAt, updatedAt: successorAt, status: "complete", usage: {tokensUsed: 83, activeSeconds: 7}});
		mkdirSync(appendLock); blocked = true;
		const first = await repair();
		assert.deepEqual(first.failures.map(f => [f.operation, f.stage]), [["append_recovery_ledger", "append"]]);
		const [marker] = runRecoveryReport(storage).pendingRecoveryLedger;
		assert.ok(marker);
		assert.notEqual(marker.archivePath, original.archivedPath);
		const successor = path.join(h.cwd, marker.archivePath), before = readFileSync(successor);
		assert.equal(parseGoalFile(successor)?.createdAt, successorAt);
		finish(17);
		closing = Promise.resolve(h.event("session_shutdown", {reason}));
		fs.rmdirSync(appendLock); blocked = false;
		await Promise.race([closing, new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(reason + " stranded predecessor debit behind successor marker")), 2000);
		})]);
		h.core.goalService.endSession(storage);
		const billed = parseGoalFile(path.join(h.cwd, original.archivedPath!));
		assert.equal(billed?.createdAt, h.goal.createdAt);
		assert.equal(billed?.usage.tokensUsed, h.goal.usage.tokensUsed + 17);
		assert.deepEqual(readFileSync(successor), before);
	} finally {
		clearTimeout(timer);
		if (blocked) fs.rmdirSync(appendLock);
		// Rescue only after the no-second-repair assertion, so failures cannot hang the worker.
		if (runRecoveryReport(storage).pendingRecoveryLedger.length) await repair();
		await closing;
		await h.cleanup();
	}
});
test("in-flight auditor charges the archive when reconciliation discovers external completion", async () => {
	const started = deferred<void>(), settled = deferred<typeof approved & {tokens: number}>();
	const h = stabilizationHarness(async () => {started.resolve(); return settled.promise;});
	let completion: Promise<any> | undefined;
	try {
		await h.start();
		completion = h.call("update_goal", {status: "complete"});
		await started.promise;
		const storage = goalStorageContext(h.ctx);
		const lock = acquireGoalLock(storage, h.goal.id);
		let archivePath: string;
		try {
			const fresh = parseGoalFile(path.join(h.cwd, h.goal.activePath!))!;
			const completed = writeActiveGoalFile(storage, {...fresh, status: "complete"});
			archivePath = archiveGoalFile(storage, completed).archivedPath!;
		} finally {lock.release();}
		settled.resolve({...approved, tokens: 31});
		const result = await completion;
		assert.match(result.content[0].text, /Goal completion cancelled/);
		await h.event("session_shutdown", {reason: "quit"});
		const archive = parseGoalFile(path.join(h.cwd, archivePath));
		assert.equal(archive?.createdAt, h.goal.createdAt);
		assert.equal(archive?.usage.tokensUsed, h.goal.usage.tokensUsed + 31);
		assert.equal(fs.existsSync(path.join(h.cwd, h.goal.activePath!)), false);
	} finally {settled.resolve({...approved, tokens: 31}); await completion; await h.cleanup();}
});

for (const reason of ["quit", "reload"] as const) test(`${reason} waits for contended final usage before returning`, {timeout: 5000}, async () => {
	const h = stabilizationHarness(async () => approved);
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	let shutdown: Promise<unknown> | undefined;
	try {
		await h.start();
		await h.event("turn_start");
		await h.call("update_goal", {status: "complete"});
		const completed = h.core.state.goal!;
		const active = path.join(h.cwd, completed.activePath!);
		lock = acquireGoalLock(h.ctx, completed.id);
		await h.event("turn_end", {message: {role: "assistant", stopReason: "stop", usage: {input: 10, output: 7}}});
		let returned = false;
		shutdown = h.event("session_shutdown", {reason}).then(() => {returned = true;});
		await new Promise(resolve => setTimeout(resolve, 50));
		assert.equal(returned, false, `${reason} returned before final usage was persisted`);
		assert.equal(parseGoalFile(active)?.usage.tokensUsed, completed.usage.tokensUsed);
		lock.release(); lock = undefined;
		await shutdown;
		assert.equal(parseGoalFile(active)?.usage.tokensUsed, completed.usage.tokensUsed + 17);
	} finally {lock?.release(); await shutdown; await h.cleanup();}
});

test("contended archive retains final parent usage across teardown", async () => {
	const h = stabilizationHarness(async () => approved);
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		await h.event("turn_start");
		await h.call("update_goal", {status: "complete"});
		const completed = h.core.state.goal!;
		assert.equal(completed.status, "complete");
		const active = path.join(h.cwd, completed.activePath!);
		lock = acquireGoalLock(h.ctx, completed.id);
		await h.event("turn_end", {message: {role: "assistant", stopReason: "stop", usage: {input: 10, output: 7}}});
		await h.event("session_shutdown");
		assert.equal(parseGoalFile(active)?.usage.tokensUsed, completed.usage.tokensUsed);
		lock.release(); lock = undefined;
		await h.event("session_start", {}, h.ctx);
		await h.event("session_shutdown");
		assert.equal(parseGoalFile(active)?.usage.tokensUsed, completed.usage.tokensUsed + 17);
	} finally {lock?.release(); await h.cleanup();}
});
test("audit approval permits concurrent usage without changing requirements", async () => {
	const pending = deferred<any>(), started = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;});
	try {
		await h.start(); const result = h.call("update_goal", {status: "complete"}); await started.promise;
		const goal = h.core.state.goal!;
		writeActiveGoalFile(h.ctx, {...goal, revision: (goal.revision ?? 0) + 1, usage: {...goal.usage, tokensUsed: 17}});
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 17);
		pending.resolve({...approved, tokens: 123});
		assert.match((await result).content[0].text, /Goal complete/);
		assert.equal(h.core.state.goal?.usage.tokensUsed, 140);
	} finally {pending.resolve(approved); await h.cleanup();}
});

test("audit approval rejects an objective edit without a revision bump", async () => {
	const pending = deferred<any>(), started = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;});
	try {
		await h.start(); const result = h.call("update_goal", {status: "complete"}); await started.promise;
		writeActiveGoalFile(h.ctx, {...h.core.state.goal!, objective: "Changed by hand"});
		pending.resolve({...approved, tokens: 123});
		assert.match((await result).content[0].text, /changed during the audit/);
		assert.equal(h.core.state.goal?.status, "active");
	} finally {pending.resolve(approved); await h.cleanup();}
});

test("completion checks requirements under the lock after progress reconciliation", async () => {
	const h = stabilizationHarness(async () => ({...approved, tokens: 123}));
	try {
		await h.start();
		const charge = h.core.progress.charge.bind(h.core.progress);
		h.core.progress.charge = (ctx, opts) => {
			const budgetTransition = charge(ctx, opts);
			const goal = h.core.state.goal!;
			writeActiveGoalFile(h.ctx, {...goal, revision: (goal.revision ?? 0) + 1, objective: "Changed after reconciliation"});
			return budgetTransition;
		};
		const result = await h.call("update_goal", {status: "complete"});
		assert.match(result.content[0].text, /changed during the audit/);
		assert.equal(h.core.state.goal?.status, "active");
		assert.match(h.disk(), /Changed after reconciliation/);
	} finally {await h.cleanup();}
});

test("completion preserves usage written after progress reconciliation", async () => {
	const h = stabilizationHarness(async () => ({...approved, tokens: 123}));
	try {
		await h.start();
		const charge = h.core.progress.charge.bind(h.core.progress);
		h.core.progress.charge = (ctx, opts) => {
			const budgetTransition = charge(ctx, opts);
			const goal = h.core.state.goal!;
			writeActiveGoalFile(h.ctx, {...goal, revision: (goal.revision ?? 0) + 1, usage: {...goal.usage, tokensUsed: goal.usage.tokensUsed + 17}});
			return budgetTransition;
		};
		const result = await h.call("update_goal", {status: "complete"});
		assert.match(result.content[0].text, /Goal complete/);
		assert.equal(h.core.state.goal?.usage.tokensUsed, 140);
	} finally {await h.cleanup();}
});
test("external removal during an audit does not enter a stale modal", async () => {
	const pending = deferred<any>(), started = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;});
	try {
		await h.start();
		let dialogs = 0;
		h.ctx.ui.select = async () => {dialogs++; return undefined;};
		const result = h.call("update_goal", {status: "complete"});
		await started.promise;
		rmSync(path.join(h.cwd, h.goal.activePath!));
		pending.resolve({...approved, tokens: 123});
		await result;
		assert.equal(dialogs, 0);
		assert.equal(h.core.state.goalModalDepth, 0);
		assert.equal(h.ledger().filter(e => e.type === "audit_result" || e.type === "audit_skipped").length, 1);
	} finally {pending.resolve(approved); await h.cleanup();}
});

test("a locked goal retains an audit charge and cannot complete until persisted", async () => {
	const pending = deferred<any>(), started = deferred<any>();
	let audits = 0;
	const h = stabilizationHarness(async () => {audits++; started.resolve(null); return pending.promise;});
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 123}, h.ctx);
		const result = h.call("update_goal", {status: "complete"}); await started.promise;
		lock = acquireGoalLock(h.ctx, h.goal.id);
		pending.resolve({...approved, tokens: 123});
		assert.match((await result).content[0].text, /audit.*charge.*persist/i);
		assert.equal(h.core.state.goal?.status, "active");
		assert.equal(h.core.state.goal?.usage.tokensUsed, 0);
		await h.call("get_goal", {});
		assert.equal(h.core.state.goal?.usage.tokensUsed, 0);
		const retry = await h.call("update_goal", {status: "complete"});
		assert.match(retry.content[0].text, /reconcil|pending/i);
		assert.equal(audits, 1);
		h.core.goalService.beginTurn(h.ctx, h.goal.id);
		assert.equal(h.core.goalService.isTurnBuffered(), false);
		lock.release(); lock = undefined;
		assert.doesNotThrow(() => h.core.goalService.endSession(goalStorageContext(h.ctx)));
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 123);
		await h.call("get_goal", {});
		assert.equal(h.core.state.goal?.usage.tokensUsed, 123);
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 123);
		assert.equal(h.core.state.goal?.status, "budget_limited");
		assert.equal(h.ledger().filter(e => e.type === "goal_budget_limited").length, 1);
	} finally {lock?.release(); pending.resolve(approved); await h.cleanup();}
});

test("archive refuses a pending audit charge until recovery", async () => {
	const pending = deferred<any>(), started = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;});
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		const result = h.call("update_goal", {status: "complete"}); await started.promise;
		lock = acquireGoalLock(h.ctx, h.goal.id);
		pending.resolve({...approved, tokens: 123}); await result;
		lock.release(); lock = undefined;
		assert.equal(h.core.lifecycle.archive(h.ctx, "user"), null);
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 0);
		await h.call("get_goal", {});
		assert.equal(h.core.lifecycle.archive(h.ctx, "user")?.usage.tokensUsed, 123);
	} finally {lock?.release(); pending.resolve(approved); await h.cleanup();}
});
for (const releaseBeforeTurnEnd of [false, true]) test(`pending audit and parent-turn tokens persist once (release before turn end: ${releaseBeforeTurnEnd})`, async () => {
	const pending = deferred<any>(), started = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;});
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 150}, h.ctx);
		h.core.progress.begin();
		const result = h.call("update_goal", {status: "complete"}); await started.promise;
		lock = acquireGoalLock(h.ctx, h.goal.id);
		pending.resolve({...approved, tokens: 123}); await result;
		if (releaseBeforeTurnEnd) {lock.release(); lock = undefined;}
		await h.event("turn_end", {message: {role: "assistant", stopReason: "stop", usage: {input: 20, output: 7}}});
		lock?.release(); lock = undefined;
		await h.call("get_goal", {});
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(disk?.usage.tokensUsed, 150);
		assert.equal(disk?.status, "budget_limited");
		assert.equal(h.ledger().filter(e => e.type === "goal_budget_limited").length, 1);
	} finally {lock?.release(); pending.resolve(approved); await h.cleanup();}
});

test("recovering an audit budget before turn end retains the parent turn debit", async () => {
	const pending = deferred<any>(), started = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;});
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 123}, h.ctx);
		h.core.progress.begin();
		const result = h.call("update_goal", {status: "complete"}); await started.promise;
		lock = acquireGoalLock(h.ctx, h.goal.id);
		pending.resolve({...approved, tokens: 123}); await result;
		lock.release(); lock = undefined;
		await h.call("get_goal", {});
		assert.equal(h.core.state.goal?.status, "budget_limited");
		await h.event("turn_end", {message: {role: "assistant", stopReason: "stop", usage: {input: 20, output: 7}}});
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 150);
	} finally {lock?.release(); pending.resolve(approved); await h.cleanup();}
});

for (const budget of [27, 100]) test(`aborted turn is billed exactly once across turn and agent end (budget ${budget})`, async () => {
	const h = stabilizationHarness();
	try {
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: budget}, h.ctx);
		h.core.progress.begin();
		h.core.runningGoalId = h.goal.id;
		const message = {role: "assistant", stopReason: "aborted", usage: {input: 20, output: 7}};
		await h.event("turn_end", {message});
		await h.event("agent_end", {messages: [message]});
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 27);
		assert.equal(h.core.state.goal?.status, budget === 27 ? "budget_limited" : "active");
	} finally {await h.cleanup();}
});
for (const command of ["goal-focus", "goal-unfocus"] as const) for (const turnEnd of [false, true]) test(`${command} retains turn owner (turn_end delivered: ${turnEnd})`, async () => {
	const h = stabilizationHarness();
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		const other = writeActiveGoalFile(h.ctx, createGoal({objective: "Other command target", autoContinue: false, sisyphus: false}));
		await h.start();
		await h.event("before_agent_start", {prompt: "Continue current goal."});
		await h.event("agent_start");
		await h.event("turn_start");
		assert.equal(h.core.runningGoalId, h.goal.id);
		h.ctx.isIdle = () => false;
		h.ctx.hasUI = true;
		h.ctx.ui.select = async (_title: string, choices: string[]) => choices.find(label => label.includes("Other command target"));
		await h.core.invokeGoalCommand!(command, "", h.ctx);
		assert.equal(h.core.state.focusedGoalId, command === "goal-focus" ? other.id : null);
		lock = acquireGoalLock(h.ctx, h.goal.id);
		const message = {role: "assistant", stopReason: "aborted", usage: {input: 20, output: 7}};
		if (turnEnd) await h.event("turn_end", {message});
		await h.event("agent_end", {messages: [message]});
		lock.release(); lock = undefined;
		await h.event("session_shutdown");
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 27);
		assert.equal(parseGoalFile(path.join(h.cwd, other.activePath!))?.usage.tokensUsed, 0);
	} finally { lock?.release(); await h.cleanup(); }
});

for (const reason of ["threshold", "overflow"] as const) test(`automatic ${reason} compaction bills one summary receipt to the departing run`, async () => {
	const h = stabilizationHarness();
	try {
		const other = writeActiveGoalFile(h.ctx, createGoal({objective: "Other command target", autoContinue: false, sisyphus: false}));
		await h.start();
		await h.event("before_agent_start", {prompt: "Continue current goal."});
		await h.event("agent_start");
		await h.event("turn_start");
		const first = {role: "assistant", stopReason: "stop", usage: {input: 20, output: 7}};
		await h.event("turn_end", {message: first});
		await h.event("agent_end", {messages: [first]});
		const meta = {reason, willRetry: reason === "overflow"};
		await h.event("session_before_compact", meta);
		h.core.focus.setFocus(other.id, h.ctx, "selected");
		const entry = {type: "compaction", id: "abc01234", tokensBefore: 7000, usage: {input: 11, output: 6, totalTokens: 17}};
		for (let i = 0; i < 2; i++) await h.event("session_compact", {...meta, compactionEntry: {...entry}});
		await h.event("agent_settled", {aborted: false});
		await h.event("session_shutdown", {reason: "quit"});
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 44, "27 parent + 17 summary, once");
		assert.equal(parseGoalFile(path.join(h.cwd, other.activePath!))?.usage.tokensUsed, 0);
	} finally {await h.cleanup();}
});
for (const nativeRetry of [false, true]) test(`goal-focus keeps the run owner through a second provider turn (native retry: ${nativeRetry})`, async () => {
	const h = stabilizationHarness();
	try {
		const other = writeActiveGoalFile(h.ctx, createGoal({objective: "Other command target", autoContinue: false, sisyphus: false}));
		await h.start();
		await h.event("before_agent_start", {prompt: "Continue current goal."});
		await h.event("agent_start");
		await h.event("turn_start");
		assert.equal(h.core.runningGoalId, h.goal.id);
		h.ctx.isIdle = () => false;
		h.ctx.hasUI = true;
		h.ctx.ui.select = async (_title: string, choices: string[]) => choices.find(label => label.includes("Other command target"));
		await h.core.invokeGoalCommand!("goal-focus", "", h.ctx);
		assert.equal(h.core.state.focusedGoalId, other.id);
		const first = {role: "assistant", stopReason: nativeRetry ? "error" : "toolUse", ...(nativeRetry ? {errorMessage: "network error"} : {}), usage: {input: 20, output: 7}};
		const second = {role: "assistant", stopReason: "stop", usage: {input: 10, output: 3}};
		await h.event("turn_end", {message: first});
		if (nativeRetry) {
			await h.event("agent_end", {messages: [first]});
			// Pi continues the logical run without before_agent_start or agent_settled.
			await h.event("agent_start");
		}
		await h.event("turn_start");
		await h.event("turn_end", {message: second});
		await h.event("agent_end", {messages: nativeRetry ? [second] : [first, second]});
		await h.event("session_shutdown");
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 40);
		assert.equal(parseGoalFile(path.join(h.cwd, other.activePath!))?.usage.tokensUsed, 0);
	} finally {await h.cleanup();}
});
for (const turnEnd of [true, false]) test(`aborted usage belongs to original focus (turn_end delivered: ${turnEnd})`, async () => {
	const h = stabilizationHarness();
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		const b = writeActiveGoalFile(h.ctx, createGoal({objective: "Second goal", autoContinue: false, sisyphus: false}));
		await h.start();
		await h.event("turn_start");
		h.core.runningGoalId = h.goal.id;
		h.core.focus.setFocus(b.id, h.ctx, "selected");
		lock = acquireGoalLock(h.ctx, h.goal.id);
		const message = {role: "assistant", stopReason: "aborted", usage: {input: 20, output: 7}};
		if (turnEnd) {
			await h.event("turn_end", {message});
			h.core.focus.setFocus(h.goal.id, h.ctx, "selected");
		}
		await h.event("agent_end", {messages: [message]});
		lock.release(); lock = undefined;
		await h.event("session_shutdown");
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 27);
		assert.equal(parseGoalFile(path.join(h.cwd, b.activePath!))?.usage.tokensUsed, 0);
	} finally { lock?.release(); await h.cleanup(); }
});

test("queued turn debit settles the original dirty draft before budget recovery", async () => {
	const h = stabilizationHarness();
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		const b = writeActiveGoalFile(h.ctx, createGoal({objective: "Other focus", autoContinue: false, sisyphus: false}));
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 27}, h.ctx);
		await h.event("turn_start");
		h.core.runningGoalId = h.goal.id;
		h.core.progress.chargeTokens(h.ctx, 17);
		assert.equal(h.core.goalService.apply(h.ctx, {reconcile: false, mutate: g => ({...g, skipAuditor: true})}).ok, true);
		lock = acquireGoalLock(h.ctx, h.goal.id);
		h.core.focus.setFocus(b.id, h.ctx, "selected");
		const message = {role: "assistant", stopReason: "aborted", usage: {input: 20, output: 7}};
		await h.event("turn_end", {message});
		h.core.focus.setFocus(h.goal.id, h.ctx, "selected");
		lock.release(); lock = undefined;
		await h.call("get_goal", {});
		await h.event("agent_end", {messages: [message]});
		h.core.goalService.endTurn(h.ctx);
		const saved = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(saved?.usage.tokensUsed, 44);
		assert.equal(saved?.skipAuditor, true);
		assert.equal(saved?.status, "budget_limited");
		assert.equal(h.ledger().filter(e => e.type === "goal_budget_limited" && e.goalId === h.goal.id).length, 1);
		assert.equal(parseGoalFile(path.join(h.cwd, b.activePath!))?.usage.tokensUsed, 0);
	} finally {lock?.release(); await h.cleanup();}
});
test("aborted turn with a failed usage read is billed once after recovery", async () => {
	const h = stabilizationHarness();
	try {
		await h.start();
		h.core.progress.begin(h.ctx);
		h.core.runningGoalId = h.goal.id;
		const file = path.join(h.cwd, h.goal.activePath!);
		const original = readFileSync(file, "utf8");
		const charge = h.core.goalService.chargeExternalUsage.bind(h.core.goalService);
		let corrupted = false;
		h.core.goalService.chargeExternalUsage = (ctx, tokens, seconds, onQueued) => {
			if (!corrupted) {corrupted = true; writeFileSync(file, "invalid goal");}
			return charge(ctx, tokens, seconds, onQueued);
		};
		const message = {role: "assistant", stopReason: "aborted", usage: {input: 20, output: 7}};
		await h.event("turn_end", {message});
		await h.event("agent_end", {messages: [message]});
		writeFileSync(file, original);
		h.core.goalService.chargeExternalUsage = charge;
		await h.call("get_goal", {});
		assert.equal(parseGoalFile(file)?.usage.tokensUsed, 27);
	} finally {await h.cleanup();}
});

for (const budget of [27, 40]) for (const buffered of [false, true]) test(`aborted debit survives a throwing budget warning exactly once (buffered: ${buffered}, budget: ${budget})`, async () => {
	const h = stabilizationHarness();
	try {
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: budget}, h.ctx);
		if (buffered) await h.event("turn_start");
		else h.core.progress.begin(h.ctx);
		h.core.runningGoalId = h.goal.id;
		const notify = h.ctx.ui.notify;
		h.ctx.ui.notify = (text: string) => {
			if (text.startsWith("Token budget")) throw new Error("injected budget warning failure");
			notify(text);
		};
		const message = {role: "assistant", stopReason: "aborted", usage: {input: 20, output: 7}};
		await assert.rejects(h.event("turn_end", {message}), /injected budget warning failure/);
		h.ctx.ui.notify = notify;
		await h.event("agent_end", {messages: [message]});
		h.core.goalService.endSession(goalStorageContext(h.ctx));
		const saved = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(saved?.usage.tokensUsed, 27);
		assert.equal(saved?.status, budget === 27 ? "budget_limited" : "active");
	} finally {await h.cleanup();}
});
test("aborted turn with a failed usage write is billed once after recovery", async () => {
	const h = stabilizationHarness();
	const file = path.join(h.cwd, h.goal.activePath!);
	const rename = fs.renameSync;
	try {
		await h.start();
		const diagnostics: string[] = [];
		const ref = (h.core.goalService as any).ref;
		const notify = ref.onDiagnostic;
		ref.onDiagnostic = (event: {message: string}) => {diagnostics.push(event.message); notify(event);};
		h.core.progress.begin(h.ctx);
		h.core.runningGoalId = h.goal.id;
		fs.renameSync = (source, target) => {
			if (String(target) === file) throw new Error("injected goal write failure");
			return rename(source, target);
		};
		syncBuiltinESMExports();
		const message = {role: "assistant", stopReason: "aborted", usage: {input: 20, output: 7}};
		await h.event("turn_end", {message});
		assert.equal(h.core.goalService.hasPendingExternalUsage(h.ctx, h.goal.id), true);
		assert.ok(diagnostics.some(message => message.includes("External usage write failed")), diagnostics.join("; "));
		await h.event("agent_end", {messages: [message]});
		fs.renameSync = rename; syncBuiltinESMExports();
		await h.call("get_goal", {});
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 27);
	} finally {fs.renameSync = rename; syncBuiltinESMExports(); await h.cleanup();}
});

test("aborted turn is not rebilled when budget enforcement is deferred", async () => {
	const h = stabilizationHarness();
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 27}, h.ctx);
		h.core.progress.begin();
		h.core.runningGoalId = h.goal.id;
		const apply = h.core.goalService.apply.bind(h.core.goalService);
		h.core.goalService.apply = (ctx, spec) => {
			if (!lock && h.core.state.goal?.usage.tokensUsed === 27) lock = acquireGoalLock(h.ctx, h.goal.id);
			return apply(ctx, spec);
		};
		const message = {role: "assistant", stopReason: "aborted", usage: {input: 20, output: 7}};
		await h.event("turn_end", {message});
		await h.event("agent_end", {messages: [message]});
		lock?.release(); lock = undefined;
		h.core.goalService.apply = apply;
		await h.call("get_goal", {});
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 27);
		assert.equal(h.core.state.goal?.status, "budget_limited");
	} finally {lock?.release(); await h.cleanup();}
});

test("a missing goal with pending usage does not block another goal", async () => {
	const pending = deferred<any>(), started = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;});
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		const result = h.call("update_goal", {status: "complete"}); await started.promise;
		lock = acquireGoalLock(h.ctx, h.goal.id);
		pending.resolve({...approved, tokens: 123}); await result;
		lock.release(); lock = undefined;
		rmSync(path.join(h.cwd, h.goal.activePath!));
		assert.equal(h.core.goalService.reconcileFocused(h.ctx), false);
		assert.equal(h.core.state.focusedGoalId, null);
		const other = writeActiveGoalFile(h.ctx, createGoal({objective: "Unrelated goal", autoContinue: false, sisyphus: false}));
		h.core.focus.setGoal(other, h.ctx, false);
		assert.equal(h.core.goalService.reconcileFocused(h.ctx), true);
		assert.equal(h.core.state.goal?.id, other.id);
		assert.equal(h.core.goalService.persist(h.ctx)?.id, other.id);
	} finally {lock?.release(); pending.resolve(approved); await h.cleanup();}
});

test("a stale agent end cannot consume successor accounting across project roots", async () => {
	const h = stabilizationHarness(), incoming = stabilizationHarness();
	try {
		await h.start();
		await h.event("agent_start", {}, h.ctx);
		await h.event("session_start", {}, incoming.ctx);
		await h.event("agent_start", {}, incoming.ctx);
		h.core.progress.begin(incoming.ctx);
		h.core.runningGoalId = incoming.goal.id;
		const message = {role: "assistant", stopReason: "aborted", usage: {input: 20, output: 7}};
		await h.event("turn_end", {message}, incoming.ctx);
		await h.event("agent_end", {messages: [message]}, h.ctx);
		assert.equal(h.core.runningGoalId, incoming.goal.id);
		await h.event("agent_end", {messages: [message]}, incoming.ctx);
		assert.equal(parseGoalFile(path.join(incoming.cwd, incoming.goal.activePath!))?.usage.tokensUsed, 27);
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 0);
	} finally {await h.event("session_shutdown", {}, incoming.ctx); await h.cleanup(); await incoming.cleanup();}
});

test("compaction cannot pair another focus with a locked turn's usage baseline", async () => {
	const h = stabilizationHarness();
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		const b = createGoal({objective: "Other goal", autoContinue: false, sisyphus: false});
		b.usage.tokensUsed = 100;
		b.tokenBudget = 127;
		b.taskList = {tasks: [{id: "shared", title: "B task", status: "pending"}], blockCompletion: true, proposedAt: b.createdAt};
		writeActiveGoalFile(h.ctx, {...h.goal, taskList: {...b.taskList, tasks: [{id: "shared", title: "A task", status: "pending"}]}});
		const other = writeActiveGoalFile(h.ctx, b);
		await h.start();
		await h.event("turn_start");
		h.core.progress.charge(h.ctx, {completedTurnTokens: 17});
		lock = acquireGoalLock(h.ctx, h.goal.id);
		h.core.focus.setFocus(other.id, h.ctx, "selected");
		assert.equal(h.core.state.goal?.id, other.id);
		const taskResult = h.core.goalService.updateTask(h.ctx, {taskId: "shared", focusToken: h.core.state.focusToken(other.id), update: task => ({...task, status: "complete"})});
		assert.equal(taskResult.ok, false);
		assert.equal(h.core.state.goal?.id, other.id);
		await h.event("session_compact");
		await h.event("turn_start");
		await h.event("turn_end", {message: {role: "assistant", stopReason: "stop", usage: {input: 20, output: 7}}});
		await h.call("get_goal", {});
		assert.equal(h.core.state.goal?.usage.tokensUsed, 127);
		assert.equal(parseGoalFile(path.join(h.cwd, other.activePath!))?.status, "budget_limited");
		assert.equal(h.ledger().filter(event => event.type === "goal_budget_limited" && event.goalId === other.id).length, 1);
		lock.release(); lock = undefined;
		h.core.goalService.endSession(goalStorageContext(h.ctx));
		const original = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(original?.usage.tokensUsed, 17);
		assert.equal(original?.taskList?.tasks[0]?.status, "pending");
		assert.equal(parseGoalFile(path.join(h.cwd, other.activePath!))?.usage.tokensUsed, 127);
	} finally {lock?.release(); await h.cleanup();}
});

for (const bump of [0, 1]) for (const local of [30, 50]) test(`buffered usage enforces budget on locked total (revision bump ${bump}, local debit ${local})`, async () => {
	const h = stabilizationHarness();
	try {
		const initial = writeActiveGoalFile(h.ctx, {...h.goal, tokenBudget: 150, usage: {tokensUsed: 100, activeSeconds: 0}});
		await h.start();
		await h.event("turn_start");
		h.core.progress.charge(h.ctx, {completedTurnTokens: local});
		assert.equal(h.core.state.goal?.usage.tokensUsed, 100 + local);
		assert.equal(h.core.state.goal?.status, local === 50 ? "budget_limited" : "active");
		writeActiveGoalFile(h.ctx, {...initial, revision: (initial.revision ?? 0) + bump, usage: {tokensUsed: 130, activeSeconds: 0}});
		h.core.goalService.endTurn(h.ctx);
		const written = parseGoalFile(path.join(h.cwd, initial.activePath!));
		assert.equal(written?.usage.tokensUsed, 130 + local);
		assert.equal(written?.status, "budget_limited");
		assert.equal(h.core.state.goal?.status, "budget_limited");
		h.core.goalService.endTurn(h.ctx);
		const events = h.ledger().filter(e => e.type === "goal_budget_limited");
		assert.equal(events.length, 1);
		assert.deepEqual(events.map(e => [e.budget, e.tokensUsed]), [[150, 130 + local]]);
	} finally {await h.cleanup();}
});

for (const reason of ["quit", "reload"] as const) test(`${reason} retains immediate budget transition after ledger contention`, async () => {
	const h = stabilizationHarness();
	const {goalLedgerPath} = await import("../extensions/goal-ledger.ts");
	const appendLock = path.join(path.dirname(goalLedgerPath(goalStorageContext(h.ctx))), ".goal-events.lock.sqlite");
	let blocked = false;
	try {
		const initial = writeActiveGoalFile(h.ctx, {...h.goal, tokenBudget: 110, usage: {tokensUsed: 100, activeSeconds: 0}});
		mkdirSync(appendLock); blocked = true;
		await h.start();
		assert.equal(h.core.goalService.isTurnBuffered(), false);
		assert.equal(h.core.progress.chargeTokens(h.ctx, 17).budgetTransition, true);
		const disk = () => parseGoalFile(path.join(h.cwd, initial.activePath!));
		assert.equal(disk()?.status, "budget_limited");
		assert.equal(disk()?.usage.tokensUsed, 117);
		fs.rmdirSync(appendLock); blocked = false;
		await h.event("session_shutdown", {reason});
		assert.equal(disk()?.usage.tokensUsed, 117);
		assert.deepEqual(h.ledger().flatMap(e => e.type === "goal_budget_limited" ? [[e.budget, e.tokensUsed]] : []), [[110, 117]]);
	} finally {
		if (blocked) fs.rmdirSync(appendLock);
		await h.cleanup();
	}
});
for (const reason of ["quit", "reload"] as const) for (const debit of [0, 17]) test(`${reason} retains locked budget transition after ledger contention with external debit ${debit}`, async () => {
	const h = stabilizationHarness();
	const {goalLedgerPath} = await import("../extensions/goal-ledger.ts");
	const appendLock = path.join(path.dirname(goalLedgerPath(goalStorageContext(h.ctx))), ".goal-events.lock.sqlite");
	let blocked = false;
	try {
		const initial = writeActiveGoalFile(h.ctx, {...h.goal, tokenBudget: 150, usage: {tokensUsed: 100, activeSeconds: 0}});
		mkdirSync(appendLock); blocked = true;
		await h.start();
		await h.event("turn_start");
		h.core.progress.charge(h.ctx, {completedTurnTokens: 30});
		writeActiveGoalFile(h.ctx, {...initial, revision: (initial.revision ?? 0) + 1, usage: {tokensUsed: 130, activeSeconds: 0}});
		if (debit) h.core.goalService.chargeExternalUsage(h.ctx, debit, 0);
		else h.core.goalService.endTurn(h.ctx);
		const disk = () => parseGoalFile(path.join(h.cwd, initial.activePath!));
		assert.equal(disk()?.status, "budget_limited");
		assert.equal(disk()?.usage.tokensUsed, 160 + debit);
		fs.rmdirSync(appendLock); blocked = false;
		await h.event("session_shutdown", {reason});
		assert.equal(disk()?.usage.tokensUsed, 160 + debit, "event retry must not replay accepted debit");
		assert.deepEqual(h.ledger().flatMap(e => e.type === "goal_budget_limited" ? [[e.budget, e.tokensUsed]] : []), [[150, 160]]);
	} finally {
		if (blocked) fs.rmdirSync(appendLock);
		await h.cleanup();
	}
});
for (const bump of [0, 1]) test(`dirty completion preflight adds both writers' usage (revision bump ${bump})`, async () => {
	const seen: number[] = [];
	const h = stabilizationHarness(async ({goal}) => {seen.push(goal.usage.tokensUsed); return {...approved, approved: false};});
	try {
		const initial = writeActiveGoalFile(h.ctx, {...h.goal, usage: {tokensUsed: 100, activeSeconds: 0}});
		await h.start();
		await h.event("turn_start");
		h.core.progress.charge(h.ctx, {completedTurnTokens: 17});
		writeActiveGoalFile(h.ctx, {...initial, revision: (initial.revision ?? 0) + bump, usage: {tokensUsed: 120, activeSeconds: 0}});
		await h.call("update_goal", {status: "complete"});
		assert.deepEqual(seen, [137]);
		assert.equal(parseGoalFile(path.join(h.cwd, initial.activePath!))?.usage.tokensUsed, 137);
	} finally {await h.cleanup();}
});

test("shutdown does not persist a discarded control draft over recovered usage at the same revision", async () => {
	const h = stabilizationHarness();
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		await h.event("turn_start");
		const service = h.core.goalService;
		const base = h.core.state.goal!;
		h.core.progress.charge(h.ctx, {completedTurnTokens: 17});
		for (const budget of [301, 302]) {
			assert.equal(service.apply(h.ctx, {reconcile: false, mutate: g => ({...g, tokenBudget: budget})}).ok, true);
		}
		assert.equal(h.core.state.goal?.revision, (base.revision ?? 0) + 2);
		writeActiveGoalFile(h.ctx, {...base, usage: {tokensUsed: 100, activeSeconds: 0}, revision: (base.revision ?? 0) + 1});
		lock = acquireGoalLock(h.ctx, base.id);
		const flush = service.flushTurn.bind(service);
		service.flushTurn = ctx => {
			const result = flush(ctx);
			lock?.release(); lock = undefined;
			return result;
		};
		await h.event("session_shutdown");
		const saved = parseGoalFile(path.join(h.cwd, base.activePath!));
		assert.equal(saved?.revision, (base.revision ?? 0) + 2);
		assert.equal(saved?.usage.tokensUsed, 117);
		assert.equal(saved?.tokenBudget, base.tokenBudget);
	} finally {lock?.release(); await h.cleanup();}
});
test("turn_end charges only local usage after adopting a concurrent usage revision", async () => {
	const h = stabilizationHarness();
	try {
		await h.start();
		await h.event("turn_start");
		writeActiveGoalFile(h.ctx, {...h.goal, revision: (h.goal.revision ?? 0) + 1, usage: {tokensUsed: 100, activeSeconds: 0}});
		await h.event("turn_end", {message: {role: "assistant", stopReason: "stop", usage: {input: 10, output: 7}}});
		await h.call("get_goal", {});
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 117);
		assert.equal(h.core.goalService.hasPendingExternalUsage(h.ctx, h.goal.id), false);
	} finally {await h.cleanup();}
});
test("confirmed set_goal_tasks never bills a same-ID successor against the predecessor baseline", async () => {
	const h = stabilizationHarness();
	try {
		await h.start();
		await h.event("turn_start");
		const successor = writeActiveGoalFile(h.ctx, {...h.goal, createdAt: "2030-01-01T00:00:00.000Z", objective: "Successor", usage: {tokensUsed: 100, activeSeconds: 0}});
		const result = await h.call("set_goal_tasks", {tasks: [{id: "first", title: "First task"}]});
		assert.match(result.content[0].text, /incarnation changed/);
		h.core.goalService.endTurn(h.ctx);
		await h.call("get_goal", {});
		assert.equal(h.core.state.goal?.usage.tokensUsed, 100);
		assert.equal(h.core.goalService.hasPendingExternalUsage(h.ctx, successor.id), false);
		const saved = parseGoalFile(path.join(h.cwd, successor.activePath!));
		assert.equal(saved?.usage.tokensUsed, 100);
		assert.equal(saved?.taskList, undefined);
	} finally {await h.cleanup();}
});
test("completion rejects a same-ID replacement while the completion module loads", async () => {
	let audits = 0;
	const h = stabilizationHarness(async () => { audits++; return approved; });
	try {
		await h.start();
		const completion = h.call("update_goal", {status: "complete"});
		const successor = writeActiveGoalFile(h.ctx, {...h.goal, createdAt: "2030-01-01T00:00:00.000Z", objective: "Replacement"});
		const result = await completion;
		assert.match(result.content[0].text, /replaced before completion/);
		assert.equal(audits, 0);
		assert.equal(h.ledger().some(event => event.type === "completion_requested"), false);
		assert.equal(parseGoalFile(path.join(h.cwd, successor.activePath!))?.status, "active");
	} finally {await h.cleanup();}
});
test("outgoing startup and compaction hooks leave the replacement turn untouched", async () => {
	const h = stabilizationHarness(), incoming = stabilizationHarness();
	try {
		await h.start();
		await h.event("session_start", {}, incoming.ctx);
		await h.event("turn_start", {}, incoming.ctx);
		h.core.progress.charge(incoming.ctx, {completedTurnTokens: 17});
		const before = h.core.state.goal;
		const disk = incoming.disk();
		h.ctx.signal = AbortSignal.abort();
		h.core.runningGoalId = incoming.goal.id;
		await h.event("agent_settled", {aborted: true}, h.ctx);
		assert.equal(h.core.runningGoalId, incoming.goal.id);
		await h.event("message_end", {message: {role: "assistant", stopReason: "aborted"}}, h.ctx);
		assert.equal(h.core.state.goal?.status, "active");
		for (const hook of ["before_agent_start", "session_before_compact", "session_compact", "session_compact_failed"]) {
			await h.event(hook, {}, h.ctx);
			assert.equal(h.core.state.goal, before, hook);
			assert.equal(h.core.goalService.isTurnBuffered(), true, hook);
			assert.equal(incoming.disk(), disk, hook);
		}
		await h.event("session_compact", {}, incoming.ctx);
		assert.equal(parseGoalFile(path.join(incoming.cwd, incoming.goal.activePath!))?.usage.tokensUsed, 17);
	} finally {await h.event("session_shutdown", {}, incoming.ctx); await h.cleanup(); await incoming.cleanup();}
});
test("teardown retains turn usage after focusing an initially unfocused goal", async () => {
	const h = stabilizationHarness();
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		h.core.focus.setGoal(null, h.ctx, false);
		h.core.goalService.beginTurn(h.ctx, null);
		h.core.focus.setGoal(h.goal, h.ctx, false);
		h.core.progress.begin(h.ctx);
		h.core.progress.charge(h.ctx, {completedTurnTokens: 27});
		lock = acquireGoalLock(h.ctx, h.goal.id);
		h.core.goalService.endSession(goalStorageContext(h.ctx));
		lock.release(); lock = undefined;
		await h.call("get_goal", {});
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 27);
	} finally {lock?.release(); await h.cleanup();}
});

test("rejected pause selection does not publish focus while another goal cannot flush", async () => {
	const h = stabilizationHarness();
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		const b = writeActiveGoalFile(h.ctx, createGoal({objective: "Selected pause candidate", autoContinue: false, sisyphus: false}));
		h.core.state.goalsById.set(b.id, b);
		await h.event("turn_start");
		assert.equal(h.core.goalService.apply(h.ctx, {reconcile: false, mutate: g => ({...g, skipAuditor: true})}).ok, true);
		lock = acquireGoalLock(h.ctx, h.goal.id);
		h.core.focus.setFocus(null, h.ctx, "selected", {recordLedger: false});
		h.ctx.hasUI = true;
		h.ctx.ui.select = async (_title: string, labels: string[]) => labels.find(x => x.includes(b.objective));
		let aborts = 0, entries = 0;
		h.ctx.abort = () => { aborts++; };
		h.core.pi.appendEntry = () => { entries++; };
		const ledger = h.ledger();
		await h.commands.get("goal-pause").handler("", h.ctx);
		assert.equal(h.core.state.focusedGoalId, null, "rejected pause must not publish selected focus");
		assert.equal(entries, 0);
		assert.equal(aborts, 0);
		assert.deepEqual(h.ledger(), ledger);
		assert.equal(parseGoalFile(path.join(h.cwd, b.activePath!))?.status, "active");
	} finally {lock?.release(); await h.cleanup();}
});

test("already-paused command cannot abort a running turn without validating under lock", async () => {
	const h = stabilizationHarness();
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		assert.equal(h.core.lifecycle.pause(h.ctx), true);
		lock = acquireGoalLock(h.ctx, h.goal.id);
		h.ctx.isIdle = () => false;
		let aborts = 0;
		h.ctx.abort = () => { aborts++; };
		const before = h.disk(), ledger = h.ledger();
		await h.commands.get("goal-pause").handler("", h.ctx);
		assert.equal(aborts, 0);
		assert.equal(h.disk(), before);
		assert.deepEqual(h.ledger(), ledger);
	} finally {lock?.release(); await h.cleanup();}
});
test("retired focus picker cannot select a shared goal or release a new session's modal", async () => {
	const h = stabilizationHarness();
	const shown = deferred<string[]>(), reply = deferred<string>();
	try {
		const other = writeActiveGoalFile(h.ctx, createGoal({objective: "Shared picker candidate", autoContinue: false, sisyphus: false}));
		await h.start();
		h.ctx.hasUI = true;
		h.ctx.ui.select = async (_title: string, labels: string[]) => {shown.resolve(labels); return reply.promise;};
		const pending = h.core.invokeGoalCommand!("goal-focus", "", h.ctx);
		const label = (await shown.promise).find(item => item.includes(other.objective));
		assert.ok(label);
		const previousOwner = h.core.sessionOwner;
		await h.event("session_start", {reason: "reload"});
		assert.notEqual(h.core.sessionOwner, previousOwner);
		assert.equal(h.core.state.goalsById.get(other.id)?.createdAt, other.createdAt);
		const focus = h.core.state.focusedGoalId;
		assert.notEqual(focus, other.id);
		h.core.state.enterModal();
		try {
			reply.resolve(label);
			await pending;
			assert.deepEqual([h.core.state.focusedGoalId, h.core.state.goalModalDepth], [focus, 1]);
		} finally {h.core.state.exitModal();}
	} finally {reply.resolve(""); await h.cleanup();}
});

for (const action of ["pause", "resume"] as const) for (const replacement of ["none", "disk", "pool"]) test(`unfocused ${action} binds the goal shown in the picker (replacement: ${replacement})`, {timeout: 3000}, async () => {
	const replaced = replacement !== "none";
	const h = stabilizationHarness();
	const shown = deferred<string[]>(), choice = deferred<string>();
	try {
		await h.start();
		const original = h.core.state.goal!;
		const other = writeActiveGoalFile(h.ctx, createGoal({objective: "Other picker candidate", autoContinue: false, sisyphus: false}));
		h.core.state.goalsById.set(other.id, other);
		h.core.focus.setFocus(null, h.ctx, "selected", {recordLedger: false});
		h.ctx.hasUI = true;
		h.ctx.ui.select = async (_title: string, labels: string[]) => { shown.resolve(labels); return choice.promise; };
		let aborts = 0;
		h.ctx.abort = () => { aborts++; };
		const pending = h.commands.get(`goal-${action}`).handler("", h.ctx);
		const labels = await shown.promise;
		const label = labels.find(item => item.includes(original.objective));
		assert.ok(label, "picker offers original objective");
		if (replaced) {
			const successor = writeActiveGoalFile(h.ctx, {...original, createdAt: "2030-01-01T00:00:00.000Z", objective: "New picker incarnation"});
			if (replacement === "pool") h.core.state.goalsById.set(successor.id, successor);
		}
		const before = h.disk();
		const focusEntries = h.ledger().filter(e => e.type === "goal_focused").length;
		choice.resolve(label); await pending;
		assert.equal(aborts, replaced || action === "resume" ? 0 : 1);
		if (replaced) {
			assert.equal(h.core.state.focusedGoalId, null, "stale picker must leave session unfocused");
			assert.equal(h.ledger().filter(e => e.type === "goal_focused").length, focusEntries);
			assert.equal(h.disk(), before);
		}
		else assert.equal(parseGoalFile(path.join(h.cwd, original.activePath!))?.status, action === "pause" ? "paused" : "active");
		assert.equal(parseGoalFile(path.join(h.cwd, other.activePath!))?.status, "active");
		assert.equal(h.ledger().filter(e => e.type === (action === "pause" ? "goal_paused" : "goal_resumed")).length, replaced ? 0 : 1);
	} finally {choice.resolve(""); await h.cleanup();}
});

test("registered pause rejects a replaced focused incarnation without aborting", async () => {
	const h = stabilizationHarness();
	try {
		await h.start();
		const original = h.core.state.goal!;
		writeActiveGoalFile(h.ctx, {...original, createdAt: "2030-01-01T00:00:00.000Z", objective: "Different incarnation"});
		const before = h.disk();
		let aborts = 0;
		h.ctx.abort = () => { aborts++; };
		await h.commands.get("goal-pause").handler("", h.ctx);
		assert.equal(aborts, 0);
		assert.equal(h.disk(), before);
		assert.equal(h.ledger().filter(e => e.type === "goal_paused").length, 0);
	} finally {await h.cleanup();}
});

for (const control of ["pause", "toggleAuditor"] as const) test(`stale ${control} leaves same-ID replacement unchanged`, async () => {
	const h = stabilizationHarness();
	try {
		await h.start();
		await h.event("turn_start");
		const original = h.core.state.goal!;
		const successor = writeActiveGoalFile(h.ctx, {...original, createdAt: "2030-01-01T00:00:00.000Z",
			objective: "Replacement goal", usage: {tokensUsed: 83, activeSeconds: 7}});
		const before = h.disk(), ledger = h.ledger();
		const accepted = h.core.lifecycle[control](h.ctx);
		assert.equal(accepted, false, "reject control for retired incarnation");
		assert.equal(h.disk(), before, "do not change any field of the replacement");
		assert.deepEqual(h.ledger(), ledger, "rejected control emits no event");
		assert.equal(successor.revision, original.revision);
	} finally {await h.cleanup();}
});

test("user pause commits pause metadata only after queued usage recovers", async () => {
	const h = stabilizationHarness();
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		h.core.focus.updateFocused({...h.goal, autoContinue: true, pauseReason: "Previous reason", pauseSuggestedAction: "Previous suggestion"}, h.ctx);
		lock = acquireGoalLock(h.ctx, h.goal.id);
		assert.equal(h.core.progress.chargeTokens(h.ctx, 17).persisted, false);
		h.core.lifecycle.pause(h.ctx);
		assert.match(h.notices.at(-1) ?? "", /could not pause/i);
		assert.equal(h.core.state.goal?.autoContinue, true);
		assert.equal(h.core.state.goal?.status, "active");
		assert.equal(h.ledger().some(e => e.type === "goal_paused"), false);
		lock.release(); lock = undefined;
		h.core.lifecycle.pause(h.ctx);
		const saved = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(saved?.usage.tokensUsed, 17);
		assert.equal(saved?.status, "paused");
		assert.equal(saved?.autoContinue, false);
		assert.equal(saved?.pauseReason, undefined);
		assert.equal(saved?.pauseSuggestedAction, undefined);
		assert.equal(h.ledger().filter(e => e.type === "goal_paused").length, 1);
		assert.match(h.notices.at(-1) ?? "", /^Goal paused/);
	} finally {lock?.release(); await h.cleanup();}
});
test("retargeted turn cannot stage a toggle over a locked pending audit debit", async () => {
	const pending = deferred<any>(), started = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;});
	let auditLock: ReturnType<typeof acquireGoalLock> | undefined;
	let turnLock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 123}, h.ctx);
		const result = h.call("update_goal", {status: "complete"}); await started.promise;
		auditLock = acquireGoalLock(h.ctx, h.goal.id);
		pending.resolve({...approved, tokens: 123}); await result;
		assert.equal(h.core.goalService.hasPendingExternalUsage(h.ctx, h.goal.id), true);
		const other = writeActiveGoalFile(h.ctx, createGoal({objective: "Other turn", autoContinue: false, sisyphus: false}));
		h.core.focus.setGoal(other, h.ctx, false);
		h.core.goalService.beginTurn(h.ctx, other.id);
		h.core.progress.chargeTokens(h.ctx, 17);
		turnLock = acquireGoalLock(h.ctx, other.id);
		h.core.focus.setFocus(h.goal.id, h.ctx, "selected");
		turnLock.release(); turnLock = undefined;
		h.core.lifecycle.toggleAuditor(h.ctx);
		assert.match(h.notices.at(-1) ?? "", /could not toggle.*pending/i);
		auditLock.release(); auditLock = undefined;
		await h.call("get_goal", {});
		h.core.lifecycle.toggleAuditor(h.ctx); // Explicit retry after the rejected toggle.
		h.core.goalService.endTurn(h.ctx);
		await h.call("get_goal", {});
		const saved = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(saved?.usage.tokensUsed, 123);
		assert.equal(saved?.status, "budget_limited");
		assert.equal(saved?.skipAuditor, true);
		assert.equal(h.ledger().filter(e => e.type === "goal_budget_limited" && e.goalId === h.goal.id).length, 1);
		assert.equal(h.ledger().filter(e => e.type === "auditor_toggled" && e.goalId === h.goal.id).length, 1);
		assert.equal(parseGoalFile(path.join(h.cwd, other.activePath!))?.usage.tokensUsed, 17);
	} finally {turnLock?.release(); auditLock?.release(); pending.resolve(approved); await h.cleanup();}
});
test("clean teardown drains an unfocused goal's recoverable usage without UI", async () => {
	const pending = deferred<any>(), started = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;});
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, tokenBudget: 123}, h.ctx);
		const result = h.call("update_goal", {status: "complete"}); await started.promise;
		lock = acquireGoalLock(h.ctx, h.goal.id);
		pending.resolve({...approved, tokens: 123}); await result;
		const other = writeActiveGoalFile(h.ctx, createGoal({objective: "Other", autoContinue: false, sisyphus: false}));
		h.core.focus.setGoal(other, h.ctx, false);
		lock.release(); lock = undefined;
		assert.doesNotThrow(() => h.core.goalService.endSession(goalStorageContext(h.ctx)));
		const original = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(original?.usage.tokensUsed, 123);
		assert.equal(original?.status, "budget_limited");
		assert.equal(h.ledger().filter(e => e.type === "goal_budget_limited").length, 1);
	} finally {lock?.release(); pending.resolve(approved); await h.cleanup();}
});

test("a parent turn cannot charge a successor with the same goal id", async () => {
	const h = stabilizationHarness();
	try {
		await h.start();
		assert.equal(h.core.progress.chargeTokens(h.ctx, 100).persisted, true);
		const predecessor = h.core.state.goal!;
		assert.equal(predecessor.usage.tokensUsed, 100);
		h.core.runningGoalId = predecessor.id;
		await h.event("turn_start");
		const successor = writeActiveGoalFile(h.ctx, {...predecessor, createdAt: "2030-01-01T00:00:00.000Z", objective: "Replacement", usage: {tokensUsed: 0, activeSeconds: 0}});
		await h.event("turn_end", {message: {role: "assistant", stopReason: "stop", usage: {input: 20, output: 7}}});
		await h.event("session_shutdown");
		const saved = parseGoalFile(path.join(h.cwd, successor.activePath!));
		assert.equal(saved?.createdAt, successor.createdAt);
		assert.equal(saved?.usage.tokensUsed, 0);
	} finally {await h.cleanup();}
});

test("an auditor cannot charge a successor that reused its goal id", async () => {
	const pending = deferred<any>(), started = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;});
	try {
		await h.start();
		const result = h.call("update_goal", {status: "complete"}); await started.promise;
		writeActiveGoalFile(h.ctx, {...h.goal, createdAt: "2030-01-01T00:00:00.000Z", objective: "Replacement", usage: {tokensUsed: 0, activeSeconds: 0}});
		pending.resolve({...approved, tokens: 123}); await result;
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 0);
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.status, "active");
	} finally {pending.resolve(approved); await h.cleanup();}
});

test("pending usage for a replaced goal does not evict or bill its successor", async () => {
	const pending = deferred<any>(), started = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;});
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		const result = h.call("update_goal", {status: "complete"}); await started.promise;
		lock = acquireGoalLock(h.ctx, h.goal.id);
		pending.resolve({...approved, tokens: 123}); await result;
		lock.release(); lock = undefined;
		const successor = {...h.goal, createdAt: "2030-01-01T00:00:00.000Z", objective: "Replacement", usage: {tokensUsed: 0, activeSeconds: 0}};
		writeActiveGoalFile(h.ctx, successor);
		assert.equal(h.core.goalService.reconcileFocused(h.ctx), true);
		assert.equal(h.core.goalService.reconcileFocused(h.ctx), true);
		assert.equal(h.core.state.goal?.objective, "Replacement");
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 0);
	} finally {lock?.release(); pending.resolve(approved); await h.cleanup();}
});
test("pre-audit dirty turn cannot overwrite a same-revision objective edit", async () => {
	let audits = 0;
	const h = stabilizationHarness(async () => {audits++; return approved;});
	try {
		await h.start();
		const goal = h.core.state.goal!;
		h.core.goalService.beginTurn(h.ctx, goal.id);
		h.core.progress.chargeTokens(h.ctx, 17);
		writeActiveGoalFile(h.ctx, {...goal, objective: "Hand-edited before audit"});
		const result = await h.call("update_goal", {status: "complete"});
		assert.match(result.content[0].text, /changed|conflict/i);
		assert.equal(audits, 0);
		assert.match(h.disk(), /Hand-edited before audit/);
		await h.call("get_goal", {});
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 17);
		assert.equal(h.core.progress.chargeTokens(h.ctx, 29).persisted, true);
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 46);
	} finally {await h.cleanup();}
});

test("a rejected turn cannot bill a successor with the same id", async () => {
	const h = stabilizationHarness(async () => approved);
	try {
		await h.start();
		const goal = h.core.state.goal!;
		h.core.goalService.beginTurn(h.ctx, goal.id);
		h.core.progress.chargeTokens(h.ctx, 17);
		writeActiveGoalFile(h.ctx, {...goal, createdAt: "2030-01-01T00:00:00.000Z", objective: "Replacement", usage: {tokensUsed: 0, activeSeconds: 0}});
		const result = await h.call("update_goal", {status: "complete"});
		assert.match(result.content[0].text, /changed|conflict/i);
		assert.equal(h.core.progress.chargeTokens(h.ctx, 29).persisted, true);
		await h.call("get_goal", {});
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 29);
	} finally {await h.cleanup();}
});
test("rejected turn usage is not double billed after a contended charge and toggle", async () => {
	const h = stabilizationHarness(async () => approved);
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		const goal = h.core.state.goal!;
		h.core.goalService.beginTurn(h.ctx, goal.id);
		h.core.progress.chargeTokens(h.ctx, 17);
		writeActiveGoalFile(h.ctx, {...goal, objective: "Hand edit"});
		await h.call("update_goal", {status: "complete"});
		lock = acquireGoalLock(h.ctx, goal.id);
		assert.equal(h.core.progress.chargeTokens(h.ctx, 29).persisted, false);
		lock.release(); lock = undefined;
		h.core.lifecycle.toggleAuditor(h.ctx);
		await h.call("get_goal", {});
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 46);
	} finally {lock?.release(); await h.cleanup();}
});
test("teardown preserves buffered usage while the goal lock is held", async () => {
	const h = stabilizationHarness(), other = stabilizationHarness();
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		h.core.goalService.beginTurn(h.ctx, h.goal.id);
		h.core.progress.chargeTokens(h.ctx, 17);
		lock = acquireGoalLock(h.ctx, h.goal.id);
		await h.event("session_start", {}, other.ctx);
		lock.release(); lock = undefined;
		await h.event("session_start", {}, h.ctx);
		await h.call("get_goal", {});
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 17);
	} finally {lock?.release(); await h.cleanup(); await other.cleanup();}
});

test("a rejected old turn retains usage after focus moves", async () => {
	const h = stabilizationHarness();
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	try {
		await h.start();
		const old = h.core.state.goal!;
		const other = writeActiveGoalFile(h.ctx, createGoal({objective: "Other", autoContinue: false, sisyphus: false}));
		h.core.state.goalsById.set(other.id, other);
		h.core.goalService.beginTurn(h.ctx, old.id);
		h.core.progress.chargeTokens(h.ctx, 17);
		writeActiveGoalFile(h.ctx, {...old, objective: "Concurrent edit"});
		lock = acquireGoalLock(h.ctx, old.id);
		h.core.focus.setFocus(other.id, h.ctx, "selected", {recordLedger: false});
		assert.equal(h.core.state.goal?.id, other.id);
		lock.release(); lock = undefined;
		h.core.goalService.flushTurn(h.ctx);
		h.core.focus.setFocus(old.id, h.ctx, "selected", {recordLedger: false});
		await h.call("get_goal", {});
		assert.equal(parseGoalFile(path.join(h.cwd, h.goal.activePath!))?.usage.tokensUsed, 17);
	} finally {lock?.release(); await h.cleanup();}
});

for (const oversized of [false, true]) for (const reason of ["quit", "reload"] as const) test(`${reason} saves omission diagnostics and later history without replaying a debit (oversized owner: ${oversized})`, async () => {
	const h = stabilizationHarness();
	const {goalLedgerPath} = await import("../extensions/goal-ledger.ts");
	const appendLock = path.join(path.dirname(goalLedgerPath(goalStorageContext(h.ctx))), ".goal-events.lock.sqlite");
	let blocked = false;
	try {
		const owner = oversized ? writeActiveGoalFile(h.ctx, {...h.goal, createdAt: "界".repeat(360_000)}) : h.goal;
		const ownerRef = oversized ? "sha256:" + (await import("node:crypto")).createHash("sha256").update(owner.createdAt, "utf16le").digest("hex") : owner.createdAt;
		mkdirSync(appendLock); blocked = true;
		await h.start();
		const service = h.core.goalService, at = new Date().toISOString();
		const base = {type: "audit_result", verdict: "error", goalId: h.goal.id, at} as const;
		service.retainExternalUsage(h.ctx, owner, 17, 0);
		service.deferOutcomeWithUsage(h.ctx, owner, {...base, report: "界".repeat(360_000)});
		service.deferOutcomeWithUsage(h.ctx, owner, {...base, report: 1n as unknown as string});
		service.deferOutcomeWithUsage(h.ctx, owner, {...base, report: "valid trailing outcome"});
		const disk = () => parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		let finished = false;
		const shutdown = h.event("session_shutdown", {reason}).then(() => {finished = true;});
		try {
			for (let i = 0; i < 100 && disk()?.usage.tokensUsed !== 17; i++) await new Promise(resolve => setTimeout(resolve, 10));
			assert.equal(disk()?.usage.tokensUsed, 17);
			assert.equal(finished, false, "storage failure still holds shutdown open");
		} finally { fs.rmdirSync(appendLock); blocked = false; }
		await shutdown;
		assert.equal(disk()?.status, "active");
		assert.equal(disk()?.usage.tokensUsed, 17);
		const history = h.ledger();
		const omissions = history.filter(e => e.type === "ledger_event_omitted");
		assert.deepEqual(omissions.map(e => [e.goalId, e.createdAt, e.eventType, e.reason]), [
			[owner.id, ownerRef, "audit_result", "line_size"], [owner.id, ownerRef, "audit_result", "encoding"],
		]);
		assert.equal(new Set(omissions.map(e => e.omissionId)).size, 2);
		assert.deepEqual(history.flatMap(e => e.type === "audit_result" ? [e.report] : []), ["valid trailing outcome"]);
	} finally {
		if (blocked) fs.rmdirSync(appendLock);
		await h.cleanup();
	}
});

for (const reason of ["quit", "reload"] as const) test(`${reason} settles a large audit report after a failed terminal append`, async t => {
	const output = "界".repeat(360_000);
	const h = stabilizationHarness(async () => ({approved: false, disapproved: true, output, tokens: 17}));
	const service = h.core.goalService, append = service.appendEvents.bind(service);
	let attempts = 0;
	t.mock.method(service, "appendEvents", (...args: Parameters<typeof append>) => {
		if (args[1].some(e => e.type === "audit_result") && ++attempts === 1) return false;
		return append(...args);
	});
	try {
		await h.start();
		await h.call("update_goal", {status: "complete"});
		await h.event("session_shutdown", {reason});
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(disk?.status, "active");
		assert.equal(disk?.usage.tokensUsed, 17);
		const records = h.ledger().filter(e => e.type === "audit_result");
		assert.equal(records.length, 1);
		const event = records[0]!;
		assert.equal(event.verdict, "disapproved");
		assert.ok(event.auditId);
		assert.match(event.report, /^界+[\s\S]*truncated/);
		assert.equal(attempts, 1);
	} finally {await h.cleanup();}
});

for (const reason of ["quit", "reload"] as const) test(`${reason} recovers audit result when debit is contended and terminal append fails`, async (t) => {
	const pending = deferred<any>(), started = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;});
	let lock: ReturnType<typeof acquireGoalLock> | undefined;
	const service = h.core.goalService;
	const append = service.appendEvents.bind(service);
	let fault = false, rejected = 0;
	t.mock.method(service, "appendEvents", (...args: Parameters<typeof append>) => {
		if (fault && args[1].some(e => e.type === "audit_result")) { rejected++; return false; }
		return append(...args);
	});
	try {
		await h.start();
		const result = h.call("update_goal", {status: "complete"});
		await started.promise;
		lock = acquireGoalLock(h.ctx, h.goal.id);
		fault = true;
		pending.resolve({...approved, tokens: 17});
		assert.match((await result).content[0].text, /charge could not be persisted/i);
		lock.release(); lock = undefined;
		fault = false;
		assert.equal(rejected, 1);
		await h.event("session_shutdown", {reason});
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(disk?.status, "active");
		assert.equal(disk?.usage.tokensUsed, 17);
		const results = h.ledger().flatMap(e => e.type === "audit_result" ? [[e.verdict, e.report]] : []);
		assert.deepEqual(results, [["error", "Audit token charge could not be persisted."]]);
	} finally {
		fault = false; lock?.release();
		pending.resolve(approved); await h.cleanup();
	}
});
test("failed audit ledger persistence is visible and cannot complete the goal", async () => {
	const pending = deferred<any>(), started = deferred<any>();
	const h = stabilizationHarness(async () => {started.resolve(null); return pending.promise;});
	const ledger = path.join(h.cwd, ".pi/goals/goal_events.jsonl");
	let blocked = false;
	try {
		await h.start(); const result = h.call("update_goal", {status: "complete"}); await started.promise;
		fs.renameSync(ledger, ledger + ".fixture"); mkdirSync(ledger); blocked = true;
		pending.resolve(approved);
		const response = await result;
		assert.equal(response.isError, true);
		assert.match(response.content[0].text, /could not be persisted/);
		assert.equal(h.core.state.goal?.status, "active");
		assert.equal(h.core.state.activeAudit, null);
	} finally {
		if (blocked) { fs.rmdirSync(ledger); fs.renameSync(ledger + ".fixture", ledger); }
		pending.resolve(approved); await h.cleanup();
	}
});

test("late shutdown cannot evict a replacement prefix with the same cache identity", async () => {
	const h = stabilizationHarness(), incoming = stabilizationHarness();
	const base: any[] = [{role: "user", content: "stable history", timestamp: 1}];
	try {
		await h.start();
		await h.event("context_with_system", {messages: base});
		await h.event("session_start", {reason: "start"}, incoming.ctx);
		const first = (await h.event("context_with_system", {messages: base}, incoming.ctx)).messages;
		base.push({role: "assistant", content: [{type: "text", text: "progress"}], timestamp: 2});
		const advanced = (await h.event("context_with_system", {messages: base}, incoming.ctx)).messages;
		assert.deepEqual(advanced.slice(0, first.length - 1), first.slice(0, -1), "everything before the request-only usage line is a literal prefix");
		await h.event("session_shutdown", {}, h.ctx);
		assert.deepEqual((await h.event("context_with_system", {messages: base}, incoming.ctx)).messages, advanced);
		const unseenOldContext = {...h.ctx};
		assert.equal(await h.event("context_with_system", {messages: base}, unseenOldContext), undefined, "an unseen callback from the outgoing manager cannot use replacement state");
		const payload = {messages: [{role: "user", content: "old request"}]};
		assert.equal(await h.event("before_provider_request", {payload}, unseenOldContext), undefined);
		const invalidatedOldContext = new Proxy(unseenOldContext, {get(target, key) {return key === "sessionManager" ? stale() : Reflect.get(target, key);}});
		const replacementWidget = h.core.view.widgetRef.current;
		await h.event("session_shutdown", {}, invalidatedOldContext);
		assert.equal(h.core.view.widgetRef.current, replacementWidget);
		const stillLive = await h.event("context_with_system", {messages: base}, incoming.ctx);
		assert.ok(stillLive, "an unseen stale shutdown must leave replacement context live");
		assert.deepEqual(stillLive.messages, advanced);
	} finally {await h.event("session_shutdown", {}, incoming.ctx); await h.cleanup(); await incoming.cleanup();}
});

test("a long-running audit stays authoritative beyond the bounded recent-event window and cache reload", async () => {
	const h = stabilizationHarness();
	try {
		await h.start();
		const events: any[] = [
		{type: "audit_started", goalId: h.goal.id, auditId: "old", at: "2026-10-26T00:00:00Z"},
		{type: "audit_result", goalId: h.goal.id, auditId: "old", verdict: "approved", report: "old result", at: "2026-10-26T00:00:01Z"},
		{type: "audit_started", goalId: h.goal.id, auditId: "other-session", at: "2026-10-26T00:00:02Z"},
		{type: "audit_started", goalId: h.goal.id, auditId: "current", at: "2026-10-27T00:00:00Z"},
		...Array.from({length: 20}, (_, n) => ({type: "task_complete", goalId: h.goal.id, taskId: `task-${n}`, at: "2026-10-27T00:00:01Z"})),
		];
		h.core.goalService.appendEvents(h.ctx, events, {immediate: true});
		for (const reload of [false, true]) {
			if (reload) invalidateGoalLedgerCache();
			const bounded = goalRuntimeEvents(h.ctx, h.goal.id);
			assert.equal(latestAuditorResultForGoal(bounded, h.goal.id), undefined);
			assert.match(buildGoalHistoryBlock(h.goal, bounded), /no recorded result/i);
			assert.ok(bounded.length <= 16);
		}
		h.core.goalService.appendEvents(h.ctx, [{type: "audit_result", goalId: h.goal.id, auditId: "current", verdict: "approved", report: "current result", at: "2026-10-27T00:00:02Z"}, ...events.slice(-20)], {immediate: true});
		h.core.goalService.appendEvents(h.ctx, [{type: "audit_result", goalId: h.goal.id, auditId: "other-session", verdict: "error", report: "obsolete late failure", at: "2026-10-27T00:00:03Z"}], {immediate: true});
		invalidateGoalLedgerCache();
		assert.equal(latestAuditorResultForGoal(goalRuntimeEvents(h.ctx, h.goal.id), h.goal.id)?.report, "current result");
	} finally {await h.cleanup();}
});

test("fixed-seed lifecycle traces preserve project ownership, settlement and retry identity", async () => {
	const seed = 0x113115, trace: string[] = [], attempts: any[] = [];
	let random = seed;
	const choose = (size: number) => {random = (Math.imul(random, 1664525) + 1013904223) >>> 0; return random % size;};
	let auditStarted = deferred<void>();
	const h = stabilizationHarness(async args => {
		const pending = deferred<any>();
		const auditId = readGoalLedger(args.ctx).events.filter(e => e.type === "audit_started").at(-1)?.auditId;
		attempts.push({args, pending, auditId, done: false});
		auditStarted.resolve();
		return pending.promise;
	});
	const other = stabilizationHarness(), projects = [h, other];
	const history: any[][] = projects.map(() => [{role: "user", content: "trace history", timestamp: 1}]);
	let owner = 0;
	const check = () => {
		for (const project of projects) {
			assert.notEqual(parseGoalFile(path.join(project.cwd, project.goal.activePath!))?.status, "complete");
			for (const start of project.ledger().filter(e => e.type === "audit_started")) {
				const outcomes = project.ledger().filter(e => (e.type === "audit_result" || e.type === "audit_skipped") && e.auditId === start.auditId);
				assert.ok(outcomes.length <= 1, `duplicate outcome ${start.auditId}`);
				const running = attempts.find(a => !a.done && a.auditId === start.auditId && a.args.signal === h.core.state.activeAudit?.controller.signal && a.args.ctx === project.ctx);
				if (!running) assert.equal(outcomes.length, 1, "retired attempts settle before the next transition");
			}
		}
		if (!h.core.state.activeAudit) {
			assert.equal(h.core.view.auditAnimationTimer, null);
			assert.equal(h.core.view.auditProgress, null);
		}
		assert.equal(h.core.state.goalModalDepth, 0);
	};
	try {
		for (const [i, project] of projects.entries()) writeActiveGoalFile(project.ctx, {...project.goal, objective: `Independent project ${i}`});
		await h.start();
		for (let step = 0; step < 120; step++) {
			const action = choose(11), ctx = projects[owner]!.ctx;
			trace.push(`${step}:${owner}:${action}`);
			if (action === 0 || action === 1) {
				if (action === 0) owner = 1 - owner;
				await h.event(action === 0 ? "session_start" : "session_tree", {}, projects[owner]!.ctx);
			} else if (action === 2 && !h.core.state.activeAudit && h.core.state.goal?.status === "active") {
				const before = attempts.length;
				auditStarted = deferred<void>();
				const promise = h.call("update_goal", {status: "complete"}, ctx);
				await Promise.race([auditStarted.promise, promise]);
				assert.equal(attempts.length, before + 1);
				attempts.at(-1).promise = promise;
			} else if (action === 3 || action === 4 || action === 5) {
				const pending = attempts.filter(a => !a.done);
				const attempt = pending[choose(pending.length)];
				if (attempt) {
					if (action === 4) attempt.pending.reject(new Error("trace auditor failure"));
						else {
						if (action === 5 && attempt.args.signal === h.core.state.activeAudit?.controller.signal) h.core.view.abortAudit();
						attempt.pending.resolve(attempt.args.signal.aborted ? {...approved, error: "Auditor aborted."} : {approved: false, output: "More verification needed."});
					}
					await attempt.promise; attempt.done = true;
				}
			} else if (action === 6) {
				h.core.focus.setFocus(null, ctx, "selected");
				h.core.focus.setFocus(projects[owner]!.goal.id, ctx, "selected");
			} else if (action === 7 && !h.core.state.activeAudit) {
				if (h.core.state.goal?.status === "active") h.core.pauseActiveGoal(ctx);
					else h.core.scheduler.resume(ctx);
			} else if (action === 8) {
				history[owner]!.push({role: "assistant", content: `Work ${step}`, timestamp: step + 2});
				const first = await h.event("context_with_system", {messages: history[owner]}, ctx);
				assert.deepEqual(await h.event("context_with_system", {messages: history[owner]}, ctx), first);
			} else if (action === 9 && h.core.state.goal) {
				const disk = projects[owner]!.disk(), state = structuredClone(h.core.state.goal);
				const rejected = await h.call("update_goal", {status: "complete", reason: "a real blocker"}, ctx);
				assert.equal(rejected.isError, true);
				assert.equal(projects[owner]!.disk(), disk);
				assert.deepEqual(h.core.state.goal, state);
			} else if (action === 10 && !h.core.state.activeAudit && h.core.state.goal?.status === "active") {
				await h.event("turn_start", {}, ctx);
				await h.call("set_goal_tasks", {tasks: [{id: "trace-task", title: "Verify trace work"}], block_completion: false}, ctx);
				await h.call("update_goal_task", {task_id: "trace-task", status: "complete", evidence: "trace verification"}, ctx);
				await h.event("turn_end", {message: {role: "assistant", stopReason: "stop"}}, ctx);
			}
			assert.equal(h.core.state.goal?.objective, `Independent project ${owner}`);
			check();
		}
		assert.ok(attempts.length >= 3, "the fixed seed must exercise multiple audits");
	} catch (error) {throw new Error(`Lifecycle seed ${seed}; trace ${trace.join(",")}`, {cause: error});}
	finally {
		await h.event("session_shutdown", {}, projects[owner]!.ctx);
		for (const attempt of attempts.filter(a => !a.done)) {attempt.pending.resolve(approved); await attempt.promise; attempt.done = true;}
		try {check();} finally {await h.cleanup(); await other.cleanup();}
	}
});
