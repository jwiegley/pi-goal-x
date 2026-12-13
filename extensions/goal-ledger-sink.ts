import * as fs from "node:fs";
import { goalStoragePath, ensureGoalStorageDirectory } from "./storage/goal-root.ts";
import { assertSafeFileAncestors, openRegularFile, writeAll } from "./storage/safe-fs.ts";
import { goalLedgerPath, ledgerRoot, MAX_LEDGER_LINE_BYTES, scanGoalLedgerPath } from "./goal-ledger-stream.ts";
import { sanitizeEvent } from "./goal-ledger-validate.ts";
import type { GoalLedgerContext } from "./goal-ledger-types.ts";
import type { GoalLedgerEvent } from "./goal-ledger-events.ts";
import type { GoalDiagnostic, GoalServiceContext } from "./goal-service-types.ts";

type GoalLedgerAppendResult = { ok: true } | { ok: false; error: unknown; permanent?: "encoding" | "line_size" };

/**
 * Append one ledger event. Returns a discriminated result instead of swallowing
 * both append attempts internally: the authoritative state write is never
 * rolled back after a ledger failure, but callers (GoalService) route failures
 * through the onDiagnostic hook so they stay observable.
 */
export function appendGoalEvent(ctx: GoalLedgerContext, event: GoalLedgerEvent): GoalLedgerAppendResult {
	return appendLedgerLines(ctx, [event]);
}

/** Append several ledger events as one line block (P1-8): one lock, one write. */
export function appendGoalEvents(ctx: GoalLedgerContext, events: GoalLedgerEvent[]): GoalLedgerAppendResult {
	if (events.length === 0) return { ok: true };
	return appendLedgerLines(ctx, events);
}

/** Retry a deferred outcome only if its exact ledger line is absent, including after an ambiguous append. */
export function settleOracleOutcome(ctx: GoalLedgerContext, event: GoalLedgerEvent): GoalLedgerAppendResult {
	let line: string;
	try {
		line = JSON.stringify(sanitizeEvent(event));
		if (Buffer.byteLength(line, "utf8") > MAX_LEDGER_LINE_BYTES) return {ok: false, error: new RangeError("Deferred event exceeds ledger line bound"), permanent: "line_size"};
	} catch (error) { return {ok: false, error, permanent: "encoding"}; }
	try {
		return withLedgerAppendLock(ctx, () => {
			let present = false;
			scanGoalLedgerPath(ledgerRoot(ctx), goalLedgerPath(ctx), old => {
				if (old.type === event.type && old.at === event.at && JSON.stringify(old) === line) present = true;
			});
			return present ? {ok: true} : appendLedgerLinesLocked(ctx, [line]);
		});
	} catch (error) { return {ok: false, error}; }
}
/*
 * Appends from every Goal X process sharing a ledger are serialized through an
 * exclusive SQLite transaction on a private lock database next to the ledger.
 * The transaction holds an OS file lock, so a crashed holder's lock is released
 * with its process instead of being guessed stale from a pid. It is only as
 * reliable as the file system's locking, which SQLite documents as unreliable
 * on some network file systems.
 */
const GOAL_LEDGER_LOCK_FILE = ".pi/goals/.goal-events.lock.sqlite";
const GOAL_LEDGER_LOCK_APPLICATION_ID = 0x5049474c; // "PIGL"
const GOAL_LEDGER_LOCK_WAIT_MS = 2 * 60 * 1000;

type SqliteModule = typeof import("node:sqlite");
let sqliteModule: SqliteModule | undefined;

/** Loaded on the first append, so processes that only read the ledger never load SQLite. */
function sqlite(): SqliteModule {
	return sqliteModule ??= process.getBuiltinModule("node:sqlite") as SqliteModule;
}

function assertRegularLockPath(lockPath: string, message: string): void {
	try {
		const linked = fs.lstatSync(lockPath);
		if (linked.isSymbolicLink() || !linked.isFile()) throw new Error(`${message}: ${lockPath}`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

function acquireLedgerAppendLock(ctx: GoalLedgerContext): () => void {
	const root = ledgerRoot(ctx);
	const lockPath = goalStoragePath(ctx, GOAL_LEDGER_LOCK_FILE);
	ensureGoalStorageDirectory(ctx, ".pi/goals");
	assertSafeFileAncestors(root, lockPath);
	assertRegularLockPath(lockPath, "Goal ledger lock path is not a regular file");
	let db: InstanceType<SqliteModule["DatabaseSync"]> | undefined;
	try {
		db = new (sqlite().DatabaseSync)(lockPath);
		// Ownership inspection and initialization happen inside the exclusive
		// transaction, so concurrent first writers cannot misread a half-made lock.
		db.exec(`
      PRAGMA busy_timeout = ${GOAL_LEDGER_LOCK_WAIT_MS};
      PRAGMA journal_mode = DELETE;
      BEGIN EXCLUSIVE;
    `);
		const application = db.prepare("PRAGMA application_id").get() as { application_id: number };
		if (application.application_id === 0) {
			const schema = db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get() as { count: number };
			if (schema.count !== 0) throw new Error(`Refusing unrecognized goal ledger lock database: ${lockPath}`);
			db.exec(`PRAGMA application_id = ${GOAL_LEDGER_LOCK_APPLICATION_ID}`);
		} else if (application.application_id !== GOAL_LEDGER_LOCK_APPLICATION_ID) {
			throw new Error(`Refusing unrecognized goal ledger lock database: ${lockPath}`);
		}
		if (process.platform !== "win32") fs.chmodSync(lockPath, 0o600);
		db.exec("CREATE TABLE IF NOT EXISTS ledger_lock (singleton INTEGER PRIMARY KEY CHECK (singleton = 1))");
		assertRegularLockPath(lockPath, "Goal ledger lock path changed during acquisition");
	} catch (error) {
		try {
			db?.close();
		} catch {}
		throw error;
	}
	const held = db;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		try {
			held.exec("COMMIT");
		} finally {
			held.close();
		}
	};
}

function withLedgerAppendLock(ctx: GoalLedgerContext, body: () => GoalLedgerAppendResult): GoalLedgerAppendResult {
	const release = acquireLedgerAppendLock(ctx);
	let completed = false;
	let result: GoalLedgerAppendResult | undefined;
	let failure: unknown;
	try {
		result = body();
		completed = true;
	} catch (error) {
		failure = error;
	}
	try {
		release();
	} catch (releaseError) {
		if (!completed) throw new AggregateError([failure, releaseError], "Goal ledger append and lock release both failed.", { cause: failure });
		// The append's own result stands; the OS drops the lock with the handle.
		console.warn(`Goal ledger lock release failed after the append result: ${String(releaseError)}`);
	}
	if (!completed) throw failure;
	return result!;
}

function appendLedgerLines(ctx: GoalLedgerContext, events: GoalLedgerEvent[]): GoalLedgerAppendResult {
	const serialized: string[] = [];
	try {
		for (const event of events) {
			const line = JSON.stringify(event);
			const bytes = Buffer.byteLength(line, "utf8");
			// Readers count longer lines as malformed; never write one.
			if (bytes > MAX_LEDGER_LINE_BYTES) return { ok: false, error: new RangeError(`Goal ledger event is ${bytes} bytes; the maximum is ${MAX_LEDGER_LINE_BYTES}.`) };
			serialized.push(line);
		}
	} catch (error) {
		return { ok: false, error };
	}
	try {
		return withLedgerAppendLock(ctx, () => appendLedgerLinesLocked(ctx, serialized));
	} catch (error) {
		return { ok: false, error };
	}
}

function appendLedgerLinesLocked(ctx: GoalLedgerContext, serialized: string[]): GoalLedgerAppendResult {
	const root = ledgerRoot(ctx);
	const filePath = goalLedgerPath(ctx);
	let fd: number | null = null;
	try {
		const opened = openRegularFile(root, filePath, fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT);
		fd = opened.fd;
		// A torn final line (crash mid-append, or an editor that dropped the final
		// newline) must not swallow this batch: start it on a fresh line.
		let separator = "";
		if (opened.identity.size > 0) {
			const finalByte = Buffer.allocUnsafe(1);
			if (fs.readSync(fd, finalByte, 0, 1, opened.identity.size - 1) === 1 && finalByte[0] !== 0x0a) separator = "\n";
		}
		// One O_APPEND descriptor writes the complete batch. A partial or
		// ambiguous write is reported and never retried.
		writeAll(fd, Buffer.from(separator + serialized.map((line) => line + "\n").join(""), "utf8"));
		const written = fs.fstatSync(fd);
		assertSafeFileAncestors(root, filePath);
		const linked = fs.lstatSync(filePath);
		if (linked.isSymbolicLink() || !linked.isFile() || linked.dev !== written.dev || linked.ino !== written.ino) {
			throw new Error("Goal ledger path changed during append; the write result is ambiguous and will not be retried.");
		}
		// The bytes are committed once their inode is verified. A failed close(2)
		// leaves descriptor state unspecified: detach the fd first and never turn a
		// committed append into a retry signal.
		const committedFd = fd;
		fd = null;
		try {
			fs.closeSync(committedFd);
		} catch {
			// Committed ledger bytes remain authoritative despite close failure.
		}
		return { ok: true };
	} catch (error) {
		return { ok: false, error };
	} finally {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch {
				// Preserve the primary failure; never retry an fd with unspecified state.
			}
		}
	}
}

type LedgerListener = (events: readonly GoalLedgerEvent[]) => void;
const listeners = new Set<LedgerListener>();

/** Hear every goal event as it is recorded (a task finished, a goal paused, an audit result). Returns a stop function. */
export function onGoalLedgerEvents(listener: LedgerListener): () => void {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

/** Append one batch once; an ambiguous failure must never be retried per event. */
export function appendLedgerEventsBestEffort(ctx: GoalServiceContext, events: GoalLedgerEvent[], onDiagnostic: (diagnostic: GoalDiagnostic) => void): boolean {
	if (events.length === 0) return true;
	// Listeners are told about the event even if the ledger file could not be written.
	for (const listener of listeners) {
		try { listener(events); } catch { /* A listener must never break the goal. */ }
	}
	const append = events.length === 1 ? appendGoalEvent(ctx, events[0]!) : appendGoalEvents(ctx, events);
	if (append.ok) return true;
	const first = events[0]!;
	onDiagnostic({
		severity: "warning",
		source: "ledger",
		goalId: "goalId" in first ? first.goalId : undefined,
		eventType: events.length === 1 ? first.type : "batch",
		message: events.length === 1
			? `Ledger append failed for ${first.type}${"goalId" in first ? ` (goal ${first.goalId})` : ""}: ${String(append.error)}`
			: `Ledger batch append failed for ${events.length} events; the ambiguous batch was not retried: ${String(append.error)}`,
	});
	return false;
}

/** Recovery needs the exact append result before removing its pending marker. */
export function appendRecoveryLedgerEvents(ctx: GoalServiceContext, events: GoalLedgerEvent[]) {
	return appendGoalEvents(ctx, events);
}
