import assert from "node:assert/strict";
import fs from "node:fs";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {syncBuiltinESMExports} from "node:module";
import path from "node:path";
import {tmpdir} from "node:os";
import test from "node:test";
import {acquireGoalLock, withGoalLock} from "../extensions/storage/goal-lock.ts";
import {invalidateGoalPoolCache, parseGoalFile, readActiveGoalPool, writeActiveGoalFile} from "../extensions/storage/goal-files.ts";
import {readPoolGeneration} from "../extensions/storage/goal-pool-generation.ts";
import {createGoal} from "../extensions/goal-record.ts";

for (const allFailure of [false, true]) test(`lock marker publication failure closes snapshot and preserves committed write (all=${allFailure})`, t => {
	const cwd = fs.mkdtempSync(path.join(tmpdir(), "goal-lock-generation-failure-"));
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd};
	const initial = writeActiveGoalFile(ctx, createGoal({objective: "before", autoContinue: false, sisyphus: false}));
	const token = path.join(cwd, ".pi/.goal-pool-generation");
	const lock = acquireGoalLock(ctx, initial.id);
	const original = fs.fsyncSync;
	let injected = false, enabled = false, releaseError: unknown;
	fs.fsyncSync = fd => {
		if (enabled) {
			const actual = fs.fstatSync(fd), expected = fs.statSync(token);
			if (allFailure || (actual.dev === expected.dev && actual.ino === expected.ino)) {injected = true; throw new Error("injected fsync failure");}
		}
		return original(fd);
	};
	syncBuiltinESMExports();
	try {
		const result = withGoalLock(lock, () => {
			const written = writeActiveGoalFile(ctx, {...initial, objective: "committed"});
			enabled = true;
			return written;
		}, error => {releaseError = error;});
		assert.equal(result.objective, "committed");
		assert.equal(parseGoalFile(path.join(cwd, result.activePath!))?.objective, "committed");
		assert.equal(injected, true);
		assert.equal(readPoolGeneration(ctx), null);
		assert.equal(Boolean(releaseError), allFailure);
	} finally {fs.fsyncSync = original; syncBuiltinESMExports();}
	if (allFailure) lock.release();
	assert.equal(readPoolGeneration(ctx), null, "fallback marker remains fail-closed");
});

test("stale lock recovery invalidates work committed before a writer crash", t => {
	const cwd = fs.mkdtempSync(path.join(tmpdir(), "goal-lock-generation-crash-"));
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd};
	const initial = writeActiveGoalFile(ctx, createGoal({objective: "before", autoContinue: false, sisyphus: false}));
	// Ensure a lock directory exists before publishing the pre-crash snapshot.
	withGoalLock(acquireGoalLock(ctx, initial.id), () => {});
	invalidateGoalPoolCache();
	assert.equal(readActiveGoalPool(ctx).get(initial.id)?.objective, "before");
	const generation = readPoolGeneration(ctx);
	assert.ok(generation);
	const worker = fileURLToPath(new URL("./support/goal-pool-lock-kill-worker.mjs", import.meta.url));
	const killed = spawnSync(process.execPath, ["--experimental-strip-types", worker, cwd, Buffer.from(JSON.stringify(initial)).toString("base64")]);
	assert.equal(killed.signal, "SIGKILL");
	assert.equal(readPoolGeneration(ctx), null);
	withGoalLock(acquireGoalLock(ctx, initial.id), () => {});
	assert.notEqual(readPoolGeneration(ctx), generation);
	invalidateGoalPoolCache();
	assert.equal(readActiveGoalPool(ctx).get(initial.id)?.objective, "written before crash");
});

test("reader rejects a lock-directory replacement and restoration during enumeration", t => {
	const cwd = fs.mkdtempSync(path.join(tmpdir(), "goal-lock-generation-aba-"));
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd};
	const goal = writeActiveGoalFile(ctx, createGoal({objective: "before", autoContinue: false, sisyphus: false}));
	withGoalLock(acquireGoalLock(ctx, goal.id), () => {});
	const locks = path.join(cwd, ".pi/goals/.locks"), moved = locks + ".moved";
	const original = fs.readdirSync;
	let swapped = false;
	fs.readdirSync = ((dir: fs.PathLike, ...args: unknown[]) => {
		if (String(dir) === locks && !swapped) {
			swapped = true;
			fs.renameSync(locks, moved);
			fs.mkdirSync(locks);
			const contents = Reflect.apply(original, fs, [dir, ...args]);
			fs.rmdirSync(locks);
			fs.renameSync(moved, locks);
			return contents;
		}
		return Reflect.apply(original, fs, [dir, ...args]);
	}) as typeof fs.readdirSync;
	syncBuiltinESMExports();
	try { assert.equal(readPoolGeneration(ctx), null); assert.equal(swapped, true); }
	finally {fs.readdirSync = original; syncBuiltinESMExports();}
});
