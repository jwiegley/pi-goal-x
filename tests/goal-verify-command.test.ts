import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { extractVerifyCommand, isVerifyCommandTrusted, trustVerifyCommand } from "../extensions/goal-verify-command.ts";
import { runVerifyCommand } from "../extensions/goal-verify-runner.ts";
import { extractVerificationContract } from "../extensions/goal-contract.ts";
import { stabilizationHarness } from "./support/stabilization-utils.ts";
import { parseGoalFile } from "../extensions/storage/goal-files.ts";

function withAgentDir<T>(run: (dir: string) => Promise<T> | T): Promise<T> {
	const dir = mkdtempSync(path.join(tmpdir(), "goal-verify-"));
	const prior = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	return Promise.resolve(run(dir)).finally(() => {
		if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior;
		rmSync(dir, { recursive: true, force: true });
	});
}

test("verify command: kept when it is written inline on a one-line /goal-direct objective", () => {
	const { verificationContract } = extractVerificationContract("Fix add.js. Verification contract: tests pass. Verify command: `npm test`");
	assert.equal(extractVerifyCommand(verificationContract), "npm test");
	assert.equal(extractVerificationContract("Fix add.js").verificationContract, undefined);
});

test("verify command: read from a backtick-quoted line in the contract", () => {
	assert.equal(extractVerifyCommand("Tests pass. Verify command: `npm test`"), "npm test");
	assert.equal(extractVerifyCommand("verify command: `node -e \"process.exit(0)\"` and more"), "node -e \"process.exit(0)\"");
	assert.equal(extractVerifyCommand("Run npm test"), undefined);
	assert.equal(extractVerifyCommand("Verify command: npm test"), undefined, "no backticks, no command");
	assert.equal(extractVerifyCommand(undefined), undefined);
});

test("verify command: trust is per project and per command, and lives outside the project", () => withAgentDir(() => {
	const cwd = path.join(tmpdir(), "project-a");
	assert.equal(isVerifyCommandTrusted(cwd, "npm test"), false);
	trustVerifyCommand(cwd, "Verify command: `npm test`");
	assert.equal(isVerifyCommandTrusted(cwd, "npm test"), true);
	assert.equal(isVerifyCommandTrusted(cwd, "npm run other"), false);
	assert.equal(isVerifyCommandTrusted(path.join(tmpdir(), "project-b"), "npm test"), false);
	trustVerifyCommand(cwd, "no command here");
}));

test("verify command: runs in the project folder and reports exit code and the output tail", async () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-verify-run-"));
	try {
		const pass = await runVerifyCommand(cwd, `node -e "console.log(process.cwd())"`);
		assert.equal(pass.ok, true);
		assert.match(pass.output, /goal-verify-run-/);
		const fail = await runVerifyCommand(cwd, `node -e "console.error('boom'); process.exit(3)"`);
		assert.equal(fail.ok, false);
		assert.equal(fail.exitCode, 3);
		assert.match(fail.output, /boom/);
		const noisy = await runVerifyCommand(cwd, `node -e "process.stdout.write('x'.repeat(100000) + 'END')"`);
		assert.ok(noisy.output.length <= 2000 && noisy.output.endsWith("END"), "only the tail is kept");
		const slow = await runVerifyCommand(cwd, `node -e "setTimeout(()=>{}, 10000)"`, 200);
		assert.equal(slow.timedOut, true);
		assert.equal(slow.ok, false);
		const missing = await runVerifyCommand(cwd, "definitely-not-a-command-xyz");
		assert.equal(missing.ok, false);
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});

for (const cause of ["abort", "timeout"] as const) test(`verify command: ${cause} settles without a close notification`, async t => {
	const {ChildProcess} = await import("node:child_process");
	const emit = ChildProcess.prototype.emit;
	let withheld = 0;
	t.mock.method(ChildProcess.prototype, "emit", function(this: InstanceType<typeof ChildProcess>, name: string | symbol, ...args: unknown[]) {
		if (name === "close") { withheld++; return false; }
		return Reflect.apply(emit, this, [name, ...args]);
	});
	const controller = new AbortController();
	let deadline: ReturnType<typeof setTimeout> | undefined;
	try {
		const run = runVerifyCommand(tmpdir(), "echo fixture", cause === "abort" ? 10000 : 100, controller.signal);
		if (cause === "abort") controller.abort();
		const result = await Promise.race([run, new Promise<never>((_, reject) => {
			deadline = setTimeout(() => reject(new Error(cause + " still waiting for close")), 1500);
		})]);
		assert.equal(result.ok, false);
		assert.equal(result.timedOut, cause === "timeout");
		assert.ok(withheld > 0);
	} finally { clearTimeout(deadline); }
});
for (const reason of ["quit", "reload"] as const) test(`clean ${reason} cancels trusted verification before audit and bills reported parent usage`, () => withAgentDir(async () => {
	let audits = 0, aborts = 0;
	const h = stabilizationHarness(async () => { audits++; return {approved: true, output: "<approved/>"}; });
	const controller = new AbortController();
	const ready = path.join(h.cwd, "ready"), release = path.join(h.cwd, "release");
	const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
	let tool: Promise<unknown> | undefined, closing: Promise<unknown> | undefined;
	try {
		await h.start();
		// The shell must wait for its child; both retain the verifier's output pipes.
		writeFileSync(path.join(h.cwd, "verify.cjs"), `const fs = require("node:fs");
fs.writeFileSync("ready.tmp", String(process.pid));
fs.renameSync("ready.tmp", "ready");
const iv = setInterval(() => { if (fs.existsSync("release")) clearInterval(iv); }, 20);
setTimeout(() => process.exit(2), 8000).unref();`);
		const contract = 'Verify command: `node verify.cjs && echo verified`';
		h.core.focus.updateFocused({...h.core.state.goal!, verificationContract: contract}, h.ctx);
		trustVerifyCommand(h.cwd, contract);
		await h.event("agent_start"); await h.event("turn_start");
		await h.event("message_end", {message: {role: "assistant", stopReason: "toolUse", usage: {input: 10, output: 3}}});
		h.ctx.isIdle = () => false;
		h.ctx.abort = () => { aborts++; controller.abort(); };
		tool = h.tools.get("update_goal").execute("verify-on-" + reason, {status: "complete"}, controller.signal, undefined, h.ctx);
		for (let i = 0; i < 200 && !existsSync(ready); i++) await delay(10);
		assert.ok(existsSync(ready), "trusted verifier child must start before " + reason);
		const pid = Number(readFileSync(ready, "utf8"));
		assert.ok(Number.isSafeInteger(pid) && pid > 1, "ready must identify the verifier child");
		closing = h.event("session_shutdown", {reason});
		if (reason === "reload") {
			// SDK reload does not abort the parent. The verifier must be gone when shutdown returns.
			await Promise.race([closing, delay(1500).then(() => { throw new Error("reload still waiting for verifier"); })]);
			assert.throws(() => process.kill(pid, 0), {code: "ESRCH"}, "verifier child must not outlive reload");
		}
		const settled = await Promise.race([tool!.then(() => true), delay(1500).then(() => false)]);
		assert.equal(settled, true, reason + " must settle the verification tool without releasing its child");
		if (reason === "quit") await h.event("agent_settled", {aborted: true});
		await closing;
		assert.equal(aborts, reason === "quit" ? 1 : 0);
		assert.equal(audits, 0);
		assert.throws(() => process.kill(pid, 0), {code: "ESRCH"}, "verifier child must not outlive " + reason);
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(disk?.status, "active");
		assert.equal(disk?.usage.tokensUsed, 13);
	} finally {
		writeFileSync(release, "");
		await tool;
		if (closing) {await h.event("agent_settled", {aborted: true}); await closing;}
		await h.cleanup();
	}
}));
async function complete(command: string, trust: boolean, auditor: (...args: any[]) => Promise<any>) {
	return withAgentDir(async () => {
		const h = stabilizationHarness(auditor);
		try {
			await h.start();
			const contract = `Output is correct. Verify command: \`${command}\``;
			h.core.focus.updateFocused({...h.core.state.goal!, verificationContract: contract}, h.ctx);
			if (trust) trustVerifyCommand(h.cwd, contract);
			const result = await h.call("update_goal", { status: "complete" });
			return { text: String((result.content?.[0] as any)?.text ?? ""), status: h.core.state.goal?.status, notices: [...h.notices] };
		} finally { await h.cleanup(); }
	});
}

test("virtual auditor preflight precedes even a trusted verifier", () => withAgentDir(async () => {
	let audits = 0;
	const h = stabilizationHarness(async () => { audits++; return {approved: false, output: ""}; });
	try {
		await h.start();
		h.ctx.model = {provider: "fixture", id: "route", api: "pi-virtual"};
		const command = 'node -e "require(\'node:fs\').writeFileSync(\'verifier-ran\', \'yes\'); process.exit(1)"';
		const contract = `Verify command: \`${command}\``;
		h.core.focus.updateFocused({...h.core.state.goal!, verificationContract: contract}, h.ctx);
		trustVerifyCommand(h.cwd, contract);
		assert.equal(isVerifyCommandTrusted(h.cwd, command), true);
		const result = await h.call("update_goal", {status: "complete"});
		assert.match(result.content[0].text, /concrete auditor in \/goal-settings/);
		assert.equal(existsSync(path.join(h.cwd, "verifier-ran")), false);
		assert.equal(audits, 0);
		assert.equal(h.core.state.goal?.status, "active");
	} finally { await h.cleanup(); }
}));

for (const restore of [true, false]) test(`completion: inherited auditor model during verification (restore: ${restore})`, () => withAgentDir(async () => {
	const first = {provider: "fixture", id: "first"}, second = {...first, id: "second"};
	let dispatched: string | undefined;
	const {runGoalCompletionAuditor} = await import("../extensions/goal-auditor.ts");
	const h = stabilizationHarness(async args => runGoalCompletionAuditor({...args, createSession: async (opts: any) => {
		if (restore) h.ctx.model = first;
		const agent = {streamFunction: async (model: typeof first, _context: unknown, _options: unknown) => {
			dispatched = model.id;
			const message = {role: "assistant", stopReason: "stop", content: [{type: "text", text: "<approved/>"}], usage: {input: 12, output: 7}};
			return {result: async () => message, async *[Symbol.asyncIterator]() { yield {type: "done", message}; }};
		}};
		return {session: {
			agent, model: opts.model, thinkingLevel: "off", subscribe: () => () => {},
			async prompt() { await (await agent.streamFunction(opts.model, {messages: []}, {})).result(); },
		}} as any;
	}}));
	try {
		await h.start();
		h.ctx.model = first;
		const contract = 'Verify command: `node -e "process.exit(0)"`';
		h.core.focus.updateFocused({...h.core.state.goal!, verificationContract: contract}, h.ctx);
		trustVerifyCommand(h.cwd, contract);
		const notify = h.ctx.ui.notify;
		h.ctx.ui.notify = (message: string) => {notify(message); if (message.startsWith("Running verify command:")) h.ctx.model = second;};
		const reply = await h.call("update_goal", {status: "complete"});
		assert.equal(reply.terminate, restore, "commit must compare the effective inherited model");
		assert.equal(dispatched, "first", "dispatch must use the model captured before verification");
		assert.equal(h.core.state.goal?.usage.tokensUsed, 19);
	} finally {await h.cleanup();}
}));

for (const change of ["focus", "contract"] as const) test(`completion: ${change} change while verification runs prevents audit dispatch`, () => withAgentDir(async () => {
	let audits = 0;
	const h = stabilizationHarness(async () => { audits++; return {approved: true, output: "<approved/>"}; });
	try {
		await h.start();
		const contract = 'Verify command: `node -e "process.exit(0)"`';
		h.core.focus.updateFocused({...h.core.state.goal!, verificationContract: contract}, h.ctx);
		trustVerifyCommand(h.cwd, contract);
		const started = new Promise<void>(resolve => {
			const notify = h.ctx.ui.notify;
			h.ctx.ui.notify = (text: string) => {notify(text); if (text.startsWith("Running verify command:")) resolve();};
		});
		const result = h.call("update_goal", {status: "complete"});
		await started;
		if (change === "focus") h.core.focus.setFocus(null, h.ctx, "selected");
		else h.core.focus.updateFocused({...h.core.state.goal!, verificationContract: "New acceptance requirement"}, h.ctx);
		const reply = await result;
		if (change === "contract") assert.match(reply.content[0].text, /requirements changed during verification/);
		assert.equal(audits, 0);
		if (change === "focus") assert.equal(h.core.state.goal, null);
		else assert.equal(h.core.state.goal?.status, "active");
	} finally {await h.cleanup();}
}));
test("completion: a failing trusted verify command rejects without calling the auditor", async () => {
	let audits = 0;
	const out = await complete(`node -e "console.log('3 tests failed'); process.exit(1)"`, true, async () => { audits++; return { approved: true, output: "<approved/>" }; });
	assert.equal(audits, 0);
	assert.match(out.text, /verify command .* exited with code 1/);
	assert.match(out.text, /3 tests failed/);
	assert.notEqual(out.status, "complete");
});

test("completion: a passing trusted verify command goes on to the auditor and hands it the output", async () => {
	let warm = "";
	const out = await complete(`node -e "console.log('all green')"`, true, async (args: any) => { warm = args.warmContext ?? ""; return { approved: true, output: "<approved/>", model: "fixture" }; });
	assert.match(warm, /passed \(exit 0\)/);
	assert.match(warm, /all green/);
	assert.equal(out.status, "complete");
});

for (const initiallyTrusted of [true, false]) test(`completion: verify command trust changes from ${initiallyTrusted} during audit`, () => withAgentDir(async dir => {
	const command = "node -e \"process.exit(0)\"";
	const contract = `Verify command: \`${command}\``;
	let audits = 0, warm = "";
	const h = stabilizationHarness(async args => {
		audits++;
		warm = args.warmContext ?? "";
		if (initiallyTrusted) rmSync(path.join(dir, "pi-goal-x-trusted-verify.json"));
		else trustVerifyCommand(h.cwd, contract);
		return {approved: true, output: "<approved/>", model: "fixture", tokens: 19};
	});
	try {
		await h.start();
		h.core.focus.updateFocused({...h.core.state.goal!, verificationContract: contract}, h.ctx);
		if (initiallyTrusted) trustVerifyCommand(h.cwd, contract);
		assert.equal(isVerifyCommandTrusted(h.cwd, command), initiallyTrusted);
		const result = await h.call("update_goal", {status: "complete"});
		assert.equal(audits, 1);
		assert.equal(warm.includes("passed (exit 0)"), initiallyTrusted);
		assert.equal(isVerifyCommandTrusted(h.cwd, command), !initiallyTrusted);
		assert.match(result.content[0].text, /completion settings changed/);
		const disk = parseGoalFile(path.join(h.cwd, h.goal.activePath!));
		assert.equal(disk?.status, "active");
		assert.equal(disk?.usage.tokensUsed, 19);
	} finally {await h.cleanup();}
}));

test("completion: an untrusted verify command is never run, and the user is told", async () => {
	const marker = path.join(tmpdir(), `verify-ran-${process.pid}`);
	let audits = 0;
	const out = await complete(`node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')"`, false, async () => { audits++; return { approved: true, output: "<approved/>", model: "fixture" }; });
	assert.equal(audits, 1, "the audit still happens");
	assert.ok(out.notices.some(n => /not confirmed on this machine/.test(n)));
	assert.equal((await import("node:fs")).existsSync(marker), false, "the command did not run");
});
