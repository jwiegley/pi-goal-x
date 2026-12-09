import fsDefault from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import {createGoalCore} from "../extensions/goal-state.ts";
import {createFakeHost} from "./support/extension-harness.ts";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";

import { createGoal, type GoalRecord } from "../extensions/goal-record.ts";
import { appendGoalEvent, goalLedgerPath, invalidateGoalLedgerCache, readGoalLedger } from "../extensions/goal-ledger.ts";
import { archivedPathForGoal, invalidateGoalPoolCache, parseGoalFile, readActiveGoalPool, serializeGoalFile, writeActiveGoalFile, type GoalFileContext } from "../extensions/storage/goal-files.ts";
import {
	runRecoveryReport,
	runRecoveryRepair,
	formatRecoveryReport,
	GOALS_DIR,
	RECOVERY_BACKUP_DIR,
	RECOVERY_LEDGER_PENDING_DIR,
} from "../extensions/goal-recovery.ts";
import { removeDir, tempDir } from "./support/fs.ts";

function tempCtx(): GoalFileContext {
	const cwd = tempDir("goal-recovery-");
	fs.mkdirSync(path.join(cwd, GOALS_DIR, "archived"), { recursive: true });
	fs.mkdirSync(path.join(cwd, GOALS_DIR, ".locks"), { recursive: true });
	return { cwd };
}

function cleanup(ctx: GoalFileContext): void {
	removeDir(ctx.cwd);
}

function writeGoal(ctx: GoalFileContext, objective = "healthy goal"): void {
	writeActiveGoalFile(ctx, createGoal({ objective, autoContinue: true, sisyphus: false }, Date.UTC(2026, 8, 6, 9, 0, 0)));
}

function writeStaleLock(ctx: GoalFileContext, name: string): void {
	fs.writeFileSync(
		path.join(ctx.cwd, GOALS_DIR, ".locks", name),
		JSON.stringify({ pid: 999_999_999, startedAt: new Date(Date.now() - 5 * 60_000).toISOString() }),
		"utf8",
	);
}

test("recovery report: healthy fixture reports no issues", () => {
	const ctx = tempCtx();
	try {
		writeGoal(ctx);
		const report = runRecoveryReport(ctx);
		assert.equal(report.healthy, true);
		assert.deepEqual(report.malformedGoalFiles, []);
		assert.equal(report.malformedLedgerLines, 0);
		assert.deepEqual(report.staleLocks, []);
		assert.deepEqual(report.orphanedSnapshotGoals, []);
		assert.match(formatRecoveryReport(report), /OK — no issues found/);
	} finally {
		cleanup(ctx);
	}
});

test("recovery report: malformed goal file, bad ledger line, stale lock, and orphaned snapshot are all identified", () => {
	const ctx = tempCtx();
	try {
		writeGoal(ctx);
		// Malformed goal file.
		fs.writeFileSync(path.join(ctx.cwd, GOALS_DIR, "active_goal_bad.md"), "this is not a goal file", "utf8");
		// Malformed ledger line.
		fs.appendFileSync(path.join(ctx.cwd, GOALS_DIR, "goal_events.jsonl"), "{{{ not json\n", "utf8");
		// Orphaned snapshot entry: a snapshot goal whose file does not exist.
		writeGoal(ctx);
		readActiveGoalPool(ctx); // cold read writes the pool snapshot
		const snapshotPath = path.join(ctx.cwd, ".pi", ".goals-pool-snapshot.json");
		assert.ok(fs.existsSync(snapshotPath), "cold read wrote a snapshot");
		const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
		snapshot.goals.push({ goalId: "gone", activePath: "active_goal_gone.md", latestStatus: "active" });
		fs.writeFileSync(snapshotPath, JSON.stringify(snapshot), "utf8");
		// A stale writer marker blocks new snapshots, but recovery still inspects this older one.
		writeStaleLock(ctx, "g1.lock");

		const report = runRecoveryReport(ctx);
		assert.equal(report.healthy, false);
		assert.equal(report.malformedGoalFiles.length, 1);
		assert.match(report.malformedGoalFiles[0]!.relPath, /active_goal_bad\.md$/);
		assert.equal(report.malformedLedgerLines, 1);
		assert.equal(report.staleLocks.length, 1);
		assert.equal(report.staleLocks[0]!.fileName, "g1.lock");
		assert.equal(report.orphanedSnapshotGoals.length, 1);
		assert.equal(report.orphanedSnapshotGoals[0]!.goalId, "gone");
		assert.match(formatRecoveryReport(report), /issues found/);
	} finally {
		cleanup(ctx);
	}
});

test("recovery repair: confirmation rejection touches nothing", async () => {
	const ctx = tempCtx();
	try {
		writeGoal(ctx);
		writeStaleLock(ctx, "g1.lock");
		const report = runRecoveryReport(ctx);
		assert.equal(report.staleLocks.length, 1);

		const result = await runRecoveryRepair(ctx, report, async () => false);
		assert.equal(result.confirmed, false);
		assert.deepEqual(result.applied, []);
		assert.equal(result.backupDir, null);
		assert.ok(fs.existsSync(path.join(ctx.cwd, GOALS_DIR, ".locks", "g1.lock")), "lock untouched");
	} finally {
		cleanup(ctx);
	}
});

test("recovery repair: confirmed repair backs up, removes stale locks, and refreshes the snapshot", async () => {
	const ctx = tempCtx();
	try {
		writeGoal(ctx);
		// Orphaned snapshot entry.
		readActiveGoalPool(ctx); // cold read writes the pool snapshot
		const snapshotPath = path.join(ctx.cwd, ".pi", ".goals-pool-snapshot.json");
		const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
		const orphanCount = snapshot.goals.length;
		snapshot.goals.push({ goalId: "gone", activePath: "active_goal_gone.md", latestStatus: "active" });
		fs.writeFileSync(snapshotPath, JSON.stringify(snapshot), "utf8");
		// A stale writer marker blocks new snapshots, but recovery still inspects this older one.
		writeStaleLock(ctx, "g1.lock");

		const report = runRecoveryReport(ctx);
		assert.equal(report.staleLocks.length, 1);
		assert.equal(report.orphanedSnapshotGoals.length, 1);

		const result = await runRecoveryRepair(ctx, report, async () => true);
		assert.equal(result.confirmed, true);
		assert.ok(result.backupDir && result.backupDir.startsWith(path.join(ctx.cwd, RECOVERY_BACKUP_DIR)), "backup dir under .recovery-backup");
		assert.ok(fs.existsSync(path.join(result.backupDir!, "lock-g1.lock")), "stale lock backed up");
		assert.ok(!fs.existsSync(path.join(ctx.cwd, GOALS_DIR, ".locks", "g1.lock")), "stale lock removed");
		assert.ok(fs.existsSync(path.join(result.backupDir!, "pool-snapshot.json")), "snapshot backed up before refresh");
		assert.equal(result.applied.length, 2);

		// The refreshed snapshot no longer contains the orphan.
		const refreshed = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
		assert.equal(refreshed.goals.length, orphanCount);
		assert.ok(!refreshed.goals.some((g: { goalId?: string }) => g.goalId === "gone"), "orphan dropped from the refreshed snapshot");

		// A follow-up report is healthy for the repaired classes.
		const after = runRecoveryReport(ctx);
		assert.equal(after.staleLocks.length, 0);
		assert.equal(after.orphanedSnapshotGoals.length, 0);
	} finally {
		cleanup(ctx);
	}
});

for (const condition of ["missing-generation", "in-flight-writer"] as const) test(`recovery refresh handles ${condition}`, async () => {
	const ctx = tempCtx();
	try {
		writeGoal(ctx);
		readActiveGoalPool(ctx);
		const snapshotPath = path.join(ctx.cwd, ".pi", ".goals-pool-snapshot.json");
		const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
		snapshot.goals.push({goalId: "gone", activePath: "active_goal_gone.md", latestStatus: "active"});
		fs.writeFileSync(snapshotPath, JSON.stringify(snapshot));
		if (condition === "missing-generation") fs.unlinkSync(path.join(ctx.cwd, ".pi", ".goal-pool-generation"));
		else fs.writeFileSync(path.join(ctx.cwd, ".pi", ".goal-pool-writer-fixture"), "active");
		const report = runRecoveryReport(ctx);
		assert.equal(report.orphanedSnapshotGoals.length, 1);
		const result = await runRecoveryRepair(ctx, report, async () => true);
		if (condition === "missing-generation") {
			assert.deepEqual(result.failures, []);
			assert.equal(result.applied.some(item => item.includes("refreshed pool snapshot")), true);
			assert.equal(runRecoveryReport(ctx).orphanedSnapshotGoals.length, 0);
		} else {
			assert.equal(result.applied.some(item => item.includes("refreshed pool snapshot")), false);
			assert.ok(result.failures.some(item => item.operation === "refresh_pool_snapshot" && item.stage === "refresh"));
			assert.equal(runRecoveryReport(ctx).orphanedSnapshotGoals.length, 1, "an active writer must defer refresh");
		}
	} finally {cleanup(ctx);}
});

test("recovery leaves a live owner's lock alone however old it is", async () => {
	const ctx = tempCtx();
	try {
		writeGoal(ctx);
		const lockPath = path.join(ctx.cwd, GOALS_DIR, ".locks", "g1.lock");
		fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date(Date.now() - 60 * 60_000).toISOString() }), "utf8");
		writeStaleLock(ctx, "g2.lock");
		const report = runRecoveryReport(ctx);
		assert.deepEqual(report.staleLocks.map((lock) => lock.fileName), ["g2.lock"], "age alone does not make a lock stale");
		// The g2 owner came back before the repair ran.
		fs.writeFileSync(path.join(ctx.cwd, GOALS_DIR, ".locks", "g2.lock"), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), "utf8");
		const result = await runRecoveryRepair(ctx, report, async () => true);
		assert.deepEqual(result.applied, [], "a lock that is no longer stale is not removed");
		assert.deepEqual(result.failures.map((failure) => `${failure.operation}/${failure.stage} ${failure.target}`), ["remove_stale_lock/validate g2.lock"]);
		assert.ok(fs.existsSync(lockPath));
		assert.ok(fs.existsSync(path.join(ctx.cwd, GOALS_DIR, ".locks", "g2.lock")));
	} finally {
		cleanup(ctx);
	}
});

test("recovery reports an abandoned ownership gate and never removes it", async () => {
	const ctx = tempCtx();
	try {
		writeGoal(ctx);
		writeStaleLock(ctx, "g1.lock.gate");
		const report = runRecoveryReport(ctx);
		assert.equal(report.healthy, false);
		assert.deepEqual(report.staleLocks, []);
		assert.deepEqual(report.abandonedGates.map((gate) => gate.fileName), ["g1.lock.gate"]);
		assert.match(formatRecoveryReport(report), /abandoned lock ownership gate[\s\S]*delete each gate by hand/);
		const result = await runRecoveryRepair(ctx, report, async () => true);
		assert.equal(result.confirmed, false, "there is nothing repair may do");
		assert.ok(fs.existsSync(path.join(ctx.cwd, GOALS_DIR, ".locks", "g1.lock.gate")));
	} finally {
		cleanup(ctx);
	}
});

function writeStrandedCompletion(ctx: GoalFileContext): { goal: GoalRecord; bytes: Buffer } {
	const goal = writeActiveGoalFile(ctx, { ...createGoal({ objective: "finished elsewhere", autoContinue: false, sisyphus: false }, Date.UTC(2026, 9, 1, 9, 0, 0)), status: "complete" });
	return { goal, bytes: fs.readFileSync(path.join(ctx.cwd, goal.activePath!)) };
}

function goalEvents(ctx: GoalFileContext, goalId: string): string[] {
	invalidateGoalLedgerCache();
	return readGoalLedger(ctx).events.filter((event) => "goalId" in event && event.goalId === goalId).map((event) => event.type);
}

for (const change of ["edit", "replace"] as const) test(`recovery refuses a confirmed completed record that changed (${change})`, async () => {
	const ctx = tempCtx();
	try {
		const {goal} = writeStrandedCompletion(ctx);
		const file = path.join(ctx.cwd, goal.activePath!);
		const report = runRecoveryReport(ctx);
		assert.equal(report.completedActiveGoals.length, 1);
		const changed = serializeGoalFile({...goal, objective: "Different content"});
		if (change === "edit") fs.writeFileSync(file, changed);
		else {fs.writeFileSync(file + ".new", changed); fs.renameSync(file + ".new", file);}
		const bytes = fs.readFileSync(file);
		const result = await runRecoveryRepair(ctx, report, async () => true);
		assert.ok(result.failures.some(failure => failure.operation === "archive_completed_goal" && failure.stage === "validate"));
		assert.deepEqual(fs.readFileSync(file), bytes);
		assert.equal(parseGoalFile(file)?.objective, "Different content");
	} finally {cleanup(ctx);}
});

test("a completed record stranded at an active path is archived with its ledger events", async () => {
	const ctx = tempCtx();
	try {
		const { goal, bytes } = writeStrandedCompletion(ctx);
		invalidateGoalPoolCache();
		assert.equal(readActiveGoalPool(ctx).has(goal.id), false, "the pool no longer shows a completed record");
		const report = runRecoveryReport(ctx);
		assert.deepEqual(report.completedActiveGoals.map(({goalId, activePath}) => ({goalId, activePath})), [{ goalId: goal.id, activePath: goal.activePath }]);
		assert.equal(report.healthy, false);
		assert.match(formatRecoveryReport(report), /completed goal record\(s\) still at active paths[\s\S]*repair` to archive stranded completions/);

		const result = await runRecoveryRepair(ctx, report, async () => true);
		assert.deepEqual(result.failures, []);
		assert.deepEqual(result.applied, [`archived recovered completed goal ${goal.id}`, `reconciled recovery ledger for ${goal.id}`]);
		assert.equal(fs.existsSync(path.join(ctx.cwd, goal.activePath!)), false, "the active name is gone");
		const archivedDir = path.join(ctx.cwd, GOALS_DIR, "archived");
		const archives = fs.readdirSync(archivedDir);
		assert.equal(archives.length, 1);
		const archived = parseGoalFile(path.join(archivedDir, archives[0]!))!;
		assert.equal(archived.id, goal.id);
		assert.equal(archived.status, "complete");
		assert.deepEqual(fs.readFileSync(path.join(result.backupDir!, `completed-${goal.id}.md`)), bytes, "the original record is kept in the backup");
		assert.deepEqual(goalEvents(ctx, goal.id), ["goal_completed", "goal_archived"]);
		assert.deepEqual(fs.readdirSync(path.join(ctx.cwd, RECOVERY_LEDGER_PENDING_DIR)), [], "the marker is removed once the ledger has both events");

		const after = runRecoveryReport(ctx);
		assert.deepEqual(after.completedActiveGoals, []);
		assert.deepEqual(after.pendingRecoveryLedger, []);
		const again = await runRecoveryRepair(ctx, after, async () => assert.fail("nothing is left to repair"));
		assert.equal(again.confirmed, false);
	} finally {
		cleanup(ctx);
	}
});

test("late usage does not invalidate an interrupted recovery marker", async () => {
	const ctx = tempCtx();
	const originalRename = fsDefault.renameSync;
	try {
		const {goal, bytes} = writeStrandedCompletion(ctx);
		const active = path.join(ctx.cwd, goal.activePath!);
		const olderPath = archivedPathForGoal(ctx, goal), olderFile = path.join(ctx.cwd, olderPath);
		const olderBytes = Buffer.from(serializeGoalFile({...goal, revision: (goal.revision ?? 0) + 1, activePath: undefined, archivedPath: olderPath}));
		fs.writeFileSync(olderFile, olderBytes);
		fsDefault.renameSync = ((from: fsDefault.PathLike, to: fsDefault.PathLike) => {
			if (String(from) === active) throw Object.assign(new Error("injected claim interruption"), {code: "EIO"});
			originalRename(from, to);
		}) as typeof fsDefault.renameSync;
		syncBuiltinESMExports();
		try {
			const first = await runRecoveryRepair(ctx, runRecoveryReport(ctx), async () => true);
			assert.ok(first.failures.some(failure => failure.operation === "archive_completed_goal"));
		} finally {fsDefault.renameSync = originalRename; syncBuiltinESMExports();}
		const pending = runRecoveryReport(ctx);
		assert.equal(pending.pendingRecoveryLedger.length, 1);
		assert.deepEqual(fs.readFileSync(active), bytes);
		const core = createGoalCore(createFakeHost(ctx).pi as never);
		core.state.goal = goal;
		assert.equal(core.goalService.chargeExternalUsage(ctx, 7, 0), null, "hold the debit until recovery is settled");
		assert.deepEqual(fs.readFileSync(active), bytes, "the marker's source bytes remain intact");
		// Clean shutdown resumes the already-confirmed claim itself; no second
		// manual repair is needed before the retained usage can be settled.
		await core.goalService.drainPendingUsageOnShutdown();
		const archived = parseGoalFile(path.join(ctx.cwd, pending.pendingRecoveryLedger[0]!.archivePath));
		assert.equal(archived?.usage.tokensUsed, 7, "late usage is billed exactly once to the archive");
		assert.deepEqual(fs.readFileSync(olderFile), olderBytes, "older same-owner archive is not billed");
	} finally {fsDefault.renameSync = originalRename; syncBuiltinESMExports(); cleanup(ctx);}
});

test("recovery records completion for a later incarnation with the same goal id", async () => {
	const ctx = tempCtx();
	try {
		const {goal} = writeStrandedCompletion(ctx);
		appendGoalEvent(ctx, {type: "goal_completed", goalId: goal.id, archivePath: ".pi/goals/archived/older.md", at: "2020-01-01T00:00:00.000Z"});
		const result = await runRecoveryRepair(ctx, runRecoveryReport(ctx), async () => true);
		assert.deepEqual(result.failures, []);
		invalidateGoalLedgerCache();
		const completed = readGoalLedger(ctx).events.filter(event => event.type === "goal_completed" && event.goalId === goal.id);
		assert.equal(completed.length, 2);
		assert.deepEqual(completed.map(event => event.type === "goal_completed" ? event.archivePath : undefined).includes(".pi/goals/archived/older.md"), true);
	} finally {cleanup(ctx);}
});

test("an older recovery marker does not block billing a successor with the same id", async () => {
	const ctx = tempCtx();
	const originalRename = fsDefault.renameSync;
	try {
		const {goal} = writeStrandedCompletion(ctx);
		const active = path.join(ctx.cwd, goal.activePath!);
		fsDefault.renameSync = ((from: fsDefault.PathLike, to: fsDefault.PathLike) => {
			if (String(from) === active) throw Object.assign(new Error("interrupted claim"), {code: "EIO"});
			originalRename(from, to);
		}) as typeof fsDefault.renameSync;
		syncBuiltinESMExports();
		try { await runRecoveryRepair(ctx, runRecoveryReport(ctx), async () => true); }
		finally {fsDefault.renameSync = originalRename; syncBuiltinESMExports();}
		const markerDir = path.join(ctx.cwd, RECOVERY_LEDGER_PENDING_DIR);
		const markerName = fs.readdirSync(markerDir)[0]!;
		const markerBytes = fs.readFileSync(path.join(markerDir, markerName));
		const successor = writeActiveGoalFile(ctx, {...goal, createdAt: "2030-01-01T00:00:00.000Z", status: "active", usage: {tokensUsed: 0, activeSeconds: 0}});
		const core = createGoalCore(createFakeHost(ctx).pi as never);
		core.state.goal = successor;
		assert.equal(core.goalService.chargeExternalUsage(ctx, 7, 0)?.usage.tokensUsed, 7);
		assert.equal(parseGoalFile(active)?.usage.tokensUsed, 7);
		assert.deepEqual(fs.readFileSync(path.join(markerDir, markerName)), markerBytes, "predecessor marker remains untouched");
		const pending = runRecoveryReport(ctx).pendingRecoveryLedger[0]!;
		core.goalService.retainExternalUsage(ctx, goal, 11, 0);
		await core.goalService.drainPendingUsageOnShutdown();
		assert.equal(parseGoalFile(path.join(ctx.cwd, pending.archivePath))?.usage.tokensUsed, 11);
		assert.equal(parseGoalFile(active)?.usage.tokensUsed, 7, "successor is untouched");
	} finally {fsDefault.renameSync = originalRename; syncBuiltinESMExports(); cleanup(ctx);}
});

for (const embedded of [undefined, ".pi/goals/active_goal_wrong.md"]) test(`recovery resumes a legacy completion with ${embedded ?? "missing"} embedded path`, async () => {
	const ctx = tempCtx(), originalLink = fsDefault.linkSync;
	try {
		const {goal} = writeStrandedCompletion(ctx);
		const file = path.join(ctx.cwd, goal.activePath!);
		const otherPath = ".pi/goals/active_goal_wrong.md", otherFile = path.join(ctx.cwd, otherPath);
		const other = {...createGoal({objective: "Other owner", autoContinue: false, sisyphus: false}), activePath: otherPath};
		fs.writeFileSync(otherFile, serializeGoalFile(other));
		const otherBytes = fs.readFileSync(otherFile);
		fs.writeFileSync(file, serializeGoalFile({...goal, activePath: embedded, createdAt: undefined} as unknown as GoalRecord));
		fsDefault.linkSync = ((from: fsDefault.PathLike, to: fsDefault.PathLike) => {
			if (String(to).includes("/archived/")) throw new Error("injected archive failure");
			originalLink(from, to);
		}) as typeof fsDefault.linkSync;
		syncBuiltinESMExports();
		const report = runRecoveryReport(ctx);
		const first = await runRecoveryRepair(ctx, report, async () => true);
		assert.ok(first.failures.some(failure => failure.operation === "archive_completed_goal" && failure.stage === "archive"));
		fsDefault.linkSync = originalLink; syncBuiltinESMExports();
		const pending = runRecoveryReport(ctx);
		assert.equal(pending.pendingRecoveryLedger.length, 1);
		assert.equal(pending.pendingRecoveryLedger[0]!.activePath, goal.activePath);
		const second = await runRecoveryRepair(ctx, pending, async () => true);
		assert.deepEqual(second.failures, []);
		assert.equal(parseGoalFile(path.join(ctx.cwd, pending.pendingRecoveryLedger[0]!.archivePath))?.id, goal.id);
		assert.deepEqual(fs.readFileSync(otherFile), otherBytes);
	} finally {fsDefault.linkSync = originalLink; syncBuiltinESMExports(); cleanup(ctx);}
});

test("recovery preserves a previously published archive and completes at a qualified path", async () => {
	const ctx = tempCtx();
	try {
		const {goal} = writeStrandedCompletion(ctx);
		const preferred = path.join(ctx.cwd, archivedPathForGoal(ctx, goal));
		const existing = Buffer.from(serializeGoalFile({...goal, revision: (goal.revision ?? 0) + 1, activePath: undefined, archivedPath: archivedPathForGoal(ctx, goal)}));
		fs.writeFileSync(preferred, existing);
		const result = await runRecoveryRepair(ctx, runRecoveryReport(ctx), async () => true);
		assert.deepEqual(result.failures, []);
		assert.deepEqual(fs.readFileSync(preferred), existing);
		assert.equal(fs.existsSync(path.join(ctx.cwd, goal.activePath!)), false);
		const archives = fs.readdirSync(path.dirname(preferred)).filter(name => name.includes("_recovery_"));
		assert.equal(archives.length, 1);
		assert.equal(parseGoalFile(path.join(path.dirname(preferred), archives[0]!))?.id, goal.id);
		const recoveredPath = `.pi/goals/archived/${archives[0]}`;
		assert.deepEqual(goalEvents(ctx, goal.id), ["goal_completed", "goal_archived"]);
		const successorPath = ".pi/goals/archived/goal_20300101000000_successor.md";
		const successorBytes = Buffer.from(serializeGoalFile({...goal, createdAt: "2030-01-01T00:00:00.000Z", activePath: undefined, archivedPath: successorPath}));
		fs.writeFileSync(path.join(ctx.cwd, successorPath), successorBytes);
		appendGoalEvent(ctx, {type: "goal_completed", goalId: goal.id, archivePath: successorPath, at: "2030-01-01T00:00:00.000Z"});
		appendGoalEvent(ctx, {type: "goal_archived", goalId: goal.id, archivePath: successorPath, at: "2030-01-01T00:00:00.000Z"});
		const core = createGoalCore(createFakeHost(ctx).pi as never);
		core.goalService.retainExternalUsage(ctx, goal, 7, 0);
		await core.goalService.drainPendingUsageOnShutdown();
		assert.equal(parseGoalFile(path.join(ctx.cwd, recoveredPath))?.usage.tokensUsed, 7);
		assert.deepEqual(fs.readFileSync(preferred), existing);
		assert.deepEqual(fs.readFileSync(path.join(ctx.cwd, successorPath)), successorBytes);
	} finally {cleanup(ctx);}
});

test("a pending marker fences normal archival until recovery can finish", async () => {
	const ctx = tempCtx(), originalLink = fsDefault.linkSync;
	try {
		const {goal, bytes} = writeStrandedCompletion(ctx);
		const file = path.join(ctx.cwd, goal.activePath!);
		fsDefault.linkSync = ((from: fsDefault.PathLike, to: fsDefault.PathLike) => {
			if (String(to).includes("/completed-")) throw new Error("injected backup failure");
			originalLink(from, to);
		}) as typeof fsDefault.linkSync;
		syncBuiltinESMExports();
		const first = await runRecoveryRepair(ctx, runRecoveryReport(ctx), async () => true);
		assert.ok(first.failures.some(failure => failure.operation === "archive_completed_goal" && failure.stage === "backup"));
		fsDefault.linkSync = originalLink; syncBuiltinESMExports();
		const core = createGoalCore(createFakeHost(ctx).pi as never);
		core.state.goal = goal;
		assert.throws(() => core.goalService.apply(ctx, {reconcile: false, archive: true, mutate: current => current}), /pending recovery claim/);
		assert.deepEqual(fs.readFileSync(file), bytes);
		const result = await runRecoveryRepair(ctx, runRecoveryReport(ctx), async () => true);
		assert.deepEqual(result.failures, []);
		assert.equal(fs.existsSync(file), false);
	} finally {fsDefault.linkSync = originalLink; syncBuiltinESMExports(); cleanup(ctx);}
});

test("marker-only recovery reuses the frozen time for a record without updatedAt", async () => {
	const ctx = tempCtx(), originalLink = fsDefault.linkSync;
	try {
		const {goal} = writeStrandedCompletion(ctx);
		const file = path.join(ctx.cwd, goal.activePath!);
		fs.writeFileSync(file, serializeGoalFile({...goal, createdAt: undefined, updatedAt: undefined} as unknown as GoalRecord));
		fsDefault.linkSync = ((from: fsDefault.PathLike, to: fsDefault.PathLike) => {
			if (String(to).includes("/completed-")) throw new Error("injected backup failure");
			originalLink(from, to);
		}) as typeof fsDefault.linkSync;
		syncBuiltinESMExports();
		const first = await runRecoveryRepair(ctx, runRecoveryReport(ctx), async () => true);
		assert.ok(first.failures.some(failure => failure.operation === "archive_completed_goal" && failure.stage === "backup"));
		fsDefault.linkSync = originalLink; syncBuiltinESMExports();
		await new Promise(resolve => setTimeout(resolve, 5));
		const pending = runRecoveryReport(ctx);
		const identity = pending.pendingRecoveryLedger[0]!.createdAt;
		const worker = fileURLToPath(new URL("./support/recovery-marker-worker.mjs", import.meta.url));
		const result = JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", worker, ctx.cwd], {encoding: "utf8", timeout: 10000}).trim());
		assert.deepEqual(result.failures, []);
		assert.equal(parseGoalFile(path.join(ctx.cwd, pending.pendingRecoveryLedger[0]!.archivePath))?.createdAt, identity);
		assert.deepEqual(goalEvents(ctx, goal.id), ["goal_completed", "goal_archived"]);
		assert.equal(fs.existsSync(file), false);
	} finally {fsDefault.linkSync = originalLink; syncBuiltinESMExports(); cleanup(ctx);}
});

test("recovery retries a transient lock release before ledger backfill", async () => {
	const ctx = tempCtx();
	const originalRename = fsDefault.renameSync, originalLink = fsDefault.linkSync;
	let failRelease = false, injected = false;
	try {
		const {goal} = writeStrandedCompletion(ctx);
		fsDefault.renameSync = ((from: fsDefault.PathLike, to: fsDefault.PathLike) => {
			if (failRelease && String(from).endsWith(".lock")) {injected = true; throw new Error("injected recovery release failure");}
			originalRename(from, to);
		}) as typeof fsDefault.renameSync;
		fsDefault.linkSync = ((from: fsDefault.PathLike, to: fsDefault.PathLike) => {
			originalLink(from, to);
			if (String(to).includes("/archived/") && String(to).endsWith(".md")) failRelease = true;
		}) as typeof fsDefault.linkSync;
		syncBuiltinESMExports();
		const pending = runRecoveryRepair(ctx, runRecoveryReport(ctx), async () => true);
		setTimeout(() => {failRelease = false;}, 100);
		const result = await pending;
		assert.equal(injected, true);
		assert.ok(result.failures.some(failure => failure.operation === "archive_completed_goal" && failure.stage === "release"));
		assert.deepEqual(goalEvents(ctx, goal.id), ["goal_completed", "goal_archived"]);
		assert.deepEqual(runRecoveryReport(ctx).pendingRecoveryLedger, []);
	} finally {fsDefault.renameSync = originalRename; fsDefault.linkSync = originalLink; syncBuiltinESMExports(); cleanup(ctx);}
});

test("an interrupted legacy completion claim resumes with the same creation identity", async () => {
	const ctx = tempCtx(), originalLink = fsDefault.linkSync;
	try {
		const {goal} = writeStrandedCompletion(ctx);
		const active = path.join(ctx.cwd, goal.activePath!);
		const text = fs.readFileSync(active, "utf8");
		const legacy = text.replace(/^\s*"createdAt": "[^"]+",?\n/m, "");
		assert.notEqual(legacy, text);
		fs.writeFileSync(active, legacy);
		fsDefault.linkSync = ((from: fsDefault.PathLike, to: fsDefault.PathLike) => {
			if (String(to).includes("/archived/")) throw new Error("injected archive failure");
			originalLink(from, to);
		}) as typeof fsDefault.linkSync;
		syncBuiltinESMExports();
		const first = await runRecoveryRepair(ctx, runRecoveryReport(ctx), async () => true);
		assert.ok(first.failures.some(failure => failure.operation === "archive_completed_goal" && failure.stage === "archive"));
		fsDefault.linkSync = originalLink; syncBuiltinESMExports();
		const pending = runRecoveryReport(ctx);
		assert.equal(pending.pendingRecoveryLedger.length, 1);
		const identity = pending.pendingRecoveryLedger[0]!.createdAt;
		assert.ok(identity);
		const second = await runRecoveryRepair(ctx, pending, async () => true);
		assert.deepEqual(second.failures, []);
		const archive = parseGoalFile(path.join(ctx.cwd, pending.pendingRecoveryLedger[0]!.archivePath));
		assert.equal(archive?.createdAt, identity);
		assert.deepEqual(goalEvents(ctx, goal.id), ["goal_completed", "goal_archived"]);
	} finally {fsDefault.linkSync = originalLink; syncBuiltinESMExports(); cleanup(ctx);}
});

test("a ledger backfill that fails is reported and finished by a later repair", async () => {
	const ctx = tempCtx();
	try {
		const { goal } = writeStrandedCompletion(ctx);
		// A directory at the ledger's append-lock path makes every append fail
		// while the ledger itself stays readable.
		const appendLock = path.join(path.dirname(goalLedgerPath(ctx)), ".goal-events.lock.sqlite");
		fs.mkdirSync(appendLock);
		const first = await runRecoveryRepair(ctx, runRecoveryReport(ctx), async () => true);
		assert.deepEqual(first.applied, [`archived recovered completed goal ${goal.id}`]);
		assert.deepEqual(first.failures.map((failure) => `${failure.operation}/${failure.stage} ${failure.target}`), [`append_recovery_ledger/append ${goal.id}`]);
		const pending = runRecoveryReport(ctx);
		assert.deepEqual(pending.completedActiveGoals, [], "the completion was archived");
		assert.deepEqual(pending.pendingRecoveryLedger.map((entry) => entry.goalId), [goal.id], "the missing ledger events stay visible");
		assert.match(formatRecoveryReport(pending), /pending recovery-ledger backfill/);

		fs.rmdirSync(appendLock);
		const second = await runRecoveryRepair(ctx, pending, async () => true);
		assert.deepEqual(second.failures, []);
		assert.deepEqual(second.applied, [`reconciled recovery ledger for ${goal.id}`]);
		assert.deepEqual(goalEvents(ctx, goal.id), ["goal_completed", "goal_archived"]);
		assert.equal(runRecoveryReport(ctx).healthy, true);
	} finally {
		cleanup(ctx);
	}
});

test("recovery report: never appends ledger events or rewrites goal files", () => {
	const ctx = tempCtx();
	try {
		writeGoal(ctx);
		const ledgerBefore = readGoalLedger({ cwd: ctx.cwd }).events.length;
		runRecoveryReport(ctx);
		runRecoveryReport(ctx);
		assert.equal(readGoalLedger({ cwd: ctx.cwd }).events.length, ledgerBefore, "report is read-only for the ledger");
		assert.equal(fs.readdirSync(path.join(ctx.cwd, GOALS_DIR)).filter((n) => n.startsWith("active_goal_")).length, 1);
	} finally {
		cleanup(ctx);
	}
});
