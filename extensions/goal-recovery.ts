import {withPoolMutation} from "./storage/goal-pool-generation.ts";
import { goalStoragePath, goalPoolSnapshotPath, ensureGoalStorageDirectory } from "./storage/goal-root.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { t, tn } from "./i18n/index.ts";
import { commandPaths, type GoalCommands } from "./goal-controls.ts";
/**
 * /goal-recovery — read-only storage/recovery report + guarded repair.
 *
 * Reliability campaign 2026-08-09. The report scans these failure classes:
 *   - malformed goal files (active_goal_*.md that do not parse);
 *   - malformed ledger lines (counted by the ledger reader);
 *   - stale locks and ownership gates (.pi/goals/.locks/* whose owner pid is
 *     dead or whose payload is malformed — left behind by crashed sessions;
 *     a live owner is never stale, however old its lock);
 *   - orphaned snapshot data (pool-snapshot goals with no matching file);
 *   - completed records stranded at active paths by a crash or a failed
 *     archive, which the pool no longer shows;
 *   - recovery-ledger markers left when such a record was archived but its
 *     ledger backfill did not finish.
 *
 * Everything is read-only by default. Repair operations (stale-lock removal,
 * stranded-completion archival with ledger backfill, snapshot refresh) require
 * an explicit confirmation and back the affected files up first: lock bytes
 * are copied, and a stranded completed record is hard-linked into a permanent
 * backup before its active name is removed. A stale lock is removed only
 * under its ownership gate after its bytes and identity revalidate. Abandoned
 * gates are reported but never removed automatically: removing the guard
 * safely would itself need a guard, so they are an offline repair once every
 * Goal X writer has stopped. Every failed repair is returned with its
 * operation and stage. Malformed goal files and malformed ledger lines are
 * reported but never rewritten automatically — rewriting user-owned data is
 * deliberately out of scope (and automatic ledger rewriting is a documented
 * non-goal of the reliability campaign).
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { GOALS_DIR, isSafeActivePath, isSafeArchivedPath } from "./storage/goal-paths.ts";
import { legacyReceipt, pendingLedgerFileName, RECOVERY_LEDGER_PENDING_DIR } from "./storage/goal-files.ts";
import { readGoalLedger, readGoalLedgerForGoal, type GoalLedgerEvent } from "./goal-ledger-core.ts";
import { appendRecoveryLedgerEvents } from "./goal-ledger-sink.ts";
import type { GoalRecord } from "./goal-record.ts";
import {
	acquireGoalLock,
	GOAL_LOCK_DIR,
	GoalLockRecoveryError,
	inspectGoalLock,
	inspectGoalLockGate,
	recoverStaleGoalLock,
	withGoalLock,
} from "./storage/goal-lock.ts";
import {
	ARCHIVED_GOALS_DIR,
	archiveClaimedGoalFile,
	archivedPathForGoal,
	claimGoalFileForRecovery,
	MAX_CHECKED_GOAL_FILE_BYTES,
	MAX_CHECKED_POOL_SNAPSHOT_BYTES,
	parseGoalFileChecked,
	readGoalFileSnapshotChecked,
	recoveredArchivedGoal,
	refreshActiveGoalPoolSnapshot,
	resolveGoalPath,
	serializeGoalFile,
	type GoalFileContext,
	type RecoveryGoalFileClaim,
} from "./storage/goal-files.ts";
import {
	assertSafeFileAncestors,
	atomicWriteRegularFile,
	claimRegularFile,
	discardClaimedRegularFile,
	readRegularFile,
	restoreClaimedRegularFile,
	sameRegularFile,
} from "./storage/safe-fs.ts";

export { GOALS_DIR };
export const RECOVERY_BACKUP_DIR = ".pi/goals/.recovery-backup";
export { RECOVERY_LEDGER_PENDING_DIR };
const MAX_RECOVERY_LEDGER_MARKER_BYTES = 64 * 1024;

interface MalformedGoalFileEntry {
	relPath: string;
	error: string;
}

interface StaleLockEntry {
	fileName: string;
	pid: number;
	startedAt: string;
	ageMs: number;
}

interface OrphanedSnapshotEntry {
	goalId: string;
	activePath: string;
}

export interface CompletedActiveGoalEntry {
	goalId: string;
	activePath: string;
	identity: {dev: number; ino: number};
	sha256: string;
}

export interface PendingRecoveryLedgerEntry {
	fileName: string;
	goalId: string;
	activePath?: string;
	archivePath: string;
	archiveSha256: string;
	backupPath: string;
	sourceSha256: string;
	completedAt: string;
	archivedAt: string;
	createdAt?: string;
}

interface RecoveryReport {
	scannedAt: string;
	malformedGoalFiles: MalformedGoalFileEntry[];
	malformedLedgerLines: number;
	staleLocks: StaleLockEntry[];
	abandonedGates: StaleLockEntry[];
	orphanedSnapshotGoals: OrphanedSnapshotEntry[];
	completedActiveGoals: CompletedActiveGoalEntry[];
	pendingRecoveryLedger: PendingRecoveryLedgerEntry[];
	healthy: boolean;
}

export interface RecoveryRepairFailure {
	operation: "prepare_backup" | "remove_abandoned_gate" | "remove_stale_lock" | "archive_completed_goal" | "append_recovery_ledger" | "refresh_pool_snapshot";
	stage: string;
	target: string;
	message: string;
}

interface RecoveryRepairResult {
	applied: string[];
	failures: RecoveryRepairFailure[];
	backupDir: string | null;
	confirmed: boolean;
}

function recoveryFailureMessage(error: unknown): string {
	if (error instanceof AggregateError) {
		const details = error.errors.map(recoveryFailureMessage).join("; ");
		return details ? `${error.message}: ${details}` : error.message;
	}
	return error instanceof Error ? error.message : String(error);
}

function goalLockRecoveryFailure(error: unknown): GoalLockRecoveryError | null {
	if (error instanceof GoalLockRecoveryError) return error;
	if (error instanceof AggregateError) {
		if (error.cause instanceof GoalLockRecoveryError) return error.cause;
		for (const failure of error.errors) {
			const nested = goalLockRecoveryFailure(failure);
			if (nested) return nested;
		}
	}
	return null;
}

function safeLockName(goalId: string): string {
	return goalId.replace(/[^A-Za-z0-9._-]/g, "_");
}

function goalsDir(ctx: GoalFileContext): string {
	return goalStoragePath(ctx, GOALS_DIR);
}

function locksDir(ctx: GoalFileContext): string {
	return goalStoragePath(ctx, GOAL_LOCK_DIR);
}

function pendingLedgerDir(ctx: GoalFileContext): string {
	return goalStoragePath(ctx, RECOVERY_LEDGER_PENDING_DIR);
}


function sha256(bytes: Buffer | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** Markers name their backup by a logical path below the recovery backup directory. */
function resolveRecoveryBackupPath(ctx: GoalFileContext, relPath: string): string {
	if (!relPath || path.isAbsolute(relPath) || relPath.includes("\0")) {
		throw new Error(`Unsafe recovery backup path: ${relPath}`);
	}
	const root = goalStoragePath(ctx, RECOVERY_BACKUP_DIR);
	const absolutePath = goalStoragePath(ctx, relPath);
	const relative = path.relative(root, absolutePath);
	if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
		throw new Error(`Unsafe recovery backup path: ${relPath}`);
	}
	return absolutePath;
}

function recoveryBackupRelativePath(ctx: GoalFileContext, backupPath: string): string {
	const root = goalStoragePath(ctx, RECOVERY_BACKUP_DIR);
	const relative = path.relative(root, path.resolve(backupPath));
	if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
		throw new Error(`Recovery backup path escapes ${RECOVERY_BACKUP_DIR}: ${backupPath}`);
	}
	return path.posix.join(RECOVERY_BACKUP_DIR, ...relative.split(path.sep));
}

interface PendingRecoveryLedgerSnapshot {
	entry: PendingRecoveryLedgerEntry;
	filePath: string;
	bytes: Buffer;
	identity: { dev: number; ino: number };
}

function readPendingRecoveryLedgerMarker(ctx: GoalFileContext, fileName: string): PendingRecoveryLedgerSnapshot {
	if (path.basename(fileName) !== fileName || !/^[a-f0-9]{64}\.json$/.test(fileName)) {
		throw new Error(`Unsafe recovery-ledger marker name: ${fileName}`);
	}
	const filePath = path.join(pendingLedgerDir(ctx), fileName);
	const file = readRegularFile(ctx.cwd, filePath, MAX_RECOVERY_LEDGER_MARKER_BYTES);
	let parsed: unknown;
	try {
		parsed = JSON.parse(file.bytes.toString("utf8")) as unknown;
	} catch (error) {
		throw new Error(`Malformed recovery-ledger marker ${fileName}.`, { cause: error });
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Malformed recovery-ledger marker ${fileName}.`);
	}
	const value = parsed as Record<string, unknown>;
	if (
		typeof value.goalId !== "string"
		|| typeof value.archivePath !== "string"
		|| typeof value.archiveSha256 !== "string"
		|| !/^[a-f0-9]{64}$/.test(value.archiveSha256)
		|| typeof value.backupPath !== "string"
		|| typeof value.sourceSha256 !== "string"
		|| !/^[a-f0-9]{64}$/.test(value.sourceSha256)
		|| typeof value.completedAt !== "string"
		|| typeof value.archivedAt !== "string"
		|| (value.createdAt !== undefined && typeof value.createdAt !== "string")
		|| (value.activePath !== undefined && (typeof value.activePath !== "string" || !isSafeActivePath(ctx, value.activePath)))
		|| pendingLedgerFileName(value.goalId) !== fileName
		|| !isSafeArchivedPath(ctx, value.archivePath)
	) throw new Error(`Malformed recovery-ledger marker ${fileName}.`);
	resolveRecoveryBackupPath(ctx, value.backupPath);
	return {
		entry: {
			fileName,
			goalId: value.goalId,
			...(typeof value.activePath === "string" ? {activePath: value.activePath} : {}),
			archivePath: value.archivePath,
			archiveSha256: value.archiveSha256,
			backupPath: value.backupPath,
			sourceSha256: value.sourceSha256,
			completedAt: value.completedAt,
			archivedAt: value.archivedAt,
			...(typeof value.createdAt === "string" ? {createdAt: value.createdAt} : {}),
		},
		filePath,
		bytes: file.bytes,
		identity: file,
	};
}

function readdirIfPresent(ctx: GoalFileContext, dir: string): string[] {
	try {
		assertSafeFileAncestors(ctx.cwd, path.join(dir, ".recovery-scan"));
		return fs.readdirSync(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

function scanPendingRecoveryLedger(ctx: GoalFileContext): PendingRecoveryLedgerEntry[] {
	return readdirIfPresent(ctx, pendingLedgerDir(ctx))
		.filter((name) => name.endsWith(".json"))
		.sort((left, right) => left.localeCompare(right))
		.map((name) => readPendingRecoveryLedgerMarker(ctx, name).entry);
}

/**
 * Record, before anything moves, where a stranded completion will be archived
 * and with which bytes, so an interrupted repair resumes to the same archive
 * and the ledger backfill can be completed later. An existing marker for the
 * goal is reused only when it describes this exact record.
 */
function normalizeRecoveryRecord(current: GoalRecord, entry: PendingRecoveryLedgerEntry): GoalRecord {
	return {...current, updatedAt: entry.completedAt, ...(legacyReceipt(current) && entry.createdAt ? {createdAt: entry.createdAt} : {})};
}

function preparePendingRecoveryLedger(
	ctx: GoalFileContext,
	current: GoalRecord,
	sourceBytes: Buffer,
	archivedAt: string,
	backupPath: string,
): PendingRecoveryLedgerEntry {
	const goalId = current.id;
	const completedAt = current.updatedAt;
	const sourceSha256 = sha256(sourceBytes);
	const fileName = pendingLedgerFileName(goalId);
	ensureGoalStorageDirectory(ctx, RECOVERY_LEDGER_PENDING_DIR);
	try {
		const existing = readPendingRecoveryLedgerMarker(ctx, fileName).entry;
		const normalized = normalizeRecoveryRecord(current, existing);
		const expectedDigest = sha256(serializeGoalFile(recoveredArchivedGoal(ctx, normalized, existing.archivedAt, existing.archivePath)));
		if (
			existing.goalId !== goalId
			|| (existing.activePath !== undefined && existing.activePath !== current.activePath)
			|| existing.sourceSha256 !== sourceSha256
			|| existing.archiveSha256 !== expectedDigest
		) {
			throw new Error(`Recovery-ledger marker for ${goalId} conflicts with the completed record.`);
		}
		return existing;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	// Keep recovery publication distinct from the normal archive name, even
	// if another writer publishes that name after this marker is prepared.
	const preferredArchivePath = archivedPathForGoal(ctx, current);
	const suffix = `_recovery_${sourceSha256.slice(0, 16)}`;
	const archivePath = preferredArchivePath.endsWith(".md")
		? `${preferredArchivePath.slice(0, -3)}${suffix}.md`
		: `${preferredArchivePath}${suffix}`;
	const entry: PendingRecoveryLedgerEntry = {
		fileName,
		goalId,
		activePath: current.activePath,
		archivePath,
		archiveSha256: sha256(serializeGoalFile(recoveredArchivedGoal(ctx, current, archivedAt, archivePath))),
		backupPath: recoveryBackupRelativePath(ctx, backupPath),
		sourceSha256,
		completedAt,
		archivedAt,
		createdAt: current.createdAt,
	};
	atomicWriteRegularFile(ctx.cwd, path.join(pendingLedgerDir(ctx), fileName), Buffer.from(JSON.stringify(entry), "utf8"), { replace: false });
	return readPendingRecoveryLedgerMarker(ctx, fileName).entry;
}

/** Continue an interrupted claim from the permanent backup its marker names. */
function resumeRecoveryClaim(
	ctx: GoalFileContext,
	entry: PendingRecoveryLedgerEntry,
): { current: GoalRecord; claim: RecoveryGoalFileClaim } {
	return withPoolMutation(ctx, () => {
	const backupPath = resolveRecoveryBackupPath(ctx, entry.backupPath);
	const snapshot = readGoalFileSnapshotChecked(ctx, backupPath);
	if (sha256(snapshot.bytes) !== entry.sourceSha256) {
		throw new Error(`Recovery backup for ${entry.goalId} no longer matches its pending marker.`);
	}
	const parsed = snapshot.goal;
	const path = entry.activePath ?? parsed?.activePath;
	const current = parsed ? {...normalizeRecoveryRecord(parsed, entry), activePath: path} : null;
	if (
		!current
		|| current.id !== entry.goalId
		|| current.status !== "complete"
		|| !isSafeActivePath(ctx, current.activePath)
	) throw new Error(`Recovery backup for ${entry.goalId} is not the completed active record named by its marker.`);
	if (sha256(serializeGoalFile(recoveredArchivedGoal(ctx, current, entry.archivedAt, entry.archivePath))) !== entry.archiveSha256) {
		throw new Error(`Recovery marker for ${entry.goalId} no longer matches its archived record.`);
	}
	const sourcePath = resolveGoalPath(ctx, GOALS_DIR, current.activePath);
	try {
		// The active name may still be a second link to the backup inode.
		const active = readGoalFileSnapshotChecked(ctx, sourcePath);
		if (!sameRegularFile(active.identity, snapshot.identity) || !active.bytes.equals(snapshot.bytes)) {
			const successor = active.goal;
			if (successor && successor.id === current.id && !legacyReceipt(successor) && successor.createdAt !== current.createdAt)
				return {current, claim: {sourcePath, backupPath, snapshot}};
			throw new Error(`A successor owns the active path for ${entry.goalId}.`);
		}
		const duplicate = claimRegularFile(ctx.cwd, sourcePath, MAX_CHECKED_GOAL_FILE_BYTES, "recovery-resume");
		if (!sameRegularFile(duplicate.file, snapshot.identity) || !duplicate.file.bytes.equals(snapshot.bytes)) {
			try {
				restoreClaimedRegularFile(ctx.cwd, sourcePath, duplicate);
			} catch {
				// Preserve the private claim if a successor won the canonical name.
			}
			throw new Error(`The restored active path for ${entry.goalId} changed while recovery reclaimed it.`);
		}
		discardClaimedRegularFile(ctx.cwd, duplicate);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return { current, claim: { sourcePath, backupPath, snapshot } };

	});
}

/** Scan the goals dir for active_goal files that fail to parse or cannot be read safely. */
function scanMalformedGoalFiles(ctx: GoalFileContext): MalformedGoalFileEntry[] {
	const root = goalsDir(ctx);
	const out: MalformedGoalFileEntry[] = [];
	for (const name of readdirIfPresent(ctx, root)) {
		if (!/^active_goal_.*\.md$/.test(name)) continue;
		const relPath = path.posix.join(GOALS_DIR, name);
		try {
			if (!parseGoalFileChecked(ctx, path.join(root, name))) out.push({ relPath, error: "file does not parse as a goal record" });
		} catch (error) {
			out.push({ relPath, error: `file cannot be read safely: ${recoveryFailureMessage(error)}` });
		}
	}
	return out;
}

/** Completed records left at an active path by a crash or failed archive. */
function scanCompletedActiveGoals(ctx: GoalFileContext): CompletedActiveGoalEntry[] {
	const root = goalsDir(ctx);
	const out: CompletedActiveGoalEntry[] = [];
	for (const name of readdirIfPresent(ctx, root)) {
		if (!/^active_goal_.*\.md$/.test(name)) continue;
		const activePath = path.posix.join(GOALS_DIR, name);
		if (!isSafeActivePath(ctx, activePath)) continue;
		try {
			const snapshot = readGoalFileSnapshotChecked(ctx, path.join(root, name));
			if (snapshot.goal?.status === "complete") out.push({goalId: snapshot.goal.id, activePath,
				identity: {dev: snapshot.identity.dev, ino: snapshot.identity.ino}, sha256: sha256(snapshot.bytes)});
		} catch {
			continue; // reported as malformed
		}
	}
	return out;
}

/**
 * Locks whose owner pid is dead or whose payload is malformed. Each lock is
 * read through the checked file boundary; a symlinked or non-regular lock
 * fails the report instead of being followed.
 */
function scanStaleLocks(ctx: GoalFileContext): StaleLockEntry[] {
	const out: StaleLockEntry[] = [];
	for (const name of readdirIfPresent(ctx, locksDir(ctx))) {
		// Only names acquireGoalLock can create; anything else is not a goal lock.
		if (!/^[A-Za-z0-9._-]+\.lock$/.test(name)) continue;
		const stale = inspectGoalLock(ctx, name);
		if (stale) out.push({ fileName: name, pid: stale.pid, startedAt: stale.startedAt, ageMs: stale.ageMs });
	}
	return out;
}

/** Ownership gates left behind by a crashed acquisition; these fail closed. */
function scanAbandonedGates(ctx: GoalFileContext): StaleLockEntry[] {
	const out: StaleLockEntry[] = [];
	for (const name of readdirIfPresent(ctx, locksDir(ctx))) {
		if (!/^[A-Za-z0-9._-]+\.lock\.gate$/.test(name)) continue;
		const stale = inspectGoalLockGate(ctx, name);
		if (stale) out.push({ fileName: name, pid: stale.pid, startedAt: stale.startedAt, ageMs: stale.ageMs });
	}
	return out;
}

/** Snapshot goals whose active file no longer exists in the goals dir. */
function scanOrphanedSnapshotGoals(ctx: GoalFileContext): OrphanedSnapshotEntry[] {
	const out: OrphanedSnapshotEntry[] = [];
	const present = new Set(readdirIfPresent(ctx, goalsDir(ctx)));
	let source: string;
	try {
		source = readRegularFile(ctx.cwd, goalPoolSnapshotPath(ctx), MAX_CHECKED_POOL_SNAPSHOT_BYTES).bytes.toString("utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return out;
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(source) as unknown;
	} catch {
		// A corrupt derived snapshot is ignored; the authoritative goal files
		// remain available for the cold pool scan.
		return out;
	}
	const goals = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { goals?: unknown }).goals : undefined;
	if (!Array.isArray(goals)) return out;
	for (const candidate of goals) {
		if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
		const goal = candidate as Record<string, unknown>;
		const activePath = typeof goal.activePath === "string" ? goal.activePath : "";
		const base = path.posix.basename(activePath);
		if (base && !present.has(base)) {
			const goalId = typeof goal.id === "string" ? goal.id : typeof goal.goalId === "string" ? goal.goalId : base;
			out.push({ goalId, activePath });
		}
	}
	return out;
}

/** Read-only recovery report. Never mutates goal storage. */
export function runRecoveryReport(ctx: GoalFileContext): RecoveryReport {
	// Only the malformed-line count is needed; the window stays minimal.
	const ledger = readGoalLedger(ctx, { maxEvents: 1 });
	const malformedGoalFiles = scanMalformedGoalFiles(ctx);
	const staleLocks = scanStaleLocks(ctx);
	const abandonedGates = scanAbandonedGates(ctx);
	const orphanedSnapshotGoals = scanOrphanedSnapshotGoals(ctx);
	const completedActiveGoals = scanCompletedActiveGoals(ctx);
	const pendingRecoveryLedger = scanPendingRecoveryLedger(ctx);
	return {
		scannedAt: new Date().toISOString(),
		malformedGoalFiles,
		malformedLedgerLines: ledger.malformed,
		staleLocks,
		abandonedGates,
		orphanedSnapshotGoals,
		completedActiveGoals,
		pendingRecoveryLedger,
		healthy: malformedGoalFiles.length === 0
			&& ledger.malformed === 0
			&& staleLocks.length === 0
			&& abandonedGates.length === 0
			&& orphanedSnapshotGoals.length === 0
			&& completedActiveGoals.length === 0
			&& pendingRecoveryLedger.length === 0,
	};
}

function hasRepairableIssues(report: RecoveryReport): boolean {
	return report.staleLocks.length > 0
		|| report.orphanedSnapshotGoals.length > 0
		|| report.completedActiveGoals.length > 0
		|| report.pendingRecoveryLedger.length > 0;
}

/** Finish only a published archive, with the caller holding the marker owner's lock. */
function finishPublishedArchive(ctx: GoalFileContext, marker: PendingRecoveryLedgerSnapshot,
	snapshot: ReturnType<typeof readGoalFileSnapshotChecked>, backupDir: string, stage: (value: string) => void): void {
	const {entry} = marker;
	const archived = snapshot.goal;
	if (!archived || archived.id !== entry.goalId || archived.status !== "complete" ||
		archived.archivedPath !== entry.archivePath || sha256(snapshot.bytes) !== entry.archiveSha256)
		throw new Error(`Pending recovery ledger for ${entry.goalId} has no matching archived goal.`);

	const facts = readGoalLedgerForGoal(ctx, entry.goalId, {maxEvents: 1});
	const events: GoalLedgerEvent[] = [];
	if (facts.completedArchivePath !== entry.archivePath) events.push({type: "goal_completed", goalId: entry.goalId, archivePath: entry.archivePath, at: entry.completedAt});
	if (facts.archivedArchivePath !== entry.archivePath) events.push({type: "goal_archived", goalId: entry.goalId, archivePath: entry.archivePath, at: entry.archivedAt});
	stage("append");
	const ledger = appendRecoveryLedgerEvents(ctx, events);
	if (!ledger.ok) throw ledger.error;
	stage("backup");
	const backup = path.join(backupDir, `pending-${entry.fileName}`);
	try { atomicWriteRegularFile(ctx.cwd, backup, marker.bytes, {replace: false}); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST" ||
			!marker.bytes.equals(readRegularFile(ctx.cwd, backup, MAX_RECOVERY_LEDGER_MARKER_BYTES).bytes)) throw error;
	}
	stage("remove_marker");
	const claim = claimRegularFile(ctx.cwd, marker.filePath, MAX_RECOVERY_LEDGER_MARKER_BYTES, "recovery-ledger");
	if (!sameRegularFile(marker.identity, claim.file) || !marker.bytes.equals(claim.file.bytes)) {
		try { restoreClaimedRegularFile(ctx.cwd, marker.filePath, claim); } catch { /* preserve claim rather than overwrite a successor */ }
		throw new Error(`Recovery-ledger marker for ${entry.goalId} changed before removal.`);
	}
	discardClaimedRegularFile(ctx.cwd, claim);
}

/** Caller holds the owner lock. A marker for another incarnation must not gate this archive. */
export function finishUsageArchiveRecovery(ctx: GoalFileContext, owner: GoalRecord, _hints: (string | undefined)[]): GoalRecord {
	const marker = readPendingRecoveryLedgerMarker(ctx, pendingLedgerFileName(owner.id));
	const entry = marker.entry;
	let archived: GoalRecord | null = null;
	try {
		const snapshot = readGoalFileSnapshotChecked(ctx, resolveGoalPath(ctx, ARCHIVED_GOALS_DIR, entry.archivePath));
		if (!snapshot.goal || snapshot.goal.id !== owner.id || snapshot.goal.createdAt !== owner.createdAt || sha256(snapshot.bytes) !== entry.archiveSha256)
			throw new Error("Recovery archive does not match its pending marker and owner.");
		archived = snapshot.goal;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	if (!archived?.archivedPath) {
		if (entry.createdAt !== owner.createdAt || !isSafeActivePath(ctx, owner.activePath)) throw new Error("Recovery marker does not belong to the pending usage owner.");
		let current: GoalRecord, claim: RecoveryGoalFileClaim;
		try {
			const resumed = resumeRecoveryClaim(ctx, entry);
			current = resumed.current;
			claim = resumed.claim;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const snapshot = readGoalFileSnapshotChecked(ctx, resolveGoalPath(ctx, GOALS_DIR, owner.activePath));
			const parsed = snapshot.goal;
			if (!parsed) throw new Error("Pending recovery source is not a valid goal.");
			current = {...normalizeRecoveryRecord(parsed, entry), activePath: entry.activePath ?? owner.activePath};
			if (!current || current.id !== owner.id || current.createdAt !== owner.createdAt || current.status !== "complete" ||
				current.activePath !== owner.activePath || sha256(snapshot.bytes) !== entry.sourceSha256 ||
				sha256(serializeGoalFile(recoveredArchivedGoal(ctx, current, entry.archivedAt, entry.archivePath))) !== entry.archiveSha256)
				throw new Error("Pending recovery source no longer matches the confirmed owner.");
			claim = claimGoalFileForRecovery(ctx, current, snapshot, resolveRecoveryBackupPath(ctx, entry.backupPath));
		}
		archived = archiveClaimedGoalFile(ctx, current, claim, entry.archivedAt, entry.archivePath);
		if (!archived?.archivedPath) throw new Error("Pending usage has no matching published archive.");
	}
	const target = resolveGoalPath(ctx, ARCHIVED_GOALS_DIR, archived.archivedPath);
	if (target === resolveGoalPath(ctx, ARCHIVED_GOALS_DIR, marker.entry.archivePath)) {
		const snapshot = readGoalFileSnapshotChecked(ctx, target);
		if (snapshot.goal?.createdAt !== owner.createdAt) throw new Error("Recovery archive is not the pending usage owner.");
		finishPublishedArchive(ctx, marker, snapshot, path.dirname(resolveRecoveryBackupPath(ctx, marker.entry.backupPath)), () => {});
	}
	return archived;
}
/**
 * Apply the safe repair operations with confirmation + backup.
 *
 * Repairs: stale-lock removal (backed up, revalidated under the lock's
 * ownership gate, then removed); stranded-completion archival under the
 * goal lock (backed up first, with a durable marker so an interrupted repair
 * resumes to the same archive); recovery-ledger backfill of the goal_completed
 * and goal_archived events those archives lack; and pool-snapshot refresh
 * (backed up then rewritten from a fresh scan). Every failure is returned
 * with its operation and stage. When `confirm` rejects, nothing is touched.
 */
/** Keep ownership in this operation until a transient release failure clears. */
async function retryRecoveryLockRelease(lock: Parameters<typeof withGoalLock>[0]): Promise<void> {
	for (let delay = 25; ; delay = Math.min(1000, delay * 2)) {
		try { lock.release(); return; }
		catch { await new Promise(resolve => setTimeout(resolve, delay)); }
	}
}

export async function runRecoveryRepair(
	ctx: GoalFileContext,
	report: RecoveryReport,
	confirm: () => Promise<boolean>,
): Promise<RecoveryRepairResult> {
	if (!hasRepairableIssues(report)) {
		return { applied: [], failures: [], backupDir: null, confirmed: false };
	}
	const confirmed = await confirm();
	if (!confirmed) return { applied: [], failures: [], backupDir: null, confirmed: false };

	const applied: string[] = [];
	const failures: RecoveryRepairFailure[] = [];
	const fail = (operation: RecoveryRepairFailure["operation"], stage: string, target: string, error: unknown): void => {
		failures.push({ operation, stage, target, message: recoveryFailureMessage(error) });
	};
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const backupRoot = goalStoragePath(ctx, RECOVERY_BACKUP_DIR);
	let backupDir: string;
	try {
		ensureGoalStorageDirectory(ctx, RECOVERY_BACKUP_DIR);
		backupDir = fs.mkdtempSync(path.join(backupRoot, `${stamp}-`));
	} catch (error) {
		fail("prepare_backup", "mkdir", backupRoot, error);
		return { applied, failures, backupDir: null, confirmed: true };
	}
	const pendingLedger = new Map(report.pendingRecoveryLedger.map((entry) => [entry.fileName, entry]));

	for (const gate of report.abandonedGates) {
		fail("remove_abandoned_gate", "offline_required", gate.fileName, new Error("Repair never removes an ownership gate. Stop every Goal X session in this project, confirm its pid is gone, and delete the gate by hand."));
	}

	for (const lock of report.staleLocks) {
		try {
			// Refused when the owner came back to life or the lock changed since the report.
			recoverStaleGoalLock(ctx, lock.fileName, (bytes) => {
				fs.writeFileSync(path.join(backupDir, `lock-${safeLockName(lock.fileName)}`), bytes, { flag: "wx" });
			});
			applied.push(t("removed stale lock {name}", { name: lock.fileName }));
		} catch (error) {
			fail("remove_stale_lock", goalLockRecoveryFailure(error)?.stage ?? "validate", lock.fileName, error);
		}
	}

	for (const completed of report.completedActiveGoals) {
		let lock;
		try {
			lock = acquireGoalLock(ctx, completed.goalId);
		} catch (error) {
			fail("archive_completed_goal", "lock", completed.goalId, error);
			continue;
		}
		let releaseFailed = false;
		withGoalLock(lock, () => {
			let stage = "validate";
			try {
				if (!isSafeActivePath(ctx, completed.activePath)) throw new Error("active path is unsafe");
				const snapshot = readGoalFileSnapshotChecked(ctx, resolveGoalPath(ctx, GOALS_DIR, completed.activePath));
				const current = snapshot.goal && {...snapshot.goal, activePath: completed.activePath};
				if (!current || current.id !== completed.goalId || current.status !== "complete" ||
					!sameRegularFile(snapshot.identity, completed.identity) || sha256(snapshot.bytes) !== completed.sha256) {
					throw new Error("completed goal no longer matches the recovery report");
				}
				const pending = preparePendingRecoveryLedger(
					ctx,
					current,
					snapshot.bytes,
					new Date().toISOString(),
					path.join(backupDir, `completed-${safeLockName(completed.goalId)}.md`),
				);
				stage = "backup";
				let claim: RecoveryGoalFileClaim;
				let claimed: GoalRecord = normalizeRecoveryRecord(current, pending);
				try {
					const resumed = resumeRecoveryClaim(ctx, pending);
					claim = resumed.claim;
					claimed = resumed.current;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
					claim = claimGoalFileForRecovery(ctx, current, snapshot, resolveRecoveryBackupPath(ctx, pending.backupPath));
				}
				stage = "archive";
				const archived = archiveClaimedGoalFile(ctx, claimed, claim, pending.archivedAt, pending.archivePath);
				if (archived.archivedPath !== pending.archivePath) {
					throw new Error(`Recovered archive path for ${claimed.id} diverged from its pending ledger marker.`);
				}
				applied.push(`archived recovered completed goal ${completed.goalId}`);
				pendingLedger.set(pending.fileName, pending);
			} catch (error) {
				fail("archive_completed_goal", stage, completed.goalId, error);
			}
		}, (error) => {releaseFailed = true; fail("archive_completed_goal", "release", completed.goalId, error);});
		if (releaseFailed) await retryRecoveryLockRelease(lock);
	}

	for (const pending of pendingLedger.values()) {
		let lock;
		try {
			lock = acquireGoalLock(ctx, pending.goalId);
		} catch (error) {
			fail("append_recovery_ledger", "lock", pending.goalId, error);
			continue;
		}
		let releaseFailed = false;
		withGoalLock(lock, () => {
			let stage = "read";
			try {
				const marker = readPendingRecoveryLedgerMarker(ctx, pending.fileName);
				const entry = marker.entry;
				const archiveFile = resolveGoalPath(ctx, ARCHIVED_GOALS_DIR, entry.archivePath);
				let archiveSnapshot;
				try {
					archiveSnapshot = readGoalFileSnapshotChecked(ctx, archiveFile);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
					stage = "resume_archive";
					const resumed = resumeRecoveryClaim(ctx, entry);
					archiveClaimedGoalFile(ctx, resumed.current, resumed.claim, entry.archivedAt, entry.archivePath);
					applied.push(`archived recovered completed goal ${entry.goalId}`);
					archiveSnapshot = readGoalFileSnapshotChecked(ctx, archiveFile);
				}
				finishPublishedArchive(ctx, marker, archiveSnapshot, backupDir, value => { stage = value; });
				applied.push(`reconciled recovery ledger for ${entry.goalId}`);
			} catch (error) {
				fail("append_recovery_ledger", stage, pending.goalId, error);
			}
		}, (error) => {releaseFailed = true; fail("append_recovery_ledger", "release", pending.goalId, error);});
		if (releaseFailed) await retryRecoveryLockRelease(lock);
	}

	if (report.orphanedSnapshotGoals.length > 0) {
		const snapshotPath = goalPoolSnapshotPath(ctx);
		let stage = "backup";
		try {
			try {
				const snapshot = readRegularFile(ctx.cwd, snapshotPath, MAX_CHECKED_POOL_SNAPSHOT_BYTES);
				fs.writeFileSync(path.join(backupDir, "pool-snapshot.json"), snapshot.bytes, { flag: "wx" });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			stage = "refresh";
			if (!refreshActiveGoalPoolSnapshot(ctx)) throw new Error("Pool snapshot could not be safely refreshed; retry after storage is stable.");
			applied.push(tn(report.orphanedSnapshotGoals.length, { one: "refreshed pool snapshot ({n} orphaned entry dropped)", other: "refreshed pool snapshot ({n} orphaned entries dropped)" }));
		} catch (error) {
			fail("refresh_pool_snapshot", stage, snapshotPath, error);
		}
	}

	return { applied, failures, backupDir, confirmed: true };
}

export function formatRecoveryReport(report: RecoveryReport, commands?: GoalCommands): string {
	const lines: string[] = [];
	lines.push(report.healthy ? t("Recovery report: OK — no issues found.") : t("Recovery report: issues found."));
	if (report.malformedGoalFiles.length > 0) {
		lines.push(`  - ${t("{count} malformed goal file(s):", { count: report.malformedGoalFiles.length })}`);
		for (const f of report.malformedGoalFiles) lines.push(`      ${f.relPath} — ${f.error}`);
	}
	if (report.malformedLedgerLines > 0) {
		lines.push(`  - ${t("{count} malformed ledger line(s) (read-only; manual review advised)", { count: report.malformedLedgerLines })}`);
	}
	if (report.staleLocks.length > 0) {
		lines.push(`  - ${t("{count} stale lock(s):", { count: report.staleLocks.length })}`);
		for (const l of report.staleLocks) lines.push(`      ${t("{name} (pid {pid}, {seconds}s old)", { name: l.fileName, pid: l.pid, seconds: Math.round(l.ageMs / 1000) })}`);
	}
	if (report.abandonedGates.length > 0) {
		lines.push(`  - ${report.abandonedGates.length} abandoned lock ownership gate(s):`);
		for (const gate of report.abandonedGates) lines.push(`      ${gate.fileName} (pid ${gate.pid}, ${Math.round(gate.ageMs / 1000)}s old)`);
		lines.push("      repair never removes these; stop every Goal X session in this project, then delete each gate by hand");
	}
	if (report.orphanedSnapshotGoals.length > 0) {
		lines.push(`  - ${tn(report.orphanedSnapshotGoals.length, { one: "{n} orphaned snapshot entry:", other: "{n} orphaned snapshot entries:" })}`);
		for (const o of report.orphanedSnapshotGoals) lines.push(`      ${o.goalId} (${o.activePath})`);
	}
	if (report.completedActiveGoals.length > 0) {
		lines.push(`  - ${report.completedActiveGoals.length} completed goal record(s) still at active paths:`);
		for (const goal of report.completedActiveGoals) lines.push(`      ${goal.goalId} (${goal.activePath})`);
	}
	if (report.pendingRecoveryLedger.length > 0) {
		lines.push(`  - ${report.pendingRecoveryLedger.length} pending recovery-ledger backfill(s):`);
		for (const pending of report.pendingRecoveryLedger) lines.push(`      ${pending.goalId} (${pending.archivePath})`);
	}
	if (hasRepairableIssues(report)) {
		const route = commandPaths(commands, "goal-recovery")[0];
		lines.push(route ? t("Run `/{route} repair` to archive stranded completions, backfill their ledger events, remove stale locks and refresh the pool snapshot (confirmation + backup required).", { route })
			: t("Enable a recovery command in /goal-settings controls to repair these files (confirmation + backup required)."));
	}
	return lines.join("\n");
}

export async function confirmRecoveryRepair(ctx: ExtensionContext, report: RecoveryReport): Promise<void> {
	const result = await runRecoveryRepair(ctx, report, async () => {
		const gates = report.abandonedGates.length > 0 ? ` ${report.abandonedGates.length} abandoned lock gate(s) stay for removal by hand.` : "";
		const confirmed = await ctx.ui.confirm(t("Archive {completed} stranded completed goal(s), backfill {pending} pending ledger record(s), remove {locks} stale lock(s), and refresh the pool snapshot?{gates}", { completed: report.completedActiveGoals.length, pending: report.pendingRecoveryLedger.length, locks: report.staleLocks.length, gates }), t("Files are backed up to .pi/goals/.recovery-backup first."));
		return confirmed === true;
	});
	if (result.confirmed) {
		const lines = [
			result.applied.length + result.failures.length > 0
				? `goal-recovery repair: ${result.applied.length} operation(s) applied, ${result.failures.length} failed.`
				: "goal-recovery repair: nothing to repair.",
			...result.applied.map((applied) => `  - applied: ${applied}`),
			...result.failures.map((failure) => `  - failed: ${failure.operation}/${failure.stage} ${failure.target} — ${failure.message}`),
			...(result.backupDir ? [`Backup: ${result.backupDir}`] : []),
		];
		ctx.ui.notify(lines.join("\n"), result.failures.length > 0 ? "warning" : "info");
	} else {
		ctx.ui.notify(t("goal-recovery repair: cancelled — nothing changed."), "info");
	}
}

/** Show the read-only report; checkpoint repair is an offline CLI operation. */
export async function showRecoveryReport(ctx: ExtensionContext, report: RecoveryReport, commands: GoalCommands | undefined, sessionFile: string | undefined): Promise<void> {
	const { formatCheckpointHealthReport, readSessionCheckpointHealth } = await import("./goal-session-health.ts");
	const health = sessionFile ? readSessionCheckpointHealth(sessionFile) : null;
	const checkpoint = health && health.total > 0 ? `\n\n${formatCheckpointHealthReport(health, sessionFile)}` : "";
	ctx.ui.notify(formatRecoveryReport(report, commands) + checkpoint, report.healthy && (health?.legacyFull ?? 0) === 0 ? "info" : "warning");
}
