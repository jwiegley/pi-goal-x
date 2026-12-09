/**
 * Unit tests for GoalService — the sole goal mutation boundary.
 *
 * Verifies the ordered pipeline from TECH.md Stage 1:
 *   1. reconcile → 2. expected id / focus revision check → 3. mutate on clone
 *   → 4. active-file write → 5. ledger append → 6. memory commit → 7. effects
 */

import fsDefault from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { GoalService, type GoalServiceRef } from "../extensions/goal-service.ts";
import { cloneGoal, createGoal, type GoalRecord } from "../extensions/goal-record.ts";
import { writeActiveGoalFile, parseGoalFile, serializeGoalFile } from "../extensions/storage/goal-files.ts";
import { goalLedgerPath } from "../extensions/goal-ledger.ts";
import { acquireGoalLock } from "../extensions/storage/goal-lock.ts";

// ── Fake ref: in-memory pool + focus mirroring the extension's closure state ─

interface HookLog {
	goalLost: string[];
	reconciled: string[];
	focusChanges: Array<{ from: string | null; to: string | null }>;
	diagnostics: Array<{ source: string; eventType?: string; message: string }>;
}

function makeRef(goal: GoalRecord): { ref: GoalServiceRef; log: HookLog } {
	let pool = new Map<string, GoalRecord>([[goal.id, goal]]);
	let focusedId: string | null = goal.id;
	let revision = 0;
	const log: HookLog = { goalLost: [], reconciled: [], focusChanges: [], diagnostics: [] };
	const ref: GoalServiceRef = {
		getFocused: () => (focusedId ? pool.get(focusedId) ?? null : null),
		setFocused: (next) => {
			if (next) {
				pool.set(next.id, next);
				focusedId = next.id;
				return;
			}
			if (focusedId) pool.delete(focusedId);
			focusedId = null;
		},
		getPool: () => pool,
		replacePool: (next) => {
			pool = next;
		},
		getFocusedGoalId: () => focusedId,
		assignFocusedGoalId: (id) => {
			if (focusedId !== id) {
				revision += 1;
				focusedId = id;
			}
		},
		focusToken: (goalId) => ({ goalId, revision }),
		isTokenCurrent: (token) => focusedId === token.goalId && revision === token.revision,
		appendFocusEntry: () => {},
		onFocusedGoalLost: (lostGoalId) => {
			log.goalLost.push(lostGoalId ?? "");
		},
		onReconciled: (g) => {
			log.reconciled.push(g.id);
		},
		onFocusChanged: (from, to) => {
			log.focusChanges.push({ from, to });
		},
		onDiagnostic: (diagnostic) => {
			log.diagnostics.push({ source: diagnostic.source, eventType: diagnostic.eventType, message: diagnostic.message });
		},
	};
	return { ref, log };
}

function fixture() {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-service-"));
	mkdirSync(path.join(cwd, ".pi", "goals", "archived"), { recursive: true });
	const goal = createGoal({
		objective: "=== Goal ===\nObjective: Service test",
		autoContinue: true,
		sisyphus: false,
	}, Date.UTC(2026, 7, 1, 9, 0, 0));
	const written = writeActiveGoalFile({ cwd }, goal);
	const { ref, log } = makeRef(written);
	const service = new GoalService(ref);
	const cleanup = () => {
		try { rmSync(cwd, { recursive: true, force: true }); } catch {}
	};
	return { cwd, written, ref, log, service, cleanup };
}

function activeFiles(cwd: string): string[] {
	try {
		return readdirNames(path.join(cwd, ".pi", "goals")).filter((n) => n.startsWith("active_goal_"));
	} catch {
		return [];
	}
}

for (const failure of ["edited", "replaced", "locked", "save failed"] as const) it(`refuses selected legacy write when ${failure}`, async t => {
	const fs = (await import("node:fs")).default;
	const {syncBuiltinESMExports} = await import("node:module");
	const {parseGoalFileChecked} = await import("../extensions/storage/goal-files.ts");
	const f = fixture(), rename = fs.renameSync;
	try {
		const file = path.join(f.cwd, f.written.activePath!);
		const contents = JSON.stringify({...f.written, createdAt: undefined});
		writeFileSync(file, contents);
		t.mock.timers.enable({apis: ["Date"], now: Date.UTC(2030, 0, 1)});
		const shown = parseGoalFileChecked(f, file)!;
		if (failure === "edited") writeFileSync(file, contents + "\n");
		if (failure === "replaced") {
			writeFileSync(file + ".new", contents);
			rename(file + ".new", file);
		}
		const before = readFileSync(file);
		let attempts = 0, calls = 0;
		if (failure === "save failed") {
			fs.renameSync = (from, to) => {
				if (String(to) !== file) return rename(from, to);
				attempts++;
				throw Object.assign(new Error("fixture: identity publication failed"), {code: "EIO"});
			};
			syncBuiltinESMExports();
		}
		const lock = failure === "locked" ? acquireGoalLock(f, shown.id) : null;
		try {
			assert.equal(f.service.writeSelected(f, shown, fresh => {calls++; return fresh;}), null);
			assert.equal(calls, 0);
			assert.equal(attempts, failure === "save failed" ? 1 : 0);
			assert.deepEqual(readFileSync(file), before);
		} finally {lock?.release();}
	} finally {fs.renameSync = rename; syncBuiltinESMExports(); f.cleanup();}
});

it("persists selected legacy identity before the writeSelected callback", async t => {
	const f = fixture();
	try {
		const {parseGoalFileChecked} = await import("../extensions/storage/goal-files.ts");
		const file = path.join(f.cwd, f.written.activePath!);
		const contents = JSON.stringify({...f.written, createdAt: undefined});
		writeFileSync(file, contents);
		t.mock.timers.enable({apis: ["Date"], now: Date.UTC(2030, 0, 1)});
		const shown = parseGoalFileChecked(f, file)!;
		assert.equal(readFileSync(file, "utf8"), contents);
		let calls = 0;
		const saved = f.service.writeSelected(f, shown, fresh => {
			calls++;
			assert.equal(JSON.parse(readFileSync(file, "utf8")).createdAt, shown.createdAt,
				"missing permanent identity at selected callback entry");
			return {...fresh, status: "paused"};
		});
		assert.equal(calls, 1);
		assert.equal(saved?.createdAt, shown.createdAt);
		assert.equal(parseGoalFileChecked(f, file)?.status, "paused");
	} finally {f.cleanup();}
});

for (const buffered of [false, true]) it(`persists legacy identity before entering the mutation callback (buffered: ${buffered})`, async t => {
	const f = fixture();
	try {
		const {parseGoalFileChecked} = await import("../extensions/storage/goal-files.ts");
		const file = path.join(f.cwd, f.written.activePath!);
		const contents = JSON.stringify({...f.written, createdAt: undefined});
		writeFileSync(file, contents);
		// Two identical parse-time fallback timestamps must not count as admission.
		t.mock.timers.enable({apis: ["Date"], now: Date.UTC(2030, 0, 1)});
		f.ref.setFocused(parseGoalFileChecked(f, file)!);
		assert.equal(readFileSync(file, "utf8"), contents, "selection is read-only");
		if (buffered) f.service.beginTurn(f, f.written.id);
		let calls = 0;
		const result = f.service.apply(f, {reconcile: false, mutate: goal => {
			calls++;
			const raw = readFileSync(file, "utf8");
			assert.ok(raw.includes('"createdAt"'), "missing permanent identity on disk at callback entry");
			assert.equal(parseGoalFileChecked(f, file)?.createdAt, goal.createdAt);
			return {...goal, objective: "Work after admission"};
		}});
		assert.equal(result.ok, true);
		assert.equal(calls, 1);
	} finally {f.cleanup();}
});

for (const reconcile of [false, true]) for (const change of ["edit", "replace", "locked"] as const) it(`refuses buffered legacy work after ${change} without staging or changing disk (reconcile: ${reconcile})`, async () => {
	const f = fixture();
	try {
		const {parseGoalFileChecked} = await import("../extensions/storage/goal-files.ts");
		const file = path.join(f.cwd, f.written.activePath!);
		const contents = JSON.stringify({...f.written, createdAt: undefined});
		writeFileSync(file, contents);
		const shown = parseGoalFileChecked(f, file)!;
		f.ref.setFocused(shown);
		f.service.beginTurn(f, shown.id);
		if (change === "edit") writeFileSync(file, contents + "\n");
		if (change === "replace") {
			writeFileSync(file + ".new", contents);
			(await import("node:fs")).renameSync(file + ".new", file);
		}
		const before = readFileSync(file);
		const lock = change === "locked" ? acquireGoalLock(f, shown.id) : null;
		let calls = 0;
		try {
			const result = f.service.apply(f, {reconcile, mutate: goal => {calls++; return goal;}});
			assert.equal(result.ok, false);
			assert.equal(calls, 0);
		} finally {lock?.release();}
		assert.equal(f.service.flushTurn(f), null);
		assert.deepEqual(readFileSync(file), before);
	} finally {f.cleanup();}
});

for (const buffered of [false, true]) it(`refuses work when legacy identity publication fails (buffered: ${buffered})`, async () => {
	const fs = (await import("node:fs")).default;
	const {syncBuiltinESMExports} = await import("node:module");
	const {parseGoalFileChecked} = await import("../extensions/storage/goal-files.ts");
	const f = fixture(), rename = fs.renameSync;
	try {
		const file = path.join(f.cwd, f.written.activePath!);
		const contents = JSON.stringify({...f.written, createdAt: undefined});
		writeFileSync(file, contents);
		const shown = parseGoalFileChecked(f, file)!;
		f.ref.setFocused(shown);
		if (buffered) f.service.beginTurn(f, shown.id);
		let failures = 0, calls = 0;
		fs.renameSync = (from, to) => {
			if (String(to) !== file) return rename(from, to);
			failures++;
			throw Object.assign(new Error("fixture: identity publication failed"), {code: "EIO"});
		};
		syncBuiltinESMExports();
		const result = f.service.apply(f, {mutate: goal => {calls++; return goal;}});
		assert.equal(failures, 1, "fault reached goal publication");
		assert.equal(result.ok, false);
		assert.equal(calls, 0);
		assert.equal(f.service.flushTurn(f), null);
		assert.equal(readFileSync(file, "utf8"), contents);
	} finally {fs.renameSync = rename; syncBuiltinESMExports(); f.cleanup();}
});

it("keeps legacy creation identity through fresh reads, a locked mutation and reload", async t => {
	const f = fixture();
	try {
		const {parseGoalFileChecked} = await import("../extensions/storage/goal-files.ts");
		const file = path.join(f.cwd, f.written.activePath!);
		const legacy = {...f.written, createdAt: undefined};
		writeFileSync(file, JSON.stringify(legacy));
		t.mock.timers.enable({apis: ["Date"], now: Date.UTC(2030, 0, 1)});
		const shown = parseGoalFileChecked(f, file)!;
		t.mock.timers.tick(1000);
		const reloaded = parseGoalFileChecked(f, file)!;
		assert.equal(reloaded.createdAt, shown.createdAt, "unchanged legacy file must keep its ownership across reads");
		f.ref.setFocused(shown);
		const result = f.service.apply(f, {reconcile: false, mutate: goal => ({...goal, objective: "Updated legacy goal"})});
		assert.equal(result.ok, true, "locked mutation must accept original legacy owner");
		t.mock.timers.tick(1000);
		const saved = parseGoalFileChecked(f, file)!;
		assert.equal(saved.createdAt, shown.createdAt);
		assert.equal(saved.objective, "Updated legacy goal");
	} finally {f.cleanup();}
});

it("clean shutdown retries a lock stranded after a committed write", async () => {
	const f = fixture();
	const originalRename = fsDefault.renameSync, originalFsync = fsDefault.fsyncSync;
	let fail = false;
	try {
		f.service.beginTurn(f, f.written.id);
		assert.equal(f.service.apply(f, {mutate: goal => ({...goal, objective: "Committed despite failure"})}).ok, true);
		fsDefault.renameSync = ((from: fsDefault.PathLike, to: fsDefault.PathLike) => {
			originalRename(from, to);
			if (String(to).endsWith(".md")) fail = true;
		}) as typeof fsDefault.renameSync;
		fsDefault.fsyncSync = fd => {if (fail) throw new Error("injected generation failure"); originalFsync(fd);};
		syncBuiltinESMExports();
		const result = f.service.flushTurn(f);
		assert.equal(result?.objective, "Committed despite failure");
		assert.equal(parseGoalFile(path.join(f.cwd, result!.activePath!))?.objective, "Committed despite failure");
		assert.ok(f.log.diagnostics.some(item => item.source === "lock"));
	} finally {fsDefault.renameSync = originalRename; fsDefault.fsyncSync = originalFsync; syncBuiltinESMExports();}
	try {
		await f.service.drainPendingUsageOnShutdown();
		const lock = acquireGoalLock(f, f.written.id, {attempts: 1});
		lock.release();
	} finally {f.cleanup();}
});

it("task update retries a release failure before the next update", () => {
	const f = fixture();
	const originalRename = fsDefault.renameSync;
	let failRelease = false;
	try {
		const seeded = f.service.apply(f, {reconcile: false, mutate: goal => ({...goal, taskList: {
			tasks: [{id: "t1", title: "One", status: "pending"}, {id: "t2", title: "Two", status: "pending"}],
			blockCompletion: false, proposedAt: "2026-01-01",
		}})});
		assert.ok(seeded.ok);
		fsDefault.renameSync = ((from: fsDefault.PathLike, to: fsDefault.PathLike) => {
			if (failRelease && String(from).endsWith(".lock")) throw new Error("injected lock release failure");
			originalRename(from, to);
			if (String(to).endsWith(".md")) failRelease = true;
		}) as typeof fsDefault.renameSync;
		syncBuiltinESMExports();
		const first = f.service.updateTask(f, {taskId: "t1", update: task => ({...task, status: "complete"})});
		assert.equal(first.ok, true, "committed task must not be reported as failed");
		assert.ok(f.log.diagnostics.some(item => item.source === "lock"));
	} finally {fsDefault.renameSync = originalRename; syncBuiltinESMExports();}
	try {
		const second = f.service.updateTask(f, {taskId: "t2", update: task => ({...task, status: "complete"})});
		assert.equal(second.ok, true, "retry releases the retained lock before acquisition");
		const disk = parseGoalFile(path.join(f.cwd, f.written.activePath!))!;
		assert.deepEqual(disk.taskList?.tasks.map(task => task.status), ["complete", "complete"]);
	} finally {f.cleanup();}
});

it("no-op persist after flush preserves external edits and later saves local usage", () => {
	const f = fixture();
	try {
		f.service.beginTurn(f, f.written.id);
		assert.equal(f.service.apply(f, {mutate: goal => ({...goal, objective: "Flushed"})}).ok, true);
		const flushed = f.service.flushTurn(f);
		assert.ok(flushed);
		const file = path.join(f.cwd, flushed.activePath!);
		writeFileSync(file, serializeGoalFile({...flushed, objective: "External edit", revision: (flushed.revision ?? 0) + 1}));
		f.service.persist(f);
		assert.equal(parseGoalFile(file)?.objective, "External edit");
		f.ref.setFocused({...flushed, usage: {...flushed.usage, tokensUsed: flushed.usage.tokensUsed + 7}});
		f.service.persist(f);
		const disk = parseGoalFile(file)!;
		assert.equal(disk.objective, "External edit");
		assert.equal(disk.usage.tokensUsed, flushed.usage.tokensUsed + 7);
	} finally {f.cleanup();}
});

it("keeps an old locked buffer when focus changes, then flushes without stealing focus", () => {
	const f = fixture();
	try {
		f.service.beginTurn(f, f.written.id);
		assert.equal(f.service.apply(f, {mutate: goal => ({...goal, objective: "Buffered old-goal work"})}).ok, true);
		const other = writeActiveGoalFile(f, createGoal({objective: "Other goal", autoContinue: false, sisyphus: false}));
		f.ref.setFocused(other);
		const lock = acquireGoalLock(f, f.written.id);
		try {
			const result = f.service.apply(f, {reconcile: false, mutate: goal => ({...goal, objective: "Should wait"})});
			assert.equal(result.ok, false);
			assert.equal(f.service.isTurnBuffered(), true);
		} finally {lock.release();}
		f.service.flushTurn(f);
		assert.equal(f.ref.getFocusedGoalId(), other.id);
		assert.equal(parseGoalFile(path.join(f.cwd, f.written.activePath!))!.objective, "Buffered old-goal work");
		assert.equal(parseGoalFile(path.join(f.cwd, other.activePath!))!.objective, "Other goal");
	} finally {f.cleanup();}
});

function readdirNames(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

function ledgerEvents(cwd: string): unknown[] {
	try {
		const raw = readFileSync(goalLedgerPath({ cwd }), "utf8");
		return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line) as unknown);
	} catch {
		return [];
	}
}

describe("GoalService mutation pipeline", () => {
	it("apply writes the file, appends the ledger, then commits memory", () => {
		const f = fixture();
		try {
			const result = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				mutate: (g) => ({ ...g, objective: "=== Goal ===\nObjective: Mutated" }),
				ledger: [{ type: "goal_paused", goalId: f.written.id, reason: "test", status: "paused", at: new Date().toISOString() }],
			});
			assert.ok(result.ok, "apply should succeed");
			if (!result.ok) return;

			// 4. file write landed
			const active = activeFiles(f.cwd);
			assert.equal(active.length, 1, "one active goal file should exist");
			const parsed = parseGoalFile(path.join(f.cwd, ".pi", "goals", active[0]!));
			assert.ok(parsed, "written file must parse");
			assert.ok(parsed.objective.includes("Mutated"), "file must contain the mutated objective");

			// 5. ledger append landed
			const events = ledgerEvents(f.cwd);
			assert.equal(events.length, 1, "one ledger event should exist");
			assert.equal((events[0] as { type: string }).type, "goal_paused");

			// 6. memory commit landed
			const focused = f.ref.getFocused();
			assert.ok(focused, "focused goal must exist");
			assert.ok(focused.objective.includes("Mutated"), "memory goal must reflect the mutation");
		} finally {
			f.cleanup();
		}
	});

	it("ledger factory failure does not roll back the write or the memory commit", () => {
		const f = fixture();
		try {
			const result = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				mutate: (g) => ({ ...g, objective: "=== Goal ===\nObjective: Ledger-broken" }),
				ledger: () => {
					throw new Error("ledger boom");
				},
			});
			assert.ok(result.ok, "apply must still succeed when the ledger factory throws");
			assert.ok(f.ref.getFocused()?.objective.includes("Ledger-broken"), "memory must be committed");
			assert.deepEqual(
				f.log.diagnostics.map((d) => [d.source, d.message]),
				[["ledger", "Ledger spec error during goal mutation: Error: ledger boom"]],
				"the lost ledger events must be reported",
			);
		} finally {
			f.cleanup();
		}
	});

	it("ledger factory failure inside a buffered turn is reported", () => {
		const f = fixture();
		try {
			f.service.beginTurn(f, f.written.id);
			const result = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				mutate: (g) => ({ ...g, objective: "=== Goal ===\nObjective: Buffered ledger-broken" }),
				ledger: () => {
					throw new Error("buffered ledger boom");
				},
			});
			assert.ok(result.ok, "the buffered mutation still applies");
			assert.deepEqual(
				f.log.diagnostics.map((d) => [d.source, d.message]),
				[["ledger", "Ledger spec error during goal mutation: Error: buffered ledger boom"]],
			);
			f.service.flushTurn(f);
			assert.ok(parseGoalFile(path.join(f.cwd, f.written.activePath!))!.objective.includes("Buffered ledger-broken"));
		} finally {
			f.cleanup();
		}
	});

	it("batches multiple ledger events from one mutation", () => {
		const f = fixture();
		try {
			const at = new Date().toISOString();
			const result = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				mutate: (g) => ({ ...g, status: "paused" as const, autoContinue: false }),
				ledger: [
					{ type: "goal_paused", goalId: f.written.id, reason: "first", status: "paused", at },
					{ type: "goal_resumed", goalId: f.written.id, reason: "second", at },
				],
			});
			assert.ok(result.ok, "mutation must succeed");
			const events = ledgerEvents(f.cwd) as Array<{ type: string }>;
			assert.deepEqual(events.map((event) => event.type), ["goal_paused", "goal_resumed"]);
		} finally {
			f.cleanup();
		}
	});

	it("preserves a buffered turn when the lock is temporarily contended", () => {
		const f = fixture();
		try {
			f.service.beginTurn({ cwd: f.cwd }, f.written.id);
			const result = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				mutate: (g) => ({ ...g, objective: "=== Goal ===\nObjective: Retried flush" }),
			});
			assert.ok(result.ok, "in-turn mutation should be buffered");
			const lock = acquireGoalLock({ cwd: f.cwd }, f.written.id);
			try {
				assert.equal(f.service.flushTurn({ cwd: f.cwd }), null, "contended flush should defer");
				assert.equal(f.service.isTurnBuffered(), true, "deferred transaction must remain buffered");
			} finally {
				lock.release();
			}
			const flushed = f.service.flushTurn({ cwd: f.cwd });
			assert.ok(flushed, "the buffered transaction should flush after contention clears");
			assert.ok(parseGoalFile(path.join(f.cwd, ".pi", "goals", activeFiles(f.cwd)[0]!))?.objective.includes("Retried flush"));
			assert.equal(f.service.isTurnBuffered(), false);
		} finally {
			f.cleanup();
		}
	});

	it("expected goal id mismatch rejects without writing or appending", () => {
		const f = fixture();
		try {
			const before = serializeGoalFile(f.written);
			const result = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				expectedGoalId: "some-other-goal",
				mutate: (g) => ({ ...g, objective: "=== Goal ===\nObjective: Nope" }),
				ledger: [{ type: "goal_paused", goalId: f.written.id, reason: "x", status: "paused", at: new Date().toISOString() }],
			});
			assert.equal(result.ok, false, "expected id mismatch must reject");
			const active = activeFiles(f.cwd);
			assert.equal(active.length, 1);
			const after = readFileSync(path.join(f.cwd, ".pi", "goals", active[0]!), "utf8");
			assert.equal(after, before, "file must be unchanged");
			assert.equal(ledgerEvents(f.cwd).length, 0, "no ledger event appended");
		} finally {
			f.cleanup();
		}
	});

	it("stale focus revision rejects without writing", () => {
		const f = fixture();
		try {
			const token = f.ref.focusToken(f.written.id);
			// Simulate a focus change that bumps the revision.
			f.ref.assignFocusedGoalId(null);
			f.ref.assignFocusedGoalId(f.written.id);
			const result = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				focusToken: token,
				mutate: (g) => ({ ...g, objective: "=== Goal ===\nObjective: Stale" }),
			});
			assert.equal(result.ok, false, "stale focus token must reject");
			const focused = f.ref.getFocused();
			assert.ok(focused && !focused.objective.includes("Stale"), "memory must be unchanged");
		} finally {
			f.cleanup();
		}
	});

	it("reconcile runs first: a focused goal deleted on disk aborts the mutation", () => {
		const f = fixture();
		try {
			const active = activeFiles(f.cwd);
			assert.equal(active.length, 1);
			rmSync(path.join(f.cwd, ".pi", "goals", active[0]!));
			const result = f.service.apply({ cwd: f.cwd }, {
				mutate: (g) => ({ ...g, objective: "=== Goal ===\nObjective: Should not land" }),
			});
			assert.equal(result.ok, false, "mutation must be rejected after the goal is lost");
			assert.equal(f.log.goalLost.length, 1, "onFocusedGoalLost hook must fire");
		} finally {
			f.cleanup();
		}
	});

	it("persist merges the authoritative objective from disk before writing", () => {
		const f = fixture();
		try {
			// Simulate an external user edit of the prompt body.
			const active = activeFiles(f.cwd);
			const filePath = path.join(f.cwd, ".pi", "goals", active[0]!);
			const current = readFileSync(filePath, "utf8");
			const edited = current.replace("=== Goal ===\nObjective: Service test", "=== Goal ===\nObjective: User-edited objective");
			writeFileSync(filePath, edited, "utf8");

			const persisted = f.service.persist({ cwd: f.cwd });
			assert.ok(persisted, "persist must return the written goal");
			assert.ok(persisted.objective.includes("User-edited objective"), "persist must adopt the user edit");
			assert.ok(f.ref.getFocused()?.objective.includes("User-edited objective"), "memory must adopt the user edit");
		} finally {
			f.cleanup();
		}
	});

	it("create writes the active file, appends goal_created, and commits focus", () => {
		const f = fixture();
		try {
			const next = createGoal({
				objective: "=== Goal ===\nObjective: Second goal",
				autoContinue: false,
				sisyphus: false,
			}, Date.UTC(2026, 7, 1, 10, 0, 0));
			const result = f.service.create({ cwd: f.cwd }, {
				goal: next,
				ledger: [{ type: "goal_created", goalId: next.id, objective: next.objective, sisyphus: false, autoContinue: false, at: next.createdAt }],
			});
			assert.ok(result.ok);
			assert.equal(activeFiles(f.cwd).length, 2, "both active files must exist");
			assert.equal(ledgerEvents(f.cwd).length, 1, "goal_created event appended");
			assert.equal(f.ref.getFocused()?.id, next.id, "focus must move to the new goal");
			assert.equal(f.log.focusChanges.length, 1, "focus change effect must fire");
		} finally {
			f.cleanup();
		}
	});

	it("archive mode writes the archived file and does not commit focus", () => {
		const f = fixture();
		try {
			const result = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				archive: true,
				commitFocused: false,
				mutate: (g) => ({ ...g, status: "paused" as const, stopReason: "user" as const }),
				ledger: [{ type: "goal_completed", goalId: f.written.id, at: new Date().toISOString() }],
			});
			assert.ok(result.ok);
			if (!result.ok) return;
			assert.equal(activeFiles(f.cwd).length, 0, "active file must be removed on archive");
			const archivedDir = path.join(f.cwd, ".pi", "goals", "archived");
			const archived = readdirNames(archivedDir).filter((n) => n.startsWith("goal_"));
			assert.equal(archived.length, 1, "archived file must exist");
			assert.equal(f.ref.getFocused()?.id, f.written.id, "memory focus must be untouched (commitFocused: false)");
		} finally {
			f.cleanup();
		}
	});

// ── Stage 4: ledger failure injection ────────────────────────────────────────

it("ledger append failure after the authoritative write keeps the state transition and emits a diagnostic", async () => {
	const f = fixture();
	try {
		// Make the ledger path unwritable: a directory blocks appendFileSync.
		mkdirSync(goalLedgerPath({ cwd: f.cwd }), { recursive: true });

		const result = f.service.apply({ cwd: f.cwd }, {
			reconcile: false,
			mutate: (g) => ({ ...g, pauseReason: "updated despite ledger failure", updatedAt: new Date().toISOString() }),
			ledger: (written) => [{ type: "goal_paused", goalId: written.id, reason: "test", status: "paused", at: written.updatedAt }],
		});
		assert.ok(result.ok, "state write must not be rolled back by a ledger failure");
		if (!result.ok) return;
		// The authoritative write landed on disk.
		const files = activeFiles(f.cwd);
		assert.equal(files.length, 1, "active file still present");
		const diskContent = readFileSync(path.join(f.cwd, ".pi", "goals", files[0]!), "utf8");
		assert.ok(diskContent.includes("updated despite ledger failure"), "mutation persisted despite ledger failure");
		// The failure is observable through the onDiagnostic hook.
		assert.ok(f.log.diagnostics.length >= 1, "ledger failure must emit a diagnostic");
		const diag = f.log.diagnostics[0]!;
		assert.equal(diag.source, "ledger");
		assert.equal(diag.eventType, "goal_paused");
	} finally {
		f.cleanup();
	}
});

});


// ── Follow-up Stage 4: cross-process mutation control ───────────────────────

describe("authoritative reads under the goal lock", () => {
	it("an unreadable or malformed active file is an error, not a deletion", () => {
		const f = fixture();
		try {
			const activePath = path.join(f.cwd, f.written.activePath!);
			writeFileSync(activePath, "not a goal record\n", "utf8");
			assert.throws(
				() => f.service.apply({ cwd: f.cwd }, { reconcile: false, mutate: (g) => ({ ...g, objective: "never written" }) }),
				/Could not read a valid goal record/,
			);
			assert.equal(readFileSync(activePath, "utf8"), "not a goal record\n", "the authoritative file is untouched");
			assert.equal(f.ref.getFocusedGoalId(), f.written.id, "focus is kept so the change can be retried");
			assert.deepEqual(f.log.goalLost, []);
		} finally {
			f.cleanup();
		}
	});

	it("a symlinked active file is refused instead of being followed", () => {
		const f = fixture();
		try {
			const activePath = path.join(f.cwd, f.written.activePath!);
			const elsewhere = path.join(f.cwd, "elsewhere.md");
			writeFileSync(elsewhere, readFileSync(activePath));
			rmSync(activePath);
			symlinkSync(elsewhere, activePath);
			assert.throws(() => f.service.apply({ cwd: f.cwd }, { reconcile: false, mutate: (g) => ({ ...g, objective: "never written" }) }), /ELOOP|EMLINK|symbolic link/);
			assert.equal(parseGoalFile(elsewhere)?.objective, f.written.objective, "the symlink target is untouched");
		} finally {
			f.cleanup();
		}
	});

	it("archival through the service removes exactly the record validated under the lock", () => {
		const f = fixture();
		try {
			const result = f.service.apply({ cwd: f.cwd }, { reconcile: false, archive: true, mutate: (g) => ({ ...g, status: "complete" as const }) });
			assert.ok(result.ok);
			assert.deepEqual(activeFiles(f.cwd), []);
			assert.equal(readdirNames(path.join(f.cwd, ".pi", "goals", "archived")).length, 1);
		} finally {
			f.cleanup();
		}
	});
});

describe("cross-process mutation control (follow-up Stage 4)", () => {
	/** A second GoalService instance + ref on the SAME cwd (separate session). */
	function secondWriter(cwd: string) {
		const active = readdirNames(path.join(cwd, ".pi", "goals")).filter((n) => n.startsWith("active_goal_"))[0]!;
		const diskGoal = parseGoalFile(path.join(cwd, ".pi", "goals", active))!;
		const { ref, log } = makeRef(diskGoal);
		return { service: new GoalService(ref), ref, log };
	}

	it("objective race: exactly one initial write succeeds; the stale writer gets a typed conflict", () => {
		const f = fixture();
		try {
			const b = secondWriter(f.cwd);
			// Both writers are past their first read: each ref holds revision 0.
			assert.equal(f.ref.getFocused()?.revision ?? 0, 0, "writer A read revision 0");
			assert.equal(b.ref.getFocused()?.revision ?? 0, 0, "writer B read revision 0");

			const a = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				focusToken: f.ref.focusToken(f.written.id),
				mutate: (g) => ({ ...g, objective: "=== Goal ===\nObjective: Writer A" }),
			});
			assert.ok(a.ok, "first writer succeeds");
			const bRes = b.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				focusToken: b.ref.focusToken(f.written.id),
				mutate: (g) => ({ ...g, objective: "=== Goal ===\nObjective: Writer B" }),
			});
			assert.equal(bRes.ok, false, "stale writer must not overwrite blindly");
			if (!bRes.ok) {
				assert.ok(bRes.message.includes("revision"), `conflict message carries the revision: ${bRes.message}`);
				assert.ok(bRes.message.includes("current revision is 1"), "current revision reported");
			}
			const disk = parseGoalFile(path.join(f.cwd, ".pi", "goals", activeFiles(f.cwd)[0]!))!;
			assert.ok(disk.objective.includes("Writer A"), "only writer A's mutation landed");
			assert.equal(disk.revision, 1, "revision incremented exactly once");
		} finally {
			f.cleanup();
		}
	});

	it("task replacement race (set_goal_tasks-style): stale writer conflicts instead of merging", () => {
		const f = fixture();
		try {
			const b = secondWriter(f.cwd);
			const a = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				focusToken: f.ref.focusToken(f.written.id),
				mutate: (g) => ({
					...g,
					taskList: { tasks: [{ id: "t1", title: "Writer A task", status: "pending" as const }], blockCompletion: false, proposedAt: new Date().toISOString() },
				}),
			});
			assert.ok(a.ok);
			const bRes = b.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				focusToken: b.ref.focusToken(f.written.id),
				mutate: (g) => ({
					...g,
					taskList: { tasks: [{ id: "t9", title: "Writer B task", status: "pending" as const }], blockCompletion: true, proposedAt: new Date().toISOString() },
				}),
			});
			assert.equal(bRes.ok, false, "concurrent task replacement must conflict, not silently merge unknown structure");
			if (!bRes.ok) assert.ok(bRes.message.includes("revision"), bRes.message);
			const disk = parseGoalFile(path.join(f.cwd, ".pi", "goals", activeFiles(f.cwd)[0]!))!;
			assert.equal(disk.taskList?.tasks.length, 1, "only writer A's structure landed");
			assert.equal(disk.taskList?.tasks[0]?.id, "t1");
		} finally {
			f.cleanup();
		}
	});

	it("task status race: exactly one task completion write succeeds; the second gets a typed failure", () => {
		const f = fixture();
		try {
			const seeded = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				focusToken: f.ref.focusToken(f.written.id),
				mutate: (g) => ({
					...g,
					taskList: { tasks: [{ id: "t1", title: "Shared task", status: "pending" as const }], blockCompletion: false, proposedAt: new Date().toISOString() },
				}),
			});
			assert.ok(seeded.ok);
			const b = secondWriter(f.cwd);
			const complete = (task: { id: string; status: string }) => task.status === "pending"
				? { ok: true as const }
				: { ok: false as const, message: `Task ${task.id} is already ${task.status}; completion does not apply.` };
			const a = f.service.updateTask({ cwd: f.cwd }, {
				taskId: "t1",
				validate: complete,
				update: (task) => ({ ...task, status: "complete" as const, completedAt: new Date().toISOString() }),
			});
			assert.ok(a.ok, "first writer completes the task");
			const bRes = b.service.updateTask({ cwd: f.cwd }, {
				taskId: "t1",
				validate: complete,
				update: (task) => ({ ...task, status: "complete" as const, completedAt: new Date().toISOString() }),
			});
			assert.equal(bRes.ok, false, "second writer must fail");
			if (!bRes.ok) assert.ok(bRes.message.includes("already complete"), `typed transition failure: ${bRes.message}`);
			const disk = parseGoalFile(path.join(f.cwd, ".pi", "goals", activeFiles(f.cwd)[0]!))!;
			assert.equal(disk.taskList?.tasks.find((t) => t.id === "t1")?.status, "complete");
		} finally {
			f.cleanup();
		}
	});

	it("archive race: a goal archived by another process conflicts instead of being resurrected", () => {
		const f = fixture();
		try {
			const b = secondWriter(f.cwd);
			const a = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				archive: true,
				commitFocused: false,
				mutate: (g) => ({ ...g, status: "complete" as const, stopReason: "user" as const }),
			});
			assert.ok(a.ok);
			assert.equal(activeFiles(f.cwd).length, 0, "archived by writer A");
			const bRes = b.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				focusToken: b.ref.focusToken(f.written.id),
				mutate: (g) => ({ ...g, objective: "=== Goal ===\nObjective: Resurrected" }),
			});
			assert.equal(bRes.ok, false, "stale writer must not resurrect the archived goal");
			if (!bRes.ok) assert.ok(bRes.message.includes("deleted or archived"), bRes.message);
		} finally {
			f.cleanup();
		}
	});

	it("delete race: an externally deleted goal conflicts instead of being recreated", () => {
		const f = fixture();
		try {
			rmSync(path.join(f.cwd, ".pi", "goals", activeFiles(f.cwd)[0]!));
			const res = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				focusToken: f.ref.focusToken(f.written.id),
				mutate: (g) => ({ ...g, objective: "=== Goal ===\nObjective: Recreated" }),
			});
			assert.equal(res.ok, false, "deleted goal must not be resurrected");
			if (!res.ok) assert.ok(res.message.includes("deleted or archived"), res.message);
			assert.equal(activeFiles(f.cwd).length, 0, "no active file recreated");
		} finally {
			f.cleanup();
		}
	});

	it("stale locks are recovered: a dead-pid lock does not block acquisition", () => {
		const f = fixture();
		try {
			const lockDir = path.join(f.cwd, ".pi", "goals", ".locks");
			mkdirSync(lockDir, { recursive: true });
			const lockPath = path.join(lockDir, `${f.written.id}.lock`);
			// A lock left by a process that no longer exists.
			writeFileSync(lockPath, JSON.stringify({ pid: 99999999, startedAt: "2020-01-01T00:00:00.000Z" }), "utf8");
			const lock = acquireGoalLock({ cwd: f.cwd }, f.written.id, { attempts: 3, retryMs: 5 });
			lock.release();
			assert.ok(!existsSync(lockPath), "stale lock removed and released");
		} finally {
			f.cleanup();
		}
	});

	it("a live lock is honored and released locks are reusable", () => {
		const f = fixture();
		try {
			const first = acquireGoalLock({ cwd: f.cwd }, f.written.id);
			// A live holder must not be stolen: bounded acquisition times out.
			assert.throws(
				() => acquireGoalLock({ cwd: f.cwd }, f.written.id, { attempts: 3, retryMs: 5 }),
				/Timed out acquiring/,
			);
			first.release();
			// After release the lock is reusable.
			const again = acquireGoalLock({ cwd: f.cwd }, f.written.id, { attempts: 3 });
			again.release();
		} finally {
			f.cleanup();
		}
	});

	it("a task update raced by another writer retries after releasing its own lock", () => {
		const f = fixture();
		try {
			const seeded = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				mutate: (g) => ({
					...g,
					taskList: { tasks: [{ id: "t1", title: "Raced task", status: "pending" as const }], blockCompletion: false, proposedAt: new Date().toISOString() },
				}),
			});
			assert.ok(seeded.ok);
			// Another process writes between this session's reconcile and its lock.
			const reconciled = f.ref.onReconciled;
			let raced = false;
			f.ref.onReconciled = (goal) => {
				reconciled(goal);
				if (raced) return;
				raced = true;
				const disk = parseGoalFile(path.join(f.cwd, f.written.activePath!))!;
				writeActiveGoalFile({ cwd: f.cwd }, { ...disk, objective: "Edited elsewhere", revision: (disk.revision ?? 0) + 1 });
			};
			const result = f.service.updateTask({ cwd: f.cwd }, {
				taskId: "t1",
				validate: (task) => task.status === "pending" ? { ok: true as const } : { ok: false as const, message: "not pending" },
				update: (task) => ({ ...task, status: "complete" as const, completedAt: new Date().toISOString() }),
			});
			assert.equal(raced, true);
			assert.equal(result.ok, true, result.ok ? "" : result.message);
			const disk = parseGoalFile(path.join(f.cwd, f.written.activePath!))!;
			assert.equal(disk.taskList?.tasks[0]?.status, "complete");
			assert.equal(disk.objective, "Edited elsewhere", "the retry builds on the other writer's record");
			assert.equal(disk.revision, (seeded.ok ? seeded.goal.revision ?? 0 : 0) + 2);
			assert.deepEqual(readdirNames(path.join(f.cwd, ".pi", "goals", ".locks")), [], "both attempts released the lock");
		} finally {
			f.cleanup();
		}
	});

	it("a revision retry retains a failed release for the next task attempt", () => {
		const f = fixture();
		const originalRename = fsDefault.renameSync;
		let raced = false;
		try {
			assert.equal(f.service.apply(f, {reconcile: false, mutate: goal => ({...goal, taskList: {
				tasks: [{id: "t1", title: "Raced task", status: "pending"}], blockCompletion: false, proposedAt: "2026-01-01",
			}})}).ok, true);
			const reconciled = f.ref.onReconciled;
			f.ref.onReconciled = goal => {
				reconciled(goal);
				if (raced) return;
				raced = true;
				const disk = parseGoalFile(path.join(f.cwd, f.written.activePath!))!;
				writeActiveGoalFile(f, {...disk, objective: "Edited elsewhere", revision: (disk.revision ?? 0) + 1});
				fsDefault.renameSync = ((from: fsDefault.PathLike, to: fsDefault.PathLike) => {
					if (String(from).endsWith(".lock")) throw new Error("injected retry release failure");
					originalRename(from, to);
				}) as typeof fsDefault.renameSync;
				syncBuiltinESMExports();
			};
			assert.throws(() => f.service.updateTask(f, {taskId: "t1", update: task => ({...task, status: "complete"})}), /injected retry release failure/);
		} finally {fsDefault.renameSync = originalRename; syncBuiltinESMExports();}
		try {
			assert.equal(raced, true);
			const next = f.service.updateTask(f, {taskId: "t1", update: task => ({...task, status: "complete"})});
			assert.equal(next.ok, true);
			assert.equal(parseGoalFile(path.join(f.cwd, f.written.activePath!))?.taskList?.tasks[0]?.status, "complete");
		} finally {f.cleanup();}
	});

	it("a task retry refreshes after a writer that cannot invalidate this process cache", () => {
		const f = fixture();
		try {
			const seeded = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				mutate: (g) => ({
					...g,
					taskList: { tasks: [{ id: "t1", title: "Raced task", status: "pending" as const }], blockCompletion: false, proposedAt: new Date().toISOString() },
				}),
			});
			assert.ok(seeded.ok);
			// Another process writes between this session's reconcile and its lock.
			const reconciled = f.ref.onReconciled;
			let raced = false;
			f.ref.onReconciled = (goal) => {
				reconciled(goal);
				if (raced) return;
				raced = true;
				const disk = parseGoalFile(path.join(f.cwd, f.written.activePath!))!;
				const file = path.join(f.cwd, f.written.activePath!);
				const temporary = file + ".other-process";
				writeFileSync(temporary, serializeGoalFile({ ...disk, objective: "Edited elsewhere", revision: (disk.revision ?? 0) + 1 }));
				renameSync(temporary, file);
			};
			const result = f.service.updateTask({ cwd: f.cwd }, {
				taskId: "t1",
				validate: (task) => task.status === "pending" ? { ok: true as const } : { ok: false as const, message: "not pending" },
				update: (task) => ({ ...task, status: "complete" as const, completedAt: new Date().toISOString() }),
			});
			assert.equal(raced, true);
			assert.equal(result.ok, true, result.ok ? "" : result.message);
			const disk = parseGoalFile(path.join(f.cwd, f.written.activePath!))!;
			assert.equal(disk.taskList?.tasks[0]?.status, "complete");
			assert.equal(disk.objective, "Edited elsewhere", "the retry builds on the other writer's record");
			assert.equal(disk.revision, (seeded.ok ? seeded.goal.revision ?? 0 : 0) + 2);
			assert.deepEqual(readdirNames(path.join(f.cwd, ".pi", "goals", ".locks")), [], "both attempts released the lock");
		} finally {
			f.cleanup();
		}
	});

	it("a task retry refreshes after an in-place writer leaves directory mtime unchanged", () => {
		const f = fixture();
		try {
			const seeded = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				mutate: (g) => ({
					...g,
					taskList: { tasks: [{ id: "t1", title: "Raced task", status: "pending" as const }], blockCompletion: false, proposedAt: new Date().toISOString() },
				}),
			});
			assert.ok(seeded.ok);
			// Another process writes between this session's reconcile and its lock.
			const reconciled = f.ref.onReconciled;
			let raced = false;
			f.ref.onReconciled = (goal) => {
				reconciled(goal);
				if (raced) return;
				raced = true;
				const disk = parseGoalFile(path.join(f.cwd, f.written.activePath!))!;
				const file = path.join(f.cwd, f.written.activePath!);
				writeFileSync(file, serializeGoalFile({ ...disk, objective: "Edited elsewhere", revision: (disk.revision ?? 0) + 1 }));
			};
			const result = f.service.updateTask({ cwd: f.cwd }, {
				taskId: "t1",
				validate: (task) => task.status === "pending" ? { ok: true as const } : { ok: false as const, message: "not pending" },
				update: (task) => ({ ...task, status: "complete" as const, completedAt: new Date().toISOString() }),
			});
			assert.equal(raced, true);
			assert.equal(result.ok, true, result.ok ? "" : result.message);
			const disk = parseGoalFile(path.join(f.cwd, f.written.activePath!))!;
			assert.equal(disk.taskList?.tasks[0]?.status, "complete");
			assert.equal(disk.objective, "Edited elsewhere", "the retry builds on the other writer's record");
			assert.equal(disk.revision, (seeded.ok ? seeded.goal.revision ?? 0 : 0) + 2);
			assert.deepEqual(readdirNames(path.join(f.cwd, ".pi", "goals", ".locks")), [], "both attempts released the lock");
		} finally {
			f.cleanup();
		}
	});

	it("a concurrent pause prevents a task retry", () => {
		const f = fixture();
		try {
			const seeded = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				mutate: (g) => ({
					...g,
					taskList: { tasks: [{ id: "t1", title: "Raced task", status: "pending" as const }], blockCompletion: false, proposedAt: new Date().toISOString() },
				}),
			});
			assert.ok(seeded.ok);
			// Another process writes between this session's reconcile and its lock.
			const reconciled = f.ref.onReconciled;
			let raced = false;
			f.ref.onReconciled = (goal) => {
				reconciled(goal);
				if (raced) return;
				raced = true;
				const disk = parseGoalFile(path.join(f.cwd, f.written.activePath!))!;
				const file = path.join(f.cwd, f.written.activePath!);
				writeFileSync(file, serializeGoalFile({ ...disk, status: "paused", revision: (disk.revision ?? 0) + 1 }));
			};
			const result = f.service.updateTask({ cwd: f.cwd }, {
				taskId: "t1",
				validate: (task) => task.status === "pending" ? { ok: true as const } : { ok: false as const, message: "not pending" },
				update: (task) => ({ ...task, status: "complete" as const, completedAt: new Date().toISOString() }),
			});
			assert.equal(raced, true);
			assert.equal(result.ok, false);
			const disk = parseGoalFile(path.join(f.cwd, f.written.activePath!))!;
			assert.equal(disk.status, "paused");
			assert.equal(disk.taskList?.tasks[0]?.status, "pending");
			assert.equal(disk.revision, (seeded.ok ? seeded.goal.revision ?? 0 : 0) + 1);
			assert.deepEqual(readdirNames(path.join(f.cwd, ".pi", "goals", ".locks")), [], "both attempts released the lock");
		} finally {
			f.cleanup();
		}
	});

	it("a lock that cannot be released after a committed write is reported, not thrown", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
		const f = fixture();
		const locks = path.join(f.cwd, ".pi", "goals", ".locks");
		try {
			const result = f.service.apply({ cwd: f.cwd }, {
				reconcile: false,
				mutate: (g) => {
					// Release must claim the lock inside this directory; make that fail.
					chmodSync(locks, 0o500);
					return { ...g, objective: "Committed before release" };
				},
			});
			chmodSync(locks, 0o700);
			assert.equal(result.ok, true, "the committed mutation is not reported as failed");
			assert.equal(parseGoalFile(path.join(f.cwd, f.written.activePath!))!.objective, "Committed before release");
			const lockDiagnostics = f.log.diagnostics.filter((d) => d.source === "lock");
			assert.equal(lockDiagnostics.length, 1);
			assert.match(lockDiagnostics[0]!.message, /release failed after the operation completed/);
		} finally {
			try { chmodSync(locks, 0o700); } catch {}
			f.cleanup();
		}
	});

	it("revision round-trips through the file and legacy records normalize to zero", () => {
		const f = fixture();
		try {
			const raw = readFileSync(path.join(f.cwd, ".pi", "goals", activeFiles(f.cwd)[0]!), "utf8");
			assert.ok(raw.includes('"revision": 0'), "revision persisted in the goal file");
			// A legacy file without the key normalizes to zero on parse.
			const legacy = raw.replace('"revision": 0,', "");
			const legacyPath = path.join(f.cwd, ".pi", "goals", "legacy_goal.md");
			writeFileSync(legacyPath, legacy, "utf8");
			const parsed = parseGoalFile(legacyPath)!;
			assert.equal(parsed.revision, 0, "missing revision normalizes to zero");
		} finally {
			f.cleanup();
		}
	});
});

describe("persist additive usage merge on revision conflict", () => {
	it("merges only the session usage delta onto the disk record when the revision moved", () => {
		const f = fixture();
		try {
			// Writer A: baseline session usage lands on disk via a normal persist.
			const a1 = cloneGoal(f.ref.getFocused()!);
			a1.usage.tokensUsed = 50;
			a1.usage.activeSeconds = 10;
			f.ref.setFocused(a1);
			const first = f.service.persist({ cwd: f.cwd });
			assert.ok(first, "first persist must succeed");
			assert.equal(first.usage.tokensUsed, 50);

			// Writer B (another process): bumps the revision AND the usage and
			// changes the objective (its authoritative fields).
			const active = activeFiles(f.cwd);
			const diskGoal = parseGoalFile(path.join(f.cwd, ".pi", "goals", active[0]!));
			assert.ok(diskGoal, "fixture goal must parse");
			const bDisk = cloneGoal(diskGoal);
			bDisk.objective = "=== Goal ===\nObjective: Writer B objective";
			bDisk.usage.tokensUsed = 70;
			bDisk.usage.activeSeconds = 12;
			bDisk.revision = (diskGoal!.revision ?? 0) + 1;
			writeActiveGoalFile({ cwd: f.cwd }, bDisk);

			// Writer A charges more work since its baseline (50/10).
			const a2 = cloneGoal(f.ref.getFocused()!);
			a2.usage.tokensUsed = 80;
			a2.usage.activeSeconds = 17;
			f.ref.setFocused(a2);

			// A persists: the revision moved, so only the additive delta
			// (30 tokens / 7 seconds) is merged onto B's record.
			const merged = f.service.persist({ cwd: f.cwd });
			assert.ok(merged, "persist must merge instead of returning null");
			assert.equal(merged.usage.tokensUsed, 100, "disk 70 + session delta 30");
			assert.equal(merged.usage.activeSeconds, 19, "disk 12 + session delta 7");
			assert.equal(merged.revision, (diskGoal!.revision ?? 0) + 2, "revision advances past the conflict");
			assert.ok(merged.objective.includes("Writer B objective"), "authoritative disk objective must be preserved");

			// Disk reflects the merged record.
			const onDisk = parseGoalFile(path.join(f.cwd, ".pi", "goals", active[0]!));
			assert.ok(onDisk, "merged goal must parse from disk");
			assert.equal(onDisk.usage.tokensUsed, 100, "merged usage must be on disk");
			assert.ok(onDisk.objective.includes("Writer B objective"), "B's objective must be on disk");

			// A subsequent persist (memory revision now matches disk) must not
			// double-count the merged usage.
			const again = f.service.persist({ cwd: f.cwd });
			assert.ok(again, "persist after merge succeeds on the success path");
			assert.equal(again.usage.tokensUsed, 100, "usage must not double-count after the merge");
			assert.equal(again.usage.activeSeconds, 19, "activeSeconds must not double-count after the merge");
		} finally {
			f.cleanup();
		}
	});

	it("never clobbers authoritative fields on conflict (usage only), even with no prior baseline", () => {
		const f = fixture();
		try {
			// Writer A never persisted this goal: its memory usage is the
			// session's full local accounting since load (0 baseline).
			const a = cloneGoal(f.ref.getFocused()!);
			a.usage.tokensUsed = 100;
			a.usage.activeSeconds = 30;
			f.ref.setFocused(a);

			// Writer B moved the revision first.
			const active = activeFiles(f.cwd);
			const diskGoal = parseGoalFile(path.join(f.cwd, ".pi", "goals", active[0]!));
			assert.ok(diskGoal, "fixture goal must parse");
			assert.ok(diskGoal, "fixture goal must parse");
			const bDisk = cloneGoal(diskGoal!);
			bDisk.objective = "=== Goal ===\nObjective: B wins";
			bDisk.revision = (diskGoal!.revision ?? 0) + 1;
			writeActiveGoalFile({ cwd: f.cwd }, bDisk);

			const merged = f.service.persist({ cwd: f.cwd });
			assert.ok(merged, "persist must merge instead of returning null");
			assert.equal(merged.usage.tokensUsed, 100, "session usage must be added, not dropped");
			assert.equal(merged.usage.activeSeconds, 30);
			assert.ok(merged.objective.includes("B wins"), "authoritative disk objective must be preserved");
			assert.equal(merged.revision, (diskGoal!.revision ?? 0) + 2);
		} finally {
			f.cleanup();
		}
	});
});
