/**
 * The real auditor and the real Oracle, run through the real Pi SDK against a mock provider, with a
 * probe extension that child sessions load. The unit tests replace the child session with a stub, so
 * they cannot see what a real one costs or leaves behind (#203, #205). Two rules must hold:
 *   - every request the goal causes is in its token usage, whatever the outcome;
 *   - every extension a child session starts is shut down.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("../support/real-flow-sdk-worker.mjs", import.meta.url));

test("prepared system text and declarations must match pre-bind controls", {timeout: 30000}, async () => {
	const fixture = fileURLToPath(new URL("../support/audit-system-controls-worker.mjs", import.meta.url));
	const { NODE_TEST_CONTEXT: _dropped, ...env } = process.env;
	await promisify(execFile)(process.execPath, ["--experimental-strip-types", fixture], {env, timeout: 25000});
});

test("installed agent recovers from verified truncated tool calls without executing them", {timeout: 30000}, async () => {
	const fixture = fileURLToPath(new URL("../support/audit-tool-history-worker.mjs", import.meta.url));
	const { NODE_TEST_CONTEXT: _dropped, ...env } = process.env;
	await promisify(execFile)(process.execPath, ["--experimental-strip-types", fixture], {env, timeout: 25000});
});
const SCENARIOS = {
	"legacy-locked": "refuses executor work while its legacy identity cannot be persisted",
	"legacy-restart-locked": "refuses executor work after legacy selection and reload while its lock is held",
	"legacy-idle-quit": "preserves unadmitted legacy bytes on idle shutdown",
	"legacy-custom-locked": "refuses a native custom turn when legacy admission is locked",
	"legacy-oracle-locked": "refuses direct Oracle work while its legacy identity cannot be persisted",
	"legacy-audit-locked": "refuses trusted verification and audit while its legacy identity cannot be persisted",
	"legacy-audit-open": "saves its original legacy identity before trusted verification and direct audit",
	"legacy-open": "saves its original legacy identity and retains the debit across reload",
	"legacy-oracle-open": "saves its legacy identity before direct Oracle consultation and retains both reports across reload",
	complete: "completed through the auditor",
	"self-resource": "completed when project resources include Goal X itself",
	"audit-metadata": "completed when its auditor adds Responses metadata",
	"audit-raw-event": "preserves rejection and usage against raw provider event mutation",
	"audit-display-only": "completed from provider report when child displays a separate summary",
	"audit-refused-body": "kept active when its auditor adds a non-allowlisted field after a valid turn",
	"audit-prompt-format": "kept active when project formatting changes audit prompt options",
	"audit-tool-order": "kept active when project formatting reorders audit tools",
	"audit-tool-start": "rejects provider tool arguments changed by execution observers",
	"audit-context-format": "kept active when project formatting changes a returned audit tool result",
	"audit-queued-note": "refuses queued audit context before first provider dispatch",
	"audit-queued-followup": "refuses queued audit context after a billed terminal report",
	"audit-virtual": "kept active when its routed executor inherits a virtual auditor",
	"audit-route-failure": "kept active when an auditor follow-up route fails after an approval",
	"audit-retry": "completes after a retryable auditor provider failure",
	"audit-clamped": "completed when the unchanged auditor model clamps requested thinking",
	"audit-terminal-error": "kept active when an earlier approval marker precedes a terminal auditor error",
	"audit-model": "kept active when the bound auditor changes its model",
	"audit-endpoint": "kept active when the auditor changes its endpoint under the same model name",
	"audit-thinking": "kept active when the bound auditor changes its thinking level",
	"audit-late-model": "kept active when the model changes after binding",
	"audit-late-thinking": "kept active when thinking changes after binding",
	"audit-followup-thinking": "billed for its valid audit turn when the next dispatch is refused",
	"oracle-reload": "kept active when reload stops a stalled Oracle after a reported turn",
	"oracle-display-only": "bills Oracle provider usage despite rewritten child display messages",
	"oracle-raw-event": "bills Oracle provider usage despite raw-event mutation",
	blocked: "blocked after the Oracle says a human is needed",
	advice: "kept active by Oracle advice",
	silent: "kept active when the Oracle gives no advice",
};

// Each test runs its own worker process, so they run side by side.
describe("real SDK: auditor and Oracle flows", { concurrency: true }, () => {
	for (const [scenario, what] of Object.entries(SCENARIOS)) {
		test(`real SDK: a goal ${what} counts every request and shuts down its child extensions`, { timeout: 30000 }, async () => {
			const { NODE_TEST_CONTEXT: _dropped, ...env } = process.env;
			const { stdout } = await promisify(execFile)(process.execPath, ["--experimental-strip-types", worker, scenario], { env, timeout: 25000 });
			const result = JSON.parse(stdout.trim().split("\n").at(-1)!);
			assert.equal(result.counted, result.expected, `tokens counted for requests ${result.kinds.join(", ")}`);
			if (scenario === "legacy-oracle-open" || scenario === "legacy-audit-open") assert.equal(result.starts, 1, "one direct child");
			else if (scenario.startsWith("legacy-")) assert.equal(result.starts, 0, "no child needed for this legacy scenario");
			else if (scenario === "audit-virtual") assert.equal(result.starts, 0, "virtual auditor refused before child creation");
			else assert.ok(result.starts >= 1, "the child session started the probe extension");
			assert.equal(result.shutdowns, result.starts, "every extension a child session started was shut down");
		});
	}

	for (const locked of [false, true]) test(`real SDK: queued work admits its current legacy owner (locked: ${locked})`, {timeout: 30000}, async () => {
		const {NODE_TEST_CONTEXT: _dropped, ...env} = process.env;
		const scenario = locked ? "queued-owner-locked" : "queued-owner";
		const {stdout} = await promisify(execFile)(process.execPath, ["--experimental-strip-types", worker, scenario], {env, timeout: 25000});
		const result = JSON.parse(stdout.trim().split("\n").at(-1)!);
		assert.deepEqual(result.kinds, locked ? ["executor"] : ["executor", "executor"]);
	});

	for (const locked of [false, true]) test(`real SDK: queued custom work admits its current legacy owner (locked: ${locked})`, {timeout: 30000}, async () => {
		const {NODE_TEST_CONTEXT: _dropped, ...env} = process.env;
		const scenario = locked ? "queued-custom-locked" : "queued-custom";
		const {stdout} = await promisify(execFile)(process.execPath, ["--experimental-strip-types", worker, scenario], {env, timeout: 25000});
		const result = JSON.parse(stdout.trim().split("\n").at(-1)!);
		assert.deepEqual(result.kinds, locked ? ["executor"] : ["executor", "executor"]);
	});

	test("real SDK: display-only custom input does not admit a legacy goal", {timeout: 30000}, async () => {
		const {NODE_TEST_CONTEXT: _dropped, ...env} = process.env;
		const {stdout} = await promisify(execFile)(process.execPath, ["--experimental-strip-types", worker, "queued-display"], {env, timeout: 25000});
		assert.deepEqual(JSON.parse(stdout.trim().split("\n").at(-1)!).kinds, ["executor"]);
	});

	for (const locked of [false, true]) test(`real SDK: unfocused tool continuation does not adopt a newly focused legacy goal (locked: ${locked})`, {timeout: 30000}, async () => {
		const {NODE_TEST_CONTEXT: _dropped, ...env} = process.env;
		const scenario = locked ? "tool-owner-locked" : "tool-owner";
		const {stdout} = await promisify(execFile)(process.execPath, ["--experimental-strip-types", worker, scenario], {env, timeout: 25000});
		const result = JSON.parse(stdout.trim().split("\n").at(-1)!);
		assert.deepEqual(result.kinds, ["executor", "executor"]);
	});

	test("real SDK: default auditor refuses an unverified unknown-tool result", {timeout: 30000}, async () => {
		const {NODE_TEST_CONTEXT: _dropped, ...env} = process.env;
		const {stdout} = await promisify(execFile)(process.execPath, ["--experimental-strip-types", worker, "audit-unknown-tool-default"], {env, timeout: 25000});
		const result = JSON.parse(stdout.trim().split("\n").at(-1)!);
		assert.deepEqual(result.kinds, ["executor", "audit", "executor"]);
		assert.equal(result.counted, 40);
	});

	test("real SDK: unfocused tool continuation does not bill a newly focused modern goal", {timeout: 30000}, async () => {
		const {NODE_TEST_CONTEXT: _dropped, ...env} = process.env;
		const {stdout} = await promisify(execFile)(process.execPath, ["--experimental-strip-types", worker, "tool-owner-modern"], {env, timeout: 25000});
		assert.deepEqual(JSON.parse(stdout.trim().split("\n").at(-1)!).kinds, ["executor", "executor"]);
	});
});
