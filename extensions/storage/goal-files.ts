import {isOwnedPoolWriter, readPoolGeneration, withPoolMutation} from "./goal-pool-generation.ts";
/**
 * Reading and writing goal files, and the caches in front of them.
 *
 * The text format lives in goal-file-format.ts, path rules in goal-paths.ts
 * and the persisted pool snapshot in goal-pool-snapshot.ts. This module owns
 * the disk access and the three in-memory caches (file parses, directory
 * listings and the zero-op pool).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { parseGoalFileContent, serializeGoalFile } from "./goal-file-format.ts";
import {
	assertSafeFileAncestors,
	atomicWriteRegularFile,
	claimRegularFile,
	discardClaimedRegularFile,
	readRegularFile,
	readRegularFileAsync,
	restoreClaimedRegularFile,
	sameRegularFile,
	type RegularFileIdentity,
} from "./safe-fs.ts";
import {
	ARCHIVED_GOALS_DIR,
	GOALS_DIR,
	activePathForGoal,
	archivedPathForGoal,
	isActiveGoalFileName,
	isSafeActivePath,
	isSafeArchivedPath,
	resolveGoalPath,
	sanitizeGoalPaths,
	type GoalFileContext,
} from "./goal-paths.ts";
import {
	poolFromSnapshot,
	snapshotMatchesDirSync,
	snapshotMatchesDirAsync,
	readPoolSnapshotAsync,
	readPoolSnapshotSync,
	legacyPath as poolSnapshotLegacyPath,
	writePoolSnapshotAsync,
	writePoolSnapshotSync,
	writePoolSnapshotSyncChecked,
} from "./goal-pool-snapshot.ts";
import { ensureGoalStorageDirectory, goalPoolSnapshotPath, goalStoragePath, isExternalGoalStorage } from "./goal-root.ts";
import { nowIso, safeIdPart, type GoalRecord } from "../goal-record.ts";

// The rest of the code imports these names from here.
export { ARCHIVED_GOALS_DIR, GOALS_DIR, activePathForGoal, archivedPathForGoal, resolveGoalPath, sanitizeGoalPaths, serializeGoalFile };
export type { GoalFileContext };
export const RECOVERY_LEDGER_PENDING_DIR = ".pi/goals/.recovery-ledger-pending";

export function pendingLedgerFileName(goalId: string): string {
	return `${createHash("sha256").update(goalId).digest("hex")}.json`;
}

/** Call under the owner's lock: recovery still needs the original archive bytes. */
export function hasPendingArchiveRecovery(ctx: GoalFileContext, goalId: string, createdAt: string): boolean {
	const dir = goalStoragePath(ctx, RECOVERY_LEDGER_PENDING_DIR);
	const entry = statIfPresent(dir);
	if (!entry) return false;
	if (!entry.isDirectory()) throw new Error("Unsafe recovery marker directory.");
	const file = path.join(dir, pendingLedgerFileName(goalId));
	if (!statIfPresent(file)) return false;
	const marker: unknown = JSON.parse(readRegularFile(ctx.cwd, file, 64 * 1024).bytes.toString("utf8"));
	if (!marker || typeof marker !== "object" || Array.isArray(marker)) throw new Error("Malformed recovery marker.");
	const owner = marker as {goalId?: unknown; createdAt?: unknown};
	if (owner.goalId !== goalId || (owner.createdAt !== undefined && typeof owner.createdAt !== "string")) throw new Error("Malformed recovery marker owner.");
	// Older markers without an identity remain conservatively blocking.
	return owner.createdAt === undefined || owner.createdAt === createdAt;
}
export const MAX_CHECKED_GOAL_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_CHECKED_POOL_SNAPSHOT_BYTES = 16 * 1024 * 1024;

/** The bytes and identity of one goal file, read from a single checked descriptor. */
/** A completed active record moved into a permanent recovery backup by /goal-recovery. */
export interface RecoveryGoalFileClaim {
	sourcePath: string;
	backupPath: string;
	snapshot: GoalFileSnapshot;
}

export interface GoalFileSnapshot {
	identity: RegularFileIdentity;
	bytes: Buffer;
	goal: GoalRecord | null;
}

/**
 * Per-file parse cache, keyed by (absolute path, mtime, size). A steady-state
 * parse costs one lstat instead of lstat + read + JSON parse. Every parse
 * call site shares it and writers drop the entries they touch.
 */
interface GoalFileParseCacheEntry {
	mtimeMs: number;
	size: number;
	parsed: GoalRecord | null;
	identity?: RegularFileIdentity;
}

const goalFileParseCache = new Map<string, GoalFileParseCacheEntry>();
const legacyFileReceipt = Symbol("legacy file receipt");
export function legacyReceipt(goal: GoalRecord): string | undefined {
	return (goal as GoalRecord & {[legacyFileReceipt]?: string})[legacyFileReceipt];
}

/** Directory listing cache (names only): keyed by (absolute path, dir mtime). */
interface GoalDirListingCacheEntry {
	mtimeMs: number;
	names: string[];
}

const goalDirListingCache = new Map<string, GoalDirListingCacheEntry>();

/**
 * Zero-op pool cache: the fully scanned active pool per goals dir. Every extension write (atomic write,
 * unlink, archive) drops it, so extension-made changes are always seen.
 * Edits made outside the extension go stale mid-session (see the naf spec).
 * The persist path re-reads the goal file under the lock, so cross-process
 * revision conflicts are still detected.
 */
const goalPoolCache = new Map<string, Map<string, GoalRecord>>();

/** Session boundary (session_start / resume): the next read rescans the pool from disk. */
export function invalidateGoalPoolCache(): void {
	goalPoolCache.clear();
	goalFileParseCache.clear();
	goalDirListingCache.clear();
}

function invalidateGoalPathCaches(filePath: string): void {
	goalFileParseCache.delete(filePath);
}

function invalidateGoalDirCache(root: string): void {
	goalDirListingCache.delete(root);
	goalPoolCache.delete(root);
}

export function ensureDirectory(ctx: GoalFileContext, relPath: string): void {
	ensureGoalStorageDirectory(ctx, relPath);
}

/** One metadata read suffices for existence and symlink checks; retain real IO errors. */
function statIfPresent(filePath: string): fs.Stats | undefined {
	try { return fs.lstatSync(filePath); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

export function atomicWriteGoalFile(ctx: GoalFileContext, rootRel: string, relPath: string, content: string, options: { replace?: boolean; goalId?: string } = {}): void {
	const bytes = Buffer.from(content, "utf8");
	if (bytes.length > MAX_CHECKED_GOAL_FILE_BYTES) throw new Error("Goal file exceeds the checked read size limit.");
	// A scoped goal lock already required this root to exist. The atomic writer
	// still validates ancestors; if it disappeared, fail rather than recreate it.
	if (rootRel !== GOALS_DIR || !isOwnedPoolWriter(ctx, options.goalId)) ensureDirectory(ctx, rootRel);
	const filePath = resolveGoalPath(ctx, rootRel, relPath);
	if (rootRel === GOALS_DIR) withPoolMutation(ctx, () => atomicWriteRegularFile(ctx.cwd, filePath, bytes, options), options.goalId);
	else atomicWriteRegularFile(ctx.cwd, filePath, bytes, options);
	invalidateGoalPathCaches(filePath);
	invalidateGoalDirCache(goalStoragePath(ctx, rootRel));
}

export function safeUnlinkGoalFile(ctx: GoalFileContext, rootRel: string, relPath: string, _goalId?: string): void {
	return withPoolMutation(ctx, () => {
	if (rootRel === GOALS_DIR && !isSafeActivePath(ctx, relPath)) {
		throw new Error(`Refusing to unlink invalid active goal path: ${relPath}`);
	}
	const filePath = resolveGoalPath(ctx, rootRel, relPath);
	assertSafeFileAncestors(ctx.cwd, filePath);
	const stat = statIfPresent(filePath);
	if (stat && stat.isFile()) {
		fs.unlinkSync(filePath);
		invalidateGoalPathCaches(filePath);
		invalidateGoalDirCache(goalStoragePath(ctx, rootRel));
	}

	});
}

/**
 * Parse goal-file text and remember the result in the parse cache. Text that
 * is not even a JSON object is not cached; text that is valid but holds no
 * usable goal is cached as null, so it is not re-read until the file changes.
 */
function parseAndCache(filePath: string, mtimeMs: number, size: number, content: string, file?: RegularFileIdentity & {bytes: Buffer}): GoalRecord | null {
	const parsed = parseGoalFileContent(content, file && (goal => {
		const receipt = createHash("sha256").update(JSON.stringify([filePath, file.dev, file.ino])).update(file.bytes).digest("hex");
		const previous = goalFileParseCache.get(filePath)?.parsed;
		if (previous && legacyReceipt(previous) === receipt) goal.createdAt = previous.createdAt;
		Object.assign(goal, {[legacyFileReceipt]: receipt});
	}));
	if (parsed === undefined) return null;
	goalFileParseCache.set(filePath, { mtimeMs, size, parsed, identity: file ? {dev: file.dev, ino: file.ino, size: file.size, mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs} : undefined });
	return parsed;
}

export function parseGoalFile(filePath: string): GoalRecord | null {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(filePath);
	} catch {
		goalFileParseCache.delete(filePath);
		return null;
	}
	if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_CHECKED_GOAL_FILE_BYTES) return null;
	const cached = goalFileParseCache.get(filePath);
	if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
		return cached.parsed;
	}
	let content: string;
	try {
		content = fs.readFileSync(filePath, "utf8");
	} catch {
		return null;
	}
	return parseAndCache(filePath, stat.mtimeMs, stat.size, content);
}

/**
 * Fresh goal-file parse for paths that must distinguish malformed content
 * (null) from an lstat/read failure (throw). It always reads the current
 * bytes through one checked descriptor, then refreshes the parse cache.
 */
export function parseGoalFileChecked(ctx: GoalFileContext, filePath: string): GoalRecord | null {
	return readGoalFileSnapshotChecked(ctx, filePath).goal;
}

/** Bounded parse tied to the exact regular-file descriptor whose bytes it returns. */
export function readGoalFileSnapshotChecked(ctx: GoalFileContext, filePath: string): GoalFileSnapshot {
	const file = readRegularFile(ctx.cwd, filePath, MAX_CHECKED_GOAL_FILE_BYTES);
	return {
		identity: file,
		bytes: file.bytes,
		goal: parseAndCache(filePath, file.mtimeMs, file.size, file.bytes.toString("utf8"), file),
	};
}

export function sameGoalFileSnapshot(left: GoalFileSnapshot, right: GoalFileSnapshot): boolean {
	return sameRegularFile(left.identity, right.identity) && left.bytes.equals(right.bytes);
}

/**
 * Archival cannot safely publish a remove-only snapshot delta: a successor may
 * claim the just-vacated active pathname at any time. Drop both derived
 * snapshot generations so the next pool read scans authoritative files and
 * cannot hide that successor.
 */
function discardArchivedPoolSnapshots(ctx: GoalFileContext, filePath: string): void {
	invalidateGoalPathCaches(filePath);
	const root = goalStoragePath(ctx, GOALS_DIR);
	invalidateGoalPoolCache();
	invalidateGoalDirCache(root);
	for (const snapshotPath of [goalPoolSnapshotPath(ctx), poolSnapshotLegacyPath(root)]) {
		try {
			assertSafeFileAncestors(ctx.cwd, snapshotPath);
			fs.unlinkSync(snapshotPath);
		} catch {
			// Snapshots are derived. The authoritative goals-directory rename has
			// already changed its mtime, so a surviving snapshot will fail freshness
			// validation; never turn committed archival into a reported failure.
		}
	}
}


export function writeActiveGoalFile(ctx: GoalFileContext, current: GoalRecord): GoalRecord {
	const activePath = activePathForGoal(ctx, current);
	const next = sanitizeGoalPaths(ctx, { ...current, activePath, updatedAt: nowIso() });
	atomicWriteGoalFile(ctx, GOALS_DIR, activePath, serializeGoalFile(next), {goalId: next.id});
	return next;
}

export function recoveredArchivedGoal(ctx: GoalFileContext, current: GoalRecord, archivedAt: string, archivedPath = archivedPathForGoal(ctx, current)): GoalRecord {
	const next = sanitizeGoalPaths(ctx, { ...current, archivedPath, updatedAt: archivedAt });
	delete next.activePath;
	return next;
}
/**
 * Archive the active goal file whose bytes and identity the caller validated
 * (normally under the goal lock) as `expectedSource`; without one, the file
 * as read at the start of archival must still describe `current`.
 *
 * The archive is published first, without clobbering an existing archive, so
 * a crash always leaves the active record or its archive visible. Then the
 * exact active inode is claimed by renaming it into a private directory and
 * compared with `expectedSource`; a replacement written by another writer is
 * restored (never deleted) and the archive fails. A byte-exact archive left
 * by an interrupted earlier attempt is adopted instead of failing every retry.
 * Committed archival never turns into a failure: a private claim that cannot
 * be removed is reported through `onCleanupFailure` for manual cleanup.
 */
export function archiveGoalFile(
	ctx: GoalFileContext,
	current: GoalRecord,
	expectedSource?: GoalFileSnapshot,
	onCleanupFailure: (error: unknown, quarantinePath: string) => void = () => {},
): GoalRecord {
	return withPoolMutation(ctx, () => {
	if (!isSafeActivePath(ctx, current.activePath)) {
		throw new Error(`Cannot archive goal ${current.id}: active path is missing or unsafe.`);
	}
	const sourcePath = resolveGoalPath(ctx, GOALS_DIR, current.activePath);
	const observed = readGoalFileSnapshotChecked(ctx, sourcePath);
	// Without a caller-validated snapshot, archive the bytes observed now.
	expectedSource ??= observed;
	if (!sameGoalFileSnapshot(observed, expectedSource)) {
		throw new Error(`Cannot archive goal ${current.id}: active file changed before archival.`);
	}
	const sourceRevision = expectedSource.goal?.revision ?? 0;
	const currentRevision = current.revision ?? 0;
	if (
		!expectedSource.goal
		|| expectedSource.goal.id !== current.id
		|| expectedSource.goal.activePath !== current.activePath
		|| (currentRevision !== sourceRevision && currentRevision !== sourceRevision + 1)
	) {
		throw new Error(`Cannot archive goal ${current.id}: active file no longer matches.`);
	}
	const archivedPath = archivedPathForGoal(ctx, current);
	let next = sanitizeGoalPaths(ctx, { ...current, archivedPath, updatedAt: nowIso() });
	delete next.activePath;
	try {
		atomicWriteGoalFile(ctx, ARCHIVED_GOALS_DIR, archivedPath, serializeGoalFile(next), { replace: false });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		// A crash may have published this exact logical archive before removing the
		// active name. Accept only a byte-exact reconstruction using the archive's
		// persisted timestamp; unrelated collisions remain hard failures.
		const existing = readGoalFileSnapshotChecked(ctx, resolveGoalPath(ctx, ARCHIVED_GOALS_DIR, archivedPath));
		if (!existing.goal) throw error;
		const expectedExisting = recoveredArchivedGoal(ctx, current, existing.goal.updatedAt, archivedPath);
		if (existing.bytes.equals(Buffer.from(serializeGoalFile(expectedExisting), "utf8"))) {
			next = existing.goal;
		} else if (existing.goal.id === current.id && current.archivedPath === undefined) {
			// An earlier publish-before-remove attempt may have archived an older
			// version at the timestamp-derived name. Preserve it and publish this
			// version at a deterministic content-qualified name so the failed
			// attempt cannot poison every retry.
			const suffix = createHash("sha256").update(serializeGoalFile(current)).digest("hex").slice(0, 16);
			const qualifiedPath = archivedPath.endsWith(".md") ? `${archivedPath.slice(0, -3)}_${suffix}.md` : `${archivedPath}_${suffix}`;
			next = sanitizeGoalPaths(ctx, { ...next, archivedPath: qualifiedPath });
			try {
				atomicWriteGoalFile(ctx, ARCHIVED_GOALS_DIR, qualifiedPath, serializeGoalFile(next), { replace: false });
			} catch (qualifiedError) {
				if ((qualifiedError as NodeJS.ErrnoException).code !== "EEXIST") throw qualifiedError;
				const qualifiedExisting = readGoalFileSnapshotChecked(ctx, resolveGoalPath(ctx, ARCHIVED_GOALS_DIR, qualifiedPath));
				if (!qualifiedExisting.goal) throw qualifiedError;
				const expectedQualified = recoveredArchivedGoal(ctx, current, qualifiedExisting.goal.updatedAt, qualifiedPath);
				if (!qualifiedExisting.bytes.equals(Buffer.from(serializeGoalFile(expectedQualified), "utf8"))) throw qualifiedError;
				next = qualifiedExisting.goal;
			}
		} else {
			throw error;
		}
	}

	// Claim the exact inode read above; a replacement is restored and reported
	// instead of being deleted by pathname.
	const claim = claimRegularFile(ctx.cwd, sourcePath, MAX_CHECKED_GOAL_FILE_BYTES, "archive");
	if (!sameRegularFile(expectedSource.identity, claim.file) || !expectedSource.bytes.equals(claim.file.bytes)) {
		try {
			restoreClaimedRegularFile(ctx.cwd, sourcePath, claim);
		} catch {
			// A successor owns the canonical path. Preserve the mismatched private
			// claim for manual recovery and never overwrite or delete the successor.
		}
		throw new Error(`Cannot archive goal ${current.id}: active file changed while being claimed.`);
	}
	try {
		discardClaimedRegularFile(ctx.cwd, claim);
	} catch (error) {
		// Archive publication and the exact-inode claim are already committed.
		// Keep the private name for manual cleanup instead of inviting a retry
		// that cannot find the removed active source.
		try {
			onCleanupFailure(error, claim.quarantinePath);
		} catch {}
	}
	discardArchivedPoolSnapshots(ctx, sourcePath);
	return next;

	});
}

/** Read a ledger archive hint only when its exact incarnation matches. */
export function archivedUsageOwnerAtPath(ctx: GoalFileContext, owner: GoalRecord, rel: string | undefined): GoalRecord | null {
		if (!isSafeArchivedPath(ctx, rel)) return null;
		try {
			const record = readGoalFileSnapshotChecked(ctx, resolveGoalPath(ctx, ARCHIVED_GOALS_DIR, rel)).goal;
			return record?.id === owner.id && record.createdAt === owner.createdAt && !record.activePath && record.archivedPath === rel ? record : null;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
}

/** Caller holds the goal lock. Prefer verified ledger paths; scan only on a miss. */
export function archivedUsageOwner(ctx: GoalFileContext, owner: GoalRecord, hints: (string | undefined)[]): GoalRecord | null {
	for (const hint of new Set(hints)) {
		const match = archivedUsageOwnerAtPath(ctx, owner, hint);
		if (match) return match;
	}
	const dir = goalStoragePath(ctx, ARCHIVED_GOALS_DIR);
	let entries: fs.Dirent[];
	try {
		assertSafeFileAncestors(ctx.cwd, path.join(dir, "entry"));
		entries = fs.readdirSync(dir, {withFileTypes: true});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	// Only generated archive names can be rediscovered without a path hint.
	// safeIdPart contains no regexp metacharacters outside a character class.
	const plausible = new RegExp(`^goal_-?[0-9]+_${safeIdPart(owner.id)}(?:_(?:recovery_)?[0-9a-f]{16})?\\.md$`);
	let found: GoalRecord | null = null;
	for (const entry of entries) {
		if (!entry.isFile() || !plausible.test(entry.name)) continue;
		const match = archivedUsageOwnerAtPath(ctx, owner, `${ARCHIVED_GOALS_DIR}/${entry.name}`);
		if (!match) continue;
		if (found) throw new Error("Multiple archives match this goal incarnation; refusing to guess.");
		found = match;
	}
	return found;
}

function restoreRecoveryClaim(ctx: GoalFileContext, claim: RecoveryGoalFileClaim): void {
	return withPoolMutation(ctx, () => {
	assertSafeFileAncestors(ctx.cwd, claim.sourcePath);
	assertSafeFileAncestors(ctx.cwd, claim.backupPath);
	try {
		fs.lstatSync(claim.sourcePath);
		return; // A successor owns the canonical name; leave it untouched.
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	// Keep the permanent backup and restore the active name as another hard link.
	fs.linkSync(claim.backupPath, claim.sourcePath);
	invalidateGoalPathCaches(claim.sourcePath);
	invalidateGoalDirCache(goalStoragePath(ctx, GOALS_DIR));

	});
}

/**
 * Move a completed active record into a permanent recovery backup: publish the
 * backup as a no-clobber hard link first, then claim and remove exactly the
 * validated active inode. A crash from the link onward leaves the active
 * name, the backup, or both, so a retry never depends on a random private
 * name; a successor that appears at the active path is never removed.
 */
export function claimGoalFileForRecovery(
	ctx: GoalFileContext,
	current: GoalRecord,
	expected: GoalFileSnapshot,
	backupPath: string,
): RecoveryGoalFileClaim {
	return withPoolMutation(ctx, () => {
	if (!isSafeActivePath(ctx, current.activePath)) {
		throw new Error(`Cannot archive goal ${current.id}: active path is missing or unsafe.`);
	}
	const source = resolveGoalPath(ctx, GOALS_DIR, current.activePath);
	const beforeLink = readGoalFileSnapshotChecked(ctx, source);
	if (!sameGoalFileSnapshot(beforeLink, expected)) {
		throw new Error(`Active goal ${current.id} changed after its recovery backup was prepared.`);
	}
	assertSafeFileAncestors(ctx.cwd, backupPath);
	fs.linkSync(source, backupPath);
	const snapshot = readGoalFileSnapshotChecked(ctx, backupPath);
	if (!sameGoalFileSnapshot(snapshot, expected)) {
		throw new Error(`Recovery backup for ${current.id} changed during publication.`);
	}
	const sourceClaim = claimRegularFile(ctx.cwd, source, MAX_CHECKED_GOAL_FILE_BYTES, "recovery-backup");
	try {
		if (!sameRegularFile(sourceClaim.file, snapshot.identity) || !sourceClaim.file.bytes.equals(snapshot.bytes)) {
			throw new Error(`Active goal ${current.id} changed while recovery claimed it.`);
		}
		discardClaimedRegularFile(ctx.cwd, sourceClaim);
	} catch (error) {
		try {
			restoreClaimedRegularFile(ctx.cwd, source, sourceClaim);
		} catch {
			// The permanent backup remains available to a marker-driven retry.
		}
		throw error;
	}
	invalidateGoalPathCaches(source);
	invalidateGoalDirCache(goalStoragePath(ctx, GOALS_DIR));
	return { sourcePath: source, backupPath, snapshot };

	});
}

/**
 * Archive a record claimed by claimGoalFileForRecovery at a fixed archive path
 * and timestamp, so a retry reproduces the same bytes. A byte-exact archive
 * left by an interrupted attempt is adopted; a successor at the active path
 * stops the archive and the claim is restored.
 */
export function archiveClaimedGoalFile(
	ctx: GoalFileContext,
	current: GoalRecord,
	claim: RecoveryGoalFileClaim,
	archivedAt = nowIso(),
	archivedPath = archivedPathForGoal(ctx, current),
): GoalRecord {
	return withPoolMutation(ctx, () => {
	const currentBackup = readGoalFileSnapshotChecked(ctx, claim.backupPath);
	if (!sameGoalFileSnapshot(currentBackup, claim.snapshot)) {
		throw new Error(`Recovery backup for ${current.id} changed before archival.`);
	}
	const next = recoveredArchivedGoal(ctx, current, archivedAt, archivedPath);
	const archiveBytes = Buffer.from(serializeGoalFile(next), "utf8");
	const assertNoSuccessor = (when: string): void => {
		try {
			const successor = readGoalFileSnapshotChecked(ctx, claim.sourcePath).goal;
			if (successor && successor.id === current.id && !legacyReceipt(successor) && successor.createdAt !== current.createdAt) return;
			throw new Error(`A successor appeared at the active path for ${current.id} ${when}.`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	};
	try {
		assertNoSuccessor("before archival");
		try {
			atomicWriteGoalFile(ctx, ARCHIVED_GOALS_DIR, archivedPath, archiveBytes.toString("utf8"), { replace: false });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const existing = readRegularFile(ctx.cwd, resolveGoalPath(ctx, ARCHIVED_GOALS_DIR, archivedPath), MAX_CHECKED_GOAL_FILE_BYTES);
			if (!existing.bytes.equals(archiveBytes)) throw error;
		}
		assertNoSuccessor("during archival");
	} catch (error) {
		try {
			restoreRecoveryClaim(ctx, claim);
		} catch {
			// The permanent backup remains recoverable; never overwrite a successor.
		}
		throw error;
	}
	discardArchivedPoolSnapshots(ctx, claim.sourcePath);
	return next;

	});
}

export function mergeGoalPromptFromDisk(ctx: GoalFileContext, current: GoalRecord): GoalRecord {
	if (!isSafeActivePath(ctx, current.activePath)) return current;
	// The editable prompt must be read from the current active file.
	try {
		const parsed = parseGoalFileChecked(ctx, resolveGoalPath(ctx, GOALS_DIR, current.activePath));
		if (!parsed) return current;
		return { ...current, objective: parsed.objective };
	} catch {
		return current;
	}
}

// ── Pool scan ───────────────────────────────────────────────────────────────

/**
 * Whether a goals dir can be scanned. A symlinked root is refused for an
 * external pool and treated as empty otherwise. Shared by the sync and async scans.
 */
function checkScanRoot(ctx: GoalFileContext, root: string, rootStat: fs.Stats): "scan" | "empty" {
	if (!rootStat.isSymbolicLink()) return "scan";
	if (isExternalGoalStorage(ctx)) throw new Error(`Goal root is a symlink: ${root}`);
	return "empty";
}

function activeGoalNames(names: string[]): string[] {
	return names.filter(isActiveGoalFileName).sort((a, b) => a.localeCompare(b));
}

/** Pool entry for a parsed file: open goals only, with the path pinned to its real location. */
function poolEntry(ctx: GoalFileContext, parsed: GoalRecord | null, relPath: string): GoalRecord | null {
	if (!parsed || parsed.status === "complete") return null;
	return sanitizeGoalPaths(ctx, { ...parsed, activePath: relPath });
}

function poolFromEntries(goals: Iterable<GoalRecord | null>): Map<string, GoalRecord> {
	const pool = new Map<string, GoalRecord>();
	for (const goal of goals) {
		if (goal) pool.set(goal.id, goal);
	}
	return pool;
}

/** Uncached full scan (used when the zero-op pool cache is empty). */
function scanActiveGoalFiles(ctx: GoalFileContext, root: string, options: { surfaceIoErrors?: boolean } = {}): Map<string, GoalRecord> {
	let names: string[];
	try {
		const rootStat = fs.lstatSync(root);
		if (checkScanRoot(ctx, root, rootStat) === "empty") return new Map();
		const cached = goalDirListingCache.get(root);
		if (cached && cached.mtimeMs === rootStat.mtimeMs) names = cached.names;
		else {
			names = activeGoalNames(fs.readdirSync(root));
			goalDirListingCache.set(root, { mtimeMs: rootStat.mtimeMs, names });
		}
	} catch (error) {
		if (options.surfaceIoErrors || isExternalGoalStorage(ctx)) throw error;
		return new Map();
	}
	return poolFromEntries(names.map((name) => {
		const relPath = `${GOALS_DIR}/${name}`;
		if (!isSafeActivePath(ctx, relPath)) return null;
		try {
			return poolEntry(ctx, parseGoalFileChecked(ctx, resolveGoalPath(ctx, GOALS_DIR, relPath)), relPath);
		} catch (error) {
			if (options.surfaceIoErrors) throw error;
			return null;
		}
	}));
}

export function refreshActiveGoalPoolSnapshot(ctx: GoalFileContext): boolean {
	const root = goalStoragePath(ctx, GOALS_DIR);
	invalidateGoalPoolCache();
	let generation = readPoolGeneration(ctx);
	if (!generation) {
		// An older pool may have no generation. Publish one through the same
		// writer protocol; an outstanding marker still keeps reads fail-closed.
		withPoolMutation(ctx, () => {});
		generation = readPoolGeneration(ctx);
	}
	const pool = scanActiveGoalFiles(ctx, root, { surfaceIoErrors: true });
	goalPoolCache.set(root, pool);
	const goals = Array.from(pool.values());
	const evidence = generation ? poolFileEvidence(ctx, goals) : null;
	if (!generation || !evidence || generation !== readPoolGeneration(ctx)) return false;
	writePoolSnapshotSyncChecked(ctx, root, goals, goals.some(goal => !!legacyReceipt(goal)), generation, evidence);
	return true;
}

/**
 * Parallel scan: fs.promises readdir plus per-file stat/read in parallel,
 * seeding the parse cache so later sync reads hit it. Used by session startup.
 */
async function scanActiveGoalFilesAsync(ctx: GoalFileContext, root: string): Promise<Map<string, GoalRecord>> {
	let names: string[];
	try {
		const rootStat = await fs.promises.lstat(root);
		if (checkScanRoot(ctx, root, rootStat) === "empty") return new Map();
		names = activeGoalNames(await fs.promises.readdir(root));
	} catch (error) {
		if (isExternalGoalStorage(ctx)) throw error;
		return new Map();
	}
	return poolFromEntries(await Promise.all(names.map(async (name): Promise<GoalRecord | null> => {
		const relPath = `${GOALS_DIR}/${name}`;
		if (!isSafeActivePath(ctx, relPath)) return null;
		const abs = resolveGoalPath(ctx, GOALS_DIR, relPath);
		try {
			const file = await readRegularFileAsync(ctx.cwd, abs, MAX_CHECKED_GOAL_FILE_BYTES);
			return poolEntry(ctx, parseAndCache(abs, file.mtimeMs, file.size, file.bytes.toString("utf8"), file), relPath);
		} catch {
			return null;
		}
	})));
}

/** Descriptor identities bind cached records to the bytes read during a scan. */
function poolFileEvidence(ctx: GoalFileContext, goals: readonly GoalRecord[]): Record<string, RegularFileIdentity> | null {
	const files: Record<string, RegularFileIdentity> = {};
	try {
		for (const goal of goals) {
			if (!isSafeActivePath(ctx, goal.activePath)) return null;
			const file = resolveGoalPath(ctx, GOALS_DIR, goal.activePath);
			const cached = goalFileParseCache.get(file);
			const identity = cached?.identity;
			if (!identity || !cached?.parsed || JSON.stringify(poolEntry(ctx, cached.parsed, goal.activePath)) !== JSON.stringify(goal)) return null;
			assertSafeFileAncestors(ctx.cwd, file);
			const now = fs.lstatSync(file);
			if (!now.isFile() || now.isSymbolicLink() || now.dev !== identity.dev || now.ino !== identity.ino || now.size !== identity.size || now.mtimeMs !== identity.mtimeMs || now.ctimeMs !== identity.ctimeMs) return null;
			files[goal.activePath] = identity;
		}
		return files;
	} catch { return null; }
}

function snapshotFilesMatch(ctx: GoalFileContext, snapshot: {goals: GoalRecord[]; files: Record<string, RegularFileIdentity>}): boolean {
	try {
		return snapshot.goals.every(goal => {
			if (!isSafeActivePath(ctx, goal.activePath)) return false;
			const expected = snapshot.files[goal.activePath];
			if (!expected) return false;
			const file = resolveGoalPath(ctx, GOALS_DIR, goal.activePath);
			assertSafeFileAncestors(ctx.cwd, file);
			const now = fs.lstatSync(file);
			return now.isFile() && !now.isSymbolicLink() && now.dev === expected.dev && now.ino === expected.ino && now.size === expected.size && now.mtimeMs === expected.mtimeMs && now.ctimeMs === expected.ctimeMs;
		});
	} catch { return false; }
}

/** Serve a cold snapshot only when the goals directory is unchanged. */
function readPoolWithSnapshotSync(ctx: GoalFileContext, root: string, generation: string | null): Map<string, GoalRecord> {
	let rootStat: fs.Stats | null = null;
	try {
		rootStat = fs.lstatSync(root);
	} catch {
		rootStat = null;
	}
	if (rootStat && !rootStat.isSymbolicLink()) {
		const snapshot = generation ? readPoolSnapshotSync(ctx, root) : null;
		if (snapshot && snapshot.generation === generation && snapshot.dirMtimeMs === rootStat.mtimeMs && snapshotMatchesDirSync(root, snapshot) && snapshotFilesMatch(ctx, snapshot) && generation === readPoolGeneration(ctx)) {
			return poolFromSnapshot(snapshot);
		}
	}
	const pool = scanActiveGoalFiles(ctx, root);
	if (generation && generation === readPoolGeneration(ctx)) writePoolSnapshotSync(ctx, root, Array.from(pool.values()), Array.from(pool.values()).some(goal => !!legacyReceipt(goal)), generation, poolFileEvidence(ctx, Array.from(pool.values())) ?? {});
	return pool;
}

async function readPoolWithSnapshotAsync(ctx: GoalFileContext, root: string, generation: string | null): Promise<Map<string, GoalRecord>> {
	let rootStat: fs.Stats | null = null;
	try {
		rootStat = await fs.promises.lstat(root);
	} catch {
		rootStat = null;
	}
	if (rootStat && !rootStat.isSymbolicLink()) {
		const snapshot = generation ? await readPoolSnapshotAsync(ctx, root) : null;
		if (snapshot && snapshot.generation === generation && snapshot.dirMtimeMs === rootStat.mtimeMs && await snapshotMatchesDirAsync(root, snapshot) && snapshotFilesMatch(ctx, snapshot) && generation === readPoolGeneration(ctx)) {
			return poolFromSnapshot(snapshot);
		}
	}
	const pool = await scanActiveGoalFilesAsync(ctx, root);
	if (generation && generation === readPoolGeneration(ctx)) await writePoolSnapshotAsync(ctx, root, Array.from(pool.values()), Array.from(pool.values()).some(goal => !!legacyReceipt(goal)), generation, poolFileEvidence(ctx, Array.from(pool.values())) ?? {});
	return pool;
}

export function readActiveGoalPoolView(ctx: GoalFileContext): ReadonlyMap<string, GoalRecord> {
	const root = goalStoragePath(ctx, GOALS_DIR);
	const cached = goalPoolCache.get(root);
	if (cached) return cached;
	const pool = readPoolWithSnapshotSync(ctx, root, readPoolGeneration(ctx));
	goalPoolCache.set(root, pool);
	return pool;
}

export function readActiveGoalPool(ctx: GoalFileContext): Map<string, GoalRecord> {
	return new Map(readActiveGoalPoolView(ctx));
}

/**
 * Forced rescan for /goal-refresh. A plain cold read can serve the persisted
 * snapshot when the goals folder looks unchanged, which hides an in-place edit
 * to a goal file. This drops the caches for this root, rescans every file,
 * rewrites the snapshot, and fills the pool cache.
 */
export function refreshActiveGoalPool(ctx: GoalFileContext): Map<string, GoalRecord> {
	const root = goalStoragePath(ctx, GOALS_DIR);
	goalPoolCache.delete(root);
	goalDirListingCache.delete(root);
	for (const cachedPath of [...goalFileParseCache.keys()]) {
		if (cachedPath === root || cachedPath.startsWith(root + path.sep)) goalFileParseCache.delete(cachedPath);
	}
	const generation = readPoolGeneration(ctx);
	const pool = scanActiveGoalFiles(ctx, root);
	if (generation && generation === readPoolGeneration(ctx)) writePoolSnapshotSync(ctx, root, Array.from(pool.values()), Array.from(pool.values()).some(goal => !!legacyReceipt(goal)), generation, poolFileEvidence(ctx, Array.from(pool.values())) ?? {});
	goalPoolCache.set(root, pool);
	return new Map(pool);
}

/**
 * Async pool read for session startup (loadState). Serves the zero-op pool
 * cache when present; a cold read fills it, so the sync reads that follow
 * (reconcile, get_goal, prompts) cost nothing.
 */
export async function readActiveGoalPoolAsync(ctx: GoalFileContext): Promise<Map<string, GoalRecord>> {
	const root = goalStoragePath(ctx, GOALS_DIR);
	const cachedPool = goalPoolCache.get(root);
	if (cachedPool) return new Map(cachedPool);
	const pool = await readPoolWithSnapshotAsync(ctx, root, readPoolGeneration(ctx));
	goalPoolCache.set(root, pool);
	return new Map(pool);
}
