import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { stabilizationHarness, deferred } from "./support/stabilization-utils.ts";
import { parseGoalFile } from "../extensions/storage/goal-files.ts";
import { acquireGoalLock } from "../extensions/storage/goal-lock.ts";
import { mutateSettingsLayer } from "../extensions/settings/mutate.ts";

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
