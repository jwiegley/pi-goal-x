import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {fileURLToPath} from "node:url";
import * as fs from "node:fs";
import * as path from "node:path";
import {tmpdir} from "node:os";
import test from "node:test";
import {readPoolGeneration, withPoolMutation} from "../extensions/storage/goal-pool-generation.ts";
import {invalidateGoalPoolCache, readActiveGoalPool, writeActiveGoalFile} from "../extensions/storage/goal-files.ts";
import {createGoal} from "../extensions/goal-record.ts";

test("generation changes around overlapping writers and markers block reuse", t => {
	const cwd = fs.mkdtempSync(path.join(tmpdir(), "goal-generation-"));
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd};
	assert.equal(readPoolGeneration(ctx), null);
	withPoolMutation(ctx, () => {
		assert.equal(readPoolGeneration(ctx), null);
		withPoolMutation(ctx, () => assert.equal(readPoolGeneration(ctx), null));
		assert.equal(readPoolGeneration(ctx), null);
	});
	const first = readPoolGeneration(ctx);
	assert.ok(first);
	withPoolMutation(ctx, () => {});
	assert.notEqual(readPoolGeneration(ctx), first);
});

test("failed authoritative mutation still changes generation", t => {
	const cwd = fs.mkdtempSync(path.join(tmpdir(), "goal-generation-"));
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd};
	withPoolMutation(ctx, () => {});
	const first = readPoolGeneration(ctx);
	assert.throws(() => withPoolMutation(ctx, () => {throw new Error("fixture");}), /fixture/);
	assert.ok(readPoolGeneration(ctx));
	assert.notEqual(readPoolGeneration(ctx), first);
});

test("a replacement writer marker is never removed", t => {
	const cwd = fs.mkdtempSync(path.join(tmpdir(), "goal-generation-owner-"));
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd}, markers = path.join(cwd, ".pi");
	let marker = "";
	withPoolMutation(ctx, () => {
		const names = fs.readdirSync(markers).filter(name => name.startsWith(".goal-pool-writer-"));
		assert.equal(names.length, 1);
		marker = path.join(markers, names[0]!);
		const replacement = marker + ".new";
		fs.writeFileSync(replacement, "other owner");
		fs.renameSync(replacement, marker);
	});
	assert.equal(fs.readFileSync(marker, "utf8"), "other owner");
	assert.equal(readPoolGeneration(ctx), null);
});

test("generation blocks reuse across overlapping independent processes", async t => {
	const cwd = fs.mkdtempSync(path.join(tmpdir(), "goal-generation-process-"));
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	const worker = fileURLToPath(new URL("./support/goal-pool-generation-worker.mjs", import.meta.url));
	const start = async () => {
		const child = spawn(process.execPath, ["--experimental-strip-types", worker, cwd], {stdio: ["pipe", "pipe", "pipe"]});
		const [ready] = await once(child.stdout!, "data");
		assert.equal(String(ready), "ready\n");
		return child;
	};
	const a = await start();
	const b = await start();
	assert.equal(readPoolGeneration({cwd}), null);
	const aExit = once(a, "exit"); a.stdin!.end("x");
	assert.equal((await aExit)[0], 0);
	assert.equal(readPoolGeneration({cwd}), null);
	const bExit = once(b, "exit"); b.stdin!.end("x");
	assert.equal((await bExit)[0], 0);
	assert.ok(readPoolGeneration({cwd}));
});

test("an interrupted writer leaves snapshot reuse disabled without blocking later work", async t => {
	const cwd = fs.mkdtempSync(path.join(tmpdir(), "goal-generation-crash-"));
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	const worker = fileURLToPath(new URL("./support/goal-pool-generation-worker.mjs", import.meta.url));
	const child = spawn(process.execPath, ["--experimental-strip-types", worker, cwd], {stdio: ["pipe", "pipe", "pipe"]});
	const [ready] = await once(child.stdout!, "data");
	assert.equal(String(ready), "ready\n");
	const ended = once(child, "exit");
	child.kill("SIGKILL");
	await ended;
	assert.equal(readPoolGeneration({cwd}), null);
	let ran = false;
	withPoolMutation({cwd}, () => { ran = true; });
	assert.equal(ran, true);
	assert.equal(readPoolGeneration({cwd}), null, "never remove an abandoned writer marker");
});

test("unsafe generation storage refuses mutation before its action", t => {
	const cwd = fs.mkdtempSync(path.join(tmpdir(), "goal-generation-unsafe-"));
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	fs.symlinkSync(tmpdir(), path.join(cwd, ".pi"));
	let ran = false;
	assert.throws(() => withPoolMutation({cwd}, () => {ran = true;}));
	assert.equal(ran, false);
	assert.equal(readPoolGeneration({cwd}), null);
});

test("a removed external root is not silently recreated", t => {
	const cwd = fs.mkdtempSync(path.join(tmpdir(), "goal-generation-external-"));
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	const root = path.join(cwd, "external"), ctx = {cwd, goalStorageRoot: root};
	fs.mkdirSync(root);
	withPoolMutation(ctx, () => {});
	fs.rmSync(root, {recursive: true});
	let ran = false;
	assert.throws(() => withPoolMutation(ctx, () => {ran = true;}));
	assert.equal(ran, false);
	assert.equal(fs.existsSync(root), false);
});

test("overlapping independent goal writers retain both updates after a cold read", async t => {
	const cwd = fs.mkdtempSync(path.join(tmpdir(), "goal-generation-pool-"));
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	const ctx = {cwd};
	const a = writeActiveGoalFile(ctx, createGoal({objective: "one", autoContinue: false, sisyphus: false}));
	const b = writeActiveGoalFile(ctx, createGoal({objective: "two", autoContinue: false, sisyphus: false}));
	invalidateGoalPoolCache();
	assert.equal(readActiveGoalPool(ctx).size, 2);
	const worker = fileURLToPath(new URL("./support/goal-pool-generation-worker.mjs", import.meta.url));
	const start = async (goal: typeof a) => {
		const data = Buffer.from(JSON.stringify({...goal, revision: (goal.revision ?? 0) + 1})).toString("base64");
		const child = spawn(process.execPath, ["--experimental-strip-types", worker, cwd, data], {stdio: ["pipe", "pipe", "pipe"]});
		const [ready] = await once(child.stdout!, "data");
		assert.equal(String(ready), "ready\n");
		return child;
	};
	const first = await start(a), second = await start(b);
	const firstExit = once(first, "exit"); first.stdin!.end("x"); assert.equal((await firstExit)[0], 0);
	const secondExit = once(second, "exit"); second.stdin!.end("x"); assert.equal((await secondExit)[0], 0);
	invalidateGoalPoolCache();
	const cold = readActiveGoalPool(ctx);
	assert.equal(cold.get(a.id)?.revision, (a.revision ?? 0) + 1);
	assert.equal(cold.get(b.id)?.revision, (b.revision ?? 0) + 1);
});
