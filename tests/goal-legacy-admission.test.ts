import assert from "node:assert/strict";
import fsDefault from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import test from "node:test";
import {createGoal} from "../extensions/goal-record.ts";
import {createGoalCore} from "../extensions/goal-state.ts";
import {legacyReceipt, parseGoalFileChecked, readActiveGoalPoolView, serializeGoalFile} from "../extensions/storage/goal-files.ts";
import {createFakeHost} from "./support/extension-harness.ts";

function selectLegacyGoal(ctx: {cwd: string}, rel: string) {
	const selected = [...readActiveGoalPoolView(ctx).values()].find(goal => goal.activePath === rel);
	if (!selected || !legacyReceipt(selected)) return null;
	const core = createGoalCore(createFakeHost(ctx).pi as never);
	core.state.goal = selected;
	return {core, admit: () => core.goalService.admitFocusedWork(ctx, selected)};
}

for (const change of ["none", "edit", "replace"] as const) test(`legacy first work verifies selection (${change})`, t => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-admit-"));
	t.after(() => rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd}, rel = ".pi/goals/active_goal_123_legacy.md", file = path.join(cwd, rel);
	mkdirSync(path.dirname(file), {recursive: true});
	const header = JSON.stringify({id: "legacy", objective: "Original", extra: "界 }"});
	const body = "\r\n\r\n# Goal Prompt\r\n\r\nEdited by hand\r\n";
	const contents = header + body;
	writeFileSync(file, contents);
	const first = selectLegacyGoal(ctx, rel), second = selectLegacyGoal(ctx, rel);
	assert.ok(first && second);
	assert.equal(readFileSync(file, "utf8"), contents, "browsing must not write");
	if (change === "edit") writeFileSync(file, contents + "another line");
	if (change === "replace") {writeFileSync(file + ".new", contents); renameSync(file + ".new", file);}
	if (change !== "none") {
		const before = readFileSync(file);
		assert.throws(() => first.admit(), /changed after selection/);
		assert.deepEqual(readFileSync(file), before);
		return;
	}
	const admitted = first.admit();
	const expected = header.slice(0, -1) + ',"createdAt":' + JSON.stringify(admitted.createdAt) + "}" + body;
	assert.equal(readFileSync(file, "utf8"), expected);
	assert.equal(parseGoalFileChecked(ctx, file)?.createdAt, admitted.createdAt);
	assert.throws(() => second.admit(), /changed after selection/);
	assert.equal(readFileSync(file, "utf8"), expected);
	assert.equal(selectLegacyGoal(ctx, rel), null);
});

test("direct task update refuses a changed legacy receipt", t => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-legacy-task-"));
	t.after(() => rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd}, rel = ".pi/goals/active_goal_123_legacy.md", file = path.join(cwd, rel);
	mkdirSync(path.dirname(file), {recursive: true});
	const goal = createGoal({objective: "Original", autoContinue: false, sisyphus: false});
	const contents = JSON.stringify({...goal, id: "legacy-task", activePath: rel, createdAt: undefined,
		taskList: {tasks: [{id: "t1", title: "Task", status: "pending"}], blockCompletion: false, proposedAt: "2026-01-01"}});
	writeFileSync(file, contents);
	const selected = selectLegacyGoal(ctx, rel);
	assert.ok(selected);
	writeFileSync(file, contents + "\nchanged");
	const before = readFileSync(file);
	const result = selected.core.goalService.updateTask(ctx, {taskId: "t1", update: task => ({...task, status: "complete"})});
	assert.equal(result.ok, false);
	assert.deepEqual(readFileSync(file), before);
});

for (const embedded of [undefined, ".pi/goals/active_goal_wrong.md"]) test(`legacy mutation preserves scanned pathname (embedded=${embedded ?? "missing"})`, t => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-legacy-path-"));
	t.after(() => rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd}, rel = ".pi/goals/active_goal_123_legacy.md", file = path.join(cwd, rel);
	mkdirSync(path.dirname(file), {recursive: true});
	const body = "\r\n\r\n# Goal Prompt\r\n\r\nUser-authored body\r\n";
	const header = JSON.stringify({id: "legacy-path", objective: "Original", activePath: embedded, extra: "preserved"});
	writeFileSync(file, header + body);
	const selected = selectLegacyGoal(ctx, rel);
	assert.ok(selected);
	const result = selected.core.goalService.apply(ctx, {reconcile: false, mutate: goal => ({...goal, objective: "Updated"})});
	assert.equal(result.ok, true);
	assert.equal(result.goal?.activePath, rel);
	assert.equal(selected.core.goalService.chargeExternalUsage(ctx, 7, 0)?.usage.tokensUsed, 7);
	assert.equal(parseGoalFileChecked(ctx, file)?.usage.tokensUsed, 7);
	assert.equal(parseGoalFileChecked(ctx, file)?.objective, "Updated");
	assert.deepEqual(readdirSync(path.dirname(file)).filter(name => name.startsWith("active_goal_")), [path.basename(file)]);
});

for (const embedded of [undefined, ".pi/goals/active_goal_wrong.md"]) test(`legacy admission and direct usage keep the checked pathname (embedded=${embedded ?? "missing"})`, t => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-legacy-direct-usage-"));
	t.after(() => rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd}, rel = ".pi/goals/active_goal_123_legacy.md", file = path.join(cwd, rel);
	const otherPath = ".pi/goals/active_goal_wrong.md", otherFile = path.join(cwd, otherPath);
	mkdirSync(path.dirname(file), {recursive: true});
	const other = {...createGoal({objective: "Other owner", autoContinue: false, sisyphus: false}), activePath: otherPath};
	writeFileSync(otherFile, serializeGoalFile(other));
	const otherBytes = readFileSync(otherFile);
	writeFileSync(file, JSON.stringify({id: "legacy-direct", objective: "Original", activePath: embedded}));
	const selected = selectLegacyGoal(ctx, rel);
	assert.ok(selected);
	const admitted = selected.admit();
	assert.equal(admitted.activePath, rel);
	assert.equal(selected.core.goalService.chargeExternalUsage(ctx, 7, 0)?.usage.tokensUsed, 7);
	assert.equal(parseGoalFileChecked(ctx, file)?.usage.tokensUsed, 7);
	assert.deepEqual(readFileSync(otherFile), otherBytes, "another goal must not be overwritten");
	assert.deepEqual(readdirSync(path.dirname(file)).filter(name => name.startsWith("active_goal_")).sort(), [path.basename(file), path.basename(otherFile)].sort());
});

for (const kind of ["single", "batch"] as const) test(`buffered legacy ${kind} task callbacks run only after identity admission`, t => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-legacy-buffered-task-"));
	t.after(() => rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd}, rel = ".pi/goals/active_goal_123_legacy.md", file = path.join(cwd, rel);
	mkdirSync(path.dirname(file), {recursive: true});
	const goal = createGoal({objective: "Original", autoContinue: false, sisyphus: false});
	writeFileSync(file, JSON.stringify({...goal, id: "legacy-buffered", activePath: rel, createdAt: undefined,
		taskList: {tasks: [{id: "t1", title: "Task", status: "pending"}], blockCompletion: false, proposedAt: "2026-01-01"}}));
	const selected = selectLegacyGoal(ctx, rel);
	assert.ok(selected);
	selected.core.state.focusedGoalId = "legacy-buffered";
	selected.core.goalService.beginTurn(ctx, "legacy-buffered");
	let called = false;
	const spec = {taskId: "t1", update: (task: {id: string; title: string; status: "pending" | "active" | "complete" | "skipped"}) => {
		called = true;
		assert.ok(JSON.parse(readFileSync(file, "utf8")).createdAt, "identity is durable before callback");
		return {...task, status: "complete" as const};
	}};
	const result = kind === "single" ? selected.core.goalService.updateTask(ctx, spec) : selected.core.goalService.updateTasks(ctx, [spec]);
	assert.equal(result.ok, true);
	assert.equal(called, true);
});

for (const kind of ["single", "batch"] as const) test(`buffered legacy ${kind} refuses a changed receipt before callbacks`, t => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-legacy-buffered-changed-"));
	t.after(() => rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd}, rel = ".pi/goals/active_goal_123_legacy.md", file = path.join(cwd, rel);
	mkdirSync(path.dirname(file), {recursive: true});
	const goal = createGoal({objective: "Original", autoContinue: false, sisyphus: false});
	const original = JSON.stringify({...goal, id: "legacy-buffered", activePath: rel, createdAt: undefined,
		taskList: {tasks: [{id: "t1", title: "Task", status: "pending"}], blockCompletion: false, proposedAt: "2026-01-01"}});
	writeFileSync(file, original);
	const selected = selectLegacyGoal(ctx, rel);
	assert.ok(selected);
	selected.core.state.focusedGoalId = "legacy-buffered";
	selected.core.goalService.beginTurn(ctx, "legacy-buffered");
	writeFileSync(file, original + "\nchanged");
	let called = false;
	const spec = {taskId: "t1", update: (task: {id: string; title: string; status: "pending" | "active" | "complete" | "skipped"}) => {called = true; return {...task, status: "complete" as const};}};
	const result = kind === "single" ? selected.core.goalService.updateTask(ctx, spec) : selected.core.goalService.updateTasks(ctx, [spec]);
	assert.equal(result.ok, false);
	assert.equal(called, false);
	assert.equal(readFileSync(file, "utf8"), original + "\nchanged");
});

test("a stale buffered batch focus token does not admit a legacy goal", t => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-legacy-stale-batch-"));
	t.after(() => rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd}, rel = ".pi/goals/active_goal_123_legacy.md", file = path.join(cwd, rel);
	mkdirSync(path.dirname(file), {recursive: true});
	const goal = createGoal({objective: "Original", autoContinue: false, sisyphus: false});
	const original = JSON.stringify({...goal, id: "legacy-buffered", activePath: rel, createdAt: undefined,
		taskList: {tasks: [{id: "t1", title: "Task", status: "pending"}], blockCompletion: false, proposedAt: "2026-01-01"}});
	writeFileSync(file, original);
	const selected = selectLegacyGoal(ctx, rel);
	assert.ok(selected);
	selected.core.state.focusedGoalId = "legacy-buffered";
	selected.core.goalService.beginTurn(ctx, "legacy-buffered");
	const result = selected.core.goalService.updateTasks(ctx, [{taskId: "t1", focusToken: {goalId: "other", revision: -1}, update: task => ({...task, status: "complete"})}]);
	assert.equal(result.ok, false);
	assert.equal(readFileSync(file, "utf8"), original);
});

test("rejected idle task update keeps the admitted legacy identity usable", t => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-legacy-rejected-task-"));
	t.after(() => rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd}, rel = ".pi/goals/active_goal_123_legacy.md", file = path.join(cwd, rel);
	mkdirSync(path.dirname(file), {recursive: true});
	const goal = createGoal({objective: "Original", autoContinue: false, sisyphus: false});
	writeFileSync(file, JSON.stringify({...goal, id: "legacy-rejected", activePath: rel, createdAt: undefined,
		taskList: {tasks: [{id: "t1", title: "Task", status: "pending"}], blockCompletion: false, proposedAt: "2026-01-01"}}));
	const selected = selectLegacyGoal(ctx, rel);
	assert.ok(selected);
	selected.core.state.focusedGoalId = "legacy-rejected";
	const rejected = selected.core.goalService.updateTask(ctx, {taskId: "t1", validate: () => ({ok: false, message: "missing evidence"}), update: task => task});
	assert.equal(rejected.ok, false);
	const admitted = parseGoalFileChecked(ctx, file)!;
	assert.ok(admitted.createdAt);
	const accepted = selected.core.goalService.updateTask(ctx, {taskId: "t1", update: task => ({...task, status: "complete"})});
	assert.equal(accepted.ok, true);
	assert.equal(parseGoalFileChecked(ctx, file)?.createdAt, admitted.createdAt);
	const next = selected.core.goalService.updateTask(ctx, {taskId: "t1", update: task => ({...task, title: "Second update"})});
	assert.equal(next.ok, true);
});

test("rejected idle task batch keeps the admitted legacy identity usable", t => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-legacy-rejected-batch-"));
	t.after(() => rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd}, rel = ".pi/goals/active_goal_123_legacy.md", file = path.join(cwd, rel);
	mkdirSync(path.dirname(file), {recursive: true});
	const goal = createGoal({objective: "Original", autoContinue: false, sisyphus: false});
	writeFileSync(file, JSON.stringify({...goal, id: "legacy-batch", activePath: rel, createdAt: undefined,
		taskList: {tasks: [{id: "t1", title: "Task", status: "pending"}], blockCompletion: false, proposedAt: "2026-01-01"}}));
	const selected = selectLegacyGoal(ctx, rel);
	assert.ok(selected);
	selected.core.state.focusedGoalId = "legacy-batch";
	const rejected = selected.core.goalService.updateTasks(ctx, [{taskId: "t1", validate: () => ({ok: false, message: "missing evidence"}), update: task => task}]);
	assert.equal(rejected.ok, false);
	const admitted = parseGoalFileChecked(ctx, file)!;
	assert.ok(admitted.createdAt);
	const accepted = selected.core.goalService.updateTasks(ctx, [{taskId: "t1", update: task => ({...task, status: "complete"})}]);
	assert.equal(accepted.ok, true);
	assert.equal(parseGoalFileChecked(ctx, file)?.createdAt, admitted.createdAt);
});

test("failed first archive keeps the admitted legacy focus usable for retry", t => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-legacy-failed-archive-"));
	t.after(() => rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd}, rel = ".pi/goals/active_goal_123_legacy.md", file = path.join(cwd, rel);
	mkdirSync(path.join(cwd, ".pi/goals/archived"), {recursive: true});
	writeFileSync(file, JSON.stringify({id: "legacy-archive", objective: "Original", activePath: rel}));
	const selected = selectLegacyGoal(ctx, rel);
	assert.ok(selected);
	selected.core.state.focusedGoalId = "legacy-archive";
	const originalLink = fsDefault.linkSync;
	try {
		fsDefault.linkSync = ((from: fsDefault.PathLike, to: fsDefault.PathLike) => {
			if (String(to).includes("/archived/")) throw new Error("injected archive failure");
			originalLink(from, to);
		}) as typeof fsDefault.linkSync;
		syncBuiltinESMExports();
		assert.throws(() => selected.core.goalService.apply(ctx, {reconcile: false, archive: true, mutate: goal => ({...goal, status: "complete"})}), /injected archive failure/);
		const identity = parseGoalFileChecked(ctx, file)?.createdAt;
		assert.ok(identity);
		fsDefault.linkSync = originalLink; syncBuiltinESMExports();
		const retry = selected.core.goalService.apply(ctx, {archive: true, mutate: goal => ({...goal, status: "complete"})});
		assert.equal(retry.ok, true);
		if (retry.ok) assert.equal(retry.goal.createdAt, identity);
	} finally {fsDefault.linkSync = originalLink; syncBuiltinESMExports();}
});
