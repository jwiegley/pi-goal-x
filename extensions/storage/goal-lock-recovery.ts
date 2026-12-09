import path from "node:path";
import {publishPoolInvalidation} from "./goal-pool-generation.ts";
import {sameRegularFile, type RegularFileIdentity} from "./safe-fs.ts";
import type {GoalFileContext} from "./goal-paths.ts";
import {DEFAULT_STALE_TTL_MS, lockDir, lockPathForName, readOwnershipFile, releasedWhileRead, stale, removeOwnershipFile, acquireGate, gatePath, releaseOwnershipFileWithRetries, runWithCleanup, type ReadOwnershipFile} from "./goal-lock-core.ts";

export interface GoalLockInspection {
	fileName: string;
	pid: number;
	startedAt: string;
	ageMs: number;
	identity: RegularFileIdentity;
	bytes: Buffer;
	token: string | undefined;
}

export class GoalLockRecoveryError extends Error {
	readonly stage: "validate" | "backup" | "revalidate" | "unlink";

	constructor(stage: "validate" | "backup" | "revalidate" | "unlink", message: string, options?: ErrorOptions) {
		super(message, options);
		this.stage = stage;
	}
}

function checkedGateFileName(fileName: string): string {
	if (path.basename(fileName) !== fileName || !/^[A-Za-z0-9._-]+\.lock\.gate$/.test(fileName)) {
		throw new Error(`Unsafe goal-lock gate name: ${fileName}`);
	}
	return fileName;
}

function ageOf(file: ReadOwnershipFile, now: number): number {
	const startedMs = new Date(file.startedAt).getTime();
	return Number.isFinite(startedMs)
		? Math.max(0, now - startedMs)
		: Math.max(0, now - file.mtimeMs);
}

function withGate<T>(ctx: GoalFileContext, lockPath: string, body: () => T): T {
	const gate = acquireGate(ctx, lockPath);
	return runWithCleanup(
		body,
		() => releaseOwnershipFileWithRetries(ctx, gatePath(lockPath), gate),
		"Goal-lock recovery and ownership-gate release both failed.",
	);
}

export function inspectGoalLock(
	ctx: GoalFileContext,
	fileName: string,
	now = Date.now(),
	ttlMs = DEFAULT_STALE_TTL_MS,
): GoalLockInspection | null {
	const filePath = lockPathForName(ctx, fileName);
	return inspectOwnershipPath(ctx, fileName, filePath, now, ttlMs);
}

/** Inspect an abandoned cooperative ownership gate without acquiring itself. */
export function inspectGoalLockGate(
	ctx: GoalFileContext,
	fileName: string,
	now = Date.now(),
	ttlMs = DEFAULT_STALE_TTL_MS,
): GoalLockInspection | null {
	const checked = checkedGateFileName(fileName);
	return inspectOwnershipPath(ctx, checked, path.join(lockDir(ctx), checked), now, ttlMs);
}

function inspectOwnershipPath(
	ctx: GoalFileContext,
	fileName: string,
	filePath: string,
	now: number,
	ttlMs: number,
): GoalLockInspection | null {
	let file: ReadOwnershipFile;
	try {
		file = readOwnershipFile(ctx, filePath);
	} catch (error) {
		if (releasedWhileRead(error)) return null;
		throw error;
	}
	if (!stale(file, now, ttlMs)) return null;
	return {
		fileName,
		pid: file.pid,
		startedAt: file.startedAt,
		ageMs: ageOf(file, now),
		identity: file,
		bytes: file.bytes,
		token: file.token,
	};
}

/** Back up and remove one stale lock while blocking cooperative successors. */
export function recoverStaleGoalLock(
	ctx: GoalFileContext,
	fileName: string,
	backup: (bytes: Buffer) => void,
): void {
	const lockPath = lockPathForName(ctx, fileName);
	withGate(ctx, lockPath, () => recoverOwnershipPath(
		ctx,
		lockPath,
		() => inspectGoalLock(ctx, fileName),
		backup,
	));
}

function recoverOwnershipPath(
	ctx: GoalFileContext,
	filePath: string,
	inspect: () => GoalLockInspection | null,
	backup: (bytes: Buffer) => void,
): void {
	let before: GoalLockInspection;
	try {
		const inspected = inspect();
		if (!inspected) throw new Error("lock is no longer stale");
		before = inspected;
	} catch (error) {
		throw new GoalLockRecoveryError("validate", error instanceof Error ? error.message : String(error), { cause: error });
	}
	try {
		backup(Buffer.from(before.bytes));
	} catch (error) {
		throw new GoalLockRecoveryError("backup", error instanceof Error ? error.message : String(error), { cause: error });
	}
	let after: GoalLockInspection;
	try {
		const inspected = inspect();
		if (!inspected || !sameRegularFile(before.identity, inspected.identity) || !before.bytes.equals(inspected.bytes)) {
			throw new Error("lock changed while its recovery backup was being created");
		}
		after = inspected;
	} catch (error) {
		throw new GoalLockRecoveryError("revalidate", error instanceof Error ? error.message : String(error), { cause: error });
	}
	try {
		// A dead holder may have committed a pool mutation without publishing its token.
		publishPoolInvalidation(ctx);
		removeOwnershipFile(ctx, filePath, {
			...after.identity,
			bytes: after.bytes,
			pid: after.pid,
			startedAt: after.startedAt,
			token: after.token,
		}, "recovery");
	} catch (error) {
		throw new GoalLockRecoveryError("unlink", error instanceof Error ? error.message : String(error), { cause: error });
	}
}
