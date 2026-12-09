import {randomUUID} from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import {ensureGoalStorageDirectory, goalPoolSnapshotPath, goalStoragePath, isExternalGoalStorage, type GoalStorageContext} from "./goal-root.ts";
import {assertSafeFileAncestors, ensureSafeDirectory, claimRegularFile, discardClaimedRegularFile, openRegularFile, readRegularFile, restoreClaimedRegularFile, sameRegularFile} from "./safe-fs.ts";

const MARKER = ".goal-pool-writer-";

function paths(ctx: GoalStorageContext) {
	const root = path.dirname(goalPoolSnapshotPath(ctx));
	return {root, token: path.join(root, ".goal-pool-generation"), markers: root};
}

function writeGeneration(ctx: GoalStorageContext, token: string): void {
	const file = paths(ctx).token;
	const opened = openRegularFile(ctx.cwd, file, fs.constants.O_RDWR | fs.constants.O_CREAT);
	try {
		const bytes = Buffer.from(token, "utf8");
		if (fs.writeSync(opened.fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error("Incomplete pool generation write.");
		fs.fsyncSync(opened.fd);
		const written = fs.fstatSync(opened.fd);
		assertSafeFileAncestors(ctx.cwd, file);
		const linked = fs.lstatSync(file);
		if (!linked.isFile() || linked.isSymbolicLink() || linked.dev !== written.dev || linked.ino !== written.ino || written.size !== bytes.length)
			throw new Error("Pool generation changed during publication.");
	} finally { fs.closeSync(opened.fd); }
}

/** Return a token only while no writer is in flight and the token is stable. */
export function readPoolGeneration(ctx: GoalStorageContext): string | null {
	const {token, markers} = paths(ctx);
	let fd: number | undefined;
	try {
		const opened = openRegularFile(ctx.cwd, token, fs.constants.O_RDONLY);
		fd = opened.fd;
		const initial = fs.fstatSync(fd);
		if (initial.size <= 0 || initial.size > 128) return null;
		const before = Buffer.alloc(initial.size), after = Buffer.alloc(initial.size);
		if (fs.readSync(fd, before, 0, before.length, 0) !== before.length) return null;
		// Token and markers share a parent: openRegularFile checked its ancestors,
		// and the final token validation below checks them again after this read.
		if (fs.readdirSync(markers).some(name => name.startsWith(MARKER) || name.startsWith("." + MARKER))) return null;
		const locks = goalStoragePath(ctx, ".pi/goals/.locks");
		try {
			const goalRoot = path.dirname(locks);
			// The checked token open already validated its parent and ancestors;
			// final token validation repeats those checks after this listing.
			// Only the additional goal-root component needs its own check.
			if (path.dirname(goalRoot) !== markers && path.dirname(markers) !== goalRoot) return null;
			const rootStat = fs.lstatSync(goalRoot);
			if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
			const stat = fs.lstatSync(locks);
			if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
			if (fs.readdirSync(locks).some(name => name.endsWith(".lock") || name.endsWith(".lock.gate"))) return null;
			const after = fs.lstatSync(locks);
			if (!after.isDirectory() || after.isSymbolicLink() || after.dev !== stat.dev || after.ino !== stat.ino) return null;
			const rootAfter = fs.lstatSync(goalRoot);
			if (!rootAfter.isDirectory() || rootAfter.isSymbolicLink() || rootAfter.dev !== rootStat.dev || rootAfter.ino !== rootStat.ino || rootAfter.mtimeMs !== rootStat.mtimeMs || rootAfter.ctimeMs !== rootStat.ctimeMs) return null;
		} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null; }
		if (fs.readSync(fd, after, 0, after.length, 0) !== after.length) return null;
		const final = fs.fstatSync(fd);
		assertSafeFileAncestors(ctx.cwd, token);
		const linked = fs.lstatSync(token);
		if (!linked.isFile() || linked.isSymbolicLink() || linked.dev !== final.dev || linked.ino !== final.ino ||
			!sameRegularFile(initial, final) || !before.equals(after)) return null;
		return before.toString("utf8");
	} catch {
		return null;
	} finally {
		if (fd !== undefined) try { fs.closeSync(fd); } catch {}
	}
}

/**
 * Protect one authoritative mutation without a shared lock. A failed final
 * publication leaves this writer's marker in place, disabling snapshot reuse.
 * It must not turn an already committed authoritative mutation into failure.
 */
export function publishPoolInvalidation(ctx: GoalStorageContext): void {
	if (isExternalGoalStorage(ctx)) ensureGoalStorageDirectory(ctx, ".pi/goals/.metadata");
	writeGeneration(ctx, randomUUID());
}

type OwnedScope = {root: string; goalId: string; changed: boolean};
let ownedScope: OwnedScope | undefined;

/** Synchronous only: scope exists solely for this lock callback. */
export function withOwnedPoolWriter<T>(ctx: GoalStorageContext, goalId: string, action: () => T, onUnprotected: () => void): T {
	const previous = ownedScope;
	const scope: OwnedScope = {root: paths(ctx).root, goalId, changed: false};
	ownedScope = scope;
	try { return action(); }
	finally {
		ownedScope = previous;
		if (scope.changed && !publishOrMark(ctx)) onUnprotected();
	}
}

function publishOrMark(ctx: GoalStorageContext): boolean {
	try { writeGeneration(ctx, randomUUID()); return true; }
	catch {
		try {
			const marker = path.join(paths(ctx).markers, MARKER + randomUUID());
			const opened = openRegularFile(ctx.cwd, marker, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL);
			const bytes = Buffer.from(randomUUID());
			try { if (fs.writeSync(opened.fd, bytes) !== bytes.length) throw new Error("Incomplete fallback marker."); fs.fsyncSync(opened.fd); }
			finally { fs.closeSync(opened.fd); }
			const owned = readRegularFile(ctx.cwd, marker, 128);
			if (owned.dev !== opened.identity.dev || owned.ino !== opened.identity.ino || !owned.bytes.equals(bytes)) throw new Error("Fallback marker changed.");
			return true;
		} catch { return false; }
	}
}

export function isOwnedPoolWriter(ctx: GoalStorageContext, goalId?: string): boolean {
	return !!goalId && !!ownedScope && ownedScope.goalId === goalId && ownedScope.root === paths(ctx).root;
}

export function withPoolMutation<T>(ctx: GoalStorageContext, action: () => T, goalId?: string): T {
	if (isOwnedPoolWriter(ctx, goalId)) {
		ownedScope!.changed = true;
		return action();
	}
	if (isExternalGoalStorage(ctx)) ensureGoalStorageDirectory(ctx, ".pi/goals/.metadata");
	else ensureSafeDirectory(ctx.cwd, paths(ctx).markers);
	const {markers} = paths(ctx);
	const marker = path.join(markers, MARKER + randomUUID());
	const markerBytes = Buffer.from(randomUUID(), "utf8");
	// The exclusive name is visible before its contents are written: any reader
	// treats it as an in-flight writer and refuses snapshot reuse.
	const opened = openRegularFile(ctx.cwd, marker, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL);
	try {
		if (fs.writeSync(opened.fd, markerBytes) !== markerBytes.length) throw new Error("Incomplete pool writer marker.");
		fs.fsyncSync(opened.fd);
	} finally { fs.closeSync(opened.fd); }
	const owned = readRegularFile(ctx.cwd, marker, 128);
	if (owned.dev !== opened.identity.dev || owned.ino !== opened.identity.ino || !owned.bytes.equals(markerBytes)) throw new Error("Pool writer marker changed before mutation.");
	try {
		return action();
	} finally {
		try {
			writeGeneration(ctx, randomUUID());
			const claim = claimRegularFile(ctx.cwd, marker, 128, "pool-generation");
			if (!sameRegularFile(claim.file, owned) || !claim.file.bytes.equals(markerBytes)) {
				restoreClaimedRegularFile(ctx.cwd, marker, claim);
			} else discardClaimedRegularFile(ctx.cwd, claim);
		} catch {
			// Snapshot reuse stays disabled until this marker is resolved.
		}
	}
}
