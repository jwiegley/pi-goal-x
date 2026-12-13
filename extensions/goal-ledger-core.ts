import {
	applyGoalFacts, feedLedgerBytes, goalIdOf, goalLedgerPath, ledgerRoot, LEDGER_READ_CHUNK_BYTES, MAX_LEDGER_LINE_BYTES,
	observePendingLedgerLine, safeGoalId, scanGoalLedgerPath, type GoalLedgerFacts, type LedgerLineState, type ParsedLedgerLine,
} from "./goal-ledger-stream.ts";
import { goalIndexCache } from "./goal-ledger-cache.ts";
export { goalLedgerCacheStats, invalidateGoalLedgerCache } from "./goal-ledger-cache.ts";
export { findHistoricalArchivePath, GOAL_LEDGER_FILE, goalLedgerPath, MAX_LEDGER_LINE_BYTES } from "./goal-ledger-stream.ts";
export { appendGoalEvent, appendGoalEvents, settleOracleOutcome } from "./goal-ledger-sink.ts";
import { indexedActivityEvents } from "./goal-activity.ts";
import {
	GOAL_INDEX_ACTIVITY_LIMIT,
	GOAL_INDEX_RECENT_LIMIT,
	indexGoalLedgerEvent,
	newGoalLedgerIndex,
	type GoalLedgerIndex,
} from "./goal-ledger-index.ts";
import type { OracleConsultState } from "./goal-oracle.ts";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { GoalAuditEvent, GoalLedgerEvent } from "./goal-ledger-events.ts";
export { latestAuditForGoal, latestAuditorResultForGoal, latestEventsForGoal, latestSettledAuditorResultForGoal } from "./goal-ledger-queries.ts";
import { isValidLedgerEvent, sanitizeEvent } from "./goal-ledger-validate.ts";
import { atomicWriteRegularFile, assertSafeFileAncestors, openRegularFile, readRegularFile } from "./storage/safe-fs.ts";
export type { GoalLedgerEvent };


/*
 * Bounded ledger reads.
 *
 * The JSONL ledger is append-only and authoritative; it is never loaded whole.
 * Every reader streams it in fixed-size chunks, rejects lines longer than
 * MAX_LEDGER_LINE_BYTES, and retains only bounded windows:
 *
 *  - readGoalLedger: the newest events of the whole ledger, capped by count
 *    and bytes, plus exact counts;
 *  - readGoalLedgerForGoal: one goal's exact facts (completion requested,
 *    latest audit, completion/archive timestamps), its recent and activity
 *    working sets, and a capped tail of its events;
 *  - goalOracleState: one Oracle fingerprint's state, reduced while
 *    streaming, so no per-fingerprint map is retained.
 *
 * Per-goal indexes are cached in a small LRU bounded by entry count and
 * bytes, and the newest one is persisted as a single-goal checkpoint, so
 * neither memory nor the checkpoint grows with the number of goals the ledger
 * has ever seen. A cached or checkpointed index is reused only after its
 * ledger identity and fixed-size prefix anchors validate; then only the bytes
 * appended since are scanned. Replacement, truncation, a changed prefix or a
 * same-size rewrite falls back to one streaming rebuild.
 */
const DEFAULT_LEDGER_EVENT_LIMIT = 4096;
const DEFAULT_GOAL_EVENT_LIMIT = 64;
const MAX_RETAINED_LEDGER_BYTES = 8 * 1024 * 1024;
const MAX_GOAL_INDEX_ENTRIES = 16;
export const MAX_GOAL_INDEX_EVENTS = DEFAULT_LEDGER_EVENT_LIMIT;
const MAX_GOAL_INDEX_BYTES = MAX_RETAINED_LEDGER_BYTES;
const MAX_GOAL_ACTIVITY_BYTES = 1024 * 1024;

export const LEDGER_CHECKPOINT_FILE = ".goal-ledger-checkpoint.json";
export const LEDGER_CHECKPOINT_VERSION = 5;
const MAX_LEDGER_CHECKPOINT_BYTES = 10 * 1024 * 1024;

import type { GoalLedgerContext, GoalLedgerReadResult, GoalLedgerGoalReadResult } from "./goal-ledger-types.ts";
export type { GoalLedgerContext, GoalLedgerReadResult, GoalLedgerGoalReadResult, GoalAuditorResult } from "./goal-ledger-types.ts";

function normalizeEventLimit(value: number | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	const limit = Math.trunc(value);
	return Number.isFinite(limit) ? Math.max(1, limit) : fallback;
}

// ── bounded event windows ────────────────────────────────────────────────

const eventByteSizes = new WeakMap<GoalLedgerEvent, number>();

function retainedEventBytes(event: GoalLedgerEvent): number {
	let bytes = eventByteSizes.get(event);
	if (bytes === undefined) {
		bytes = Buffer.byteLength(JSON.stringify(event), "utf8") + 1;
		eventByteSizes.set(event, bytes);
	}
	return bytes;
}

/** The newest events, bounded by count and bytes; always keeps at least the newest one. */
class EventWindow {
	private items: Array<GoalLedgerEvent | undefined> = [];
	private start = 0;
	bytes = 0;
	readonly limit: number;
	private readonly maxBytes: number;

	constructor(limit: number, maxBytes: number) {
		this.limit = limit;
		this.maxBytes = maxBytes;
	}

	get length(): number {
		return this.items.length - this.start;
	}

	push(event: GoalLedgerEvent): void {
		this.items.push(event);
		this.bytes += retainedEventBytes(event);
		this.trim(this.maxBytes);
	}

	/** Drop the oldest events while over the count limit or `maxBytes`. */
	trim(maxBytes: number): void {
		while (this.length > 1 && (this.length > this.limit || this.bytes > maxBytes)) {
			this.bytes -= retainedEventBytes(this.items[this.start]!);
			this.items[this.start] = undefined;
			this.start++;
		}
		// Amortized compaction keeps push O(1) without unbounded dead slots.
		if (this.start > 1024 && this.start * 2 > this.items.length) {
			this.items = this.items.slice(this.start);
			this.start = 0;
		}
	}

	newest(count = this.length): GoalLedgerEvent[] {
		return this.items.slice(Math.max(this.start, this.items.length - count)) as GoalLedgerEvent[];
	}

	clone(): EventWindow {
		const copy = new EventWindow(this.limit, this.maxBytes);
		copy.items = this.newest();
		copy.bytes = this.bytes;
		return copy;
	}
}

/**
 * The newest events of the whole ledger, bounded by `maxEvents` (default 4096)
 * and eight MiB, with exact valid/malformed counts. Never loads the file whole.
 */
export function readGoalLedger(ctx: GoalLedgerContext, options: { maxEvents?: number } = {}): GoalLedgerReadResult {
	const window = new EventWindow(normalizeEventLimit(options.maxEvents, DEFAULT_LEDGER_EVENT_LIMIT), MAX_RETAINED_LEDGER_BYTES);
	const stats = scanGoalLedgerPath(ledgerRoot(ctx), goalLedgerPath(ctx), (event) => window.push(event));
	return { events: window.newest(), malformed: stats.malformed, truncated: stats.validEvents > window.length, validEvents: stats.validEvents, revision: {} };
}

/**
 * One Oracle fingerprint's consult state, reduced while streaming the ledger.
 * Consultations are rare (a goal being reported blocked), so no
 * per-fingerprint state is retained between calls.
 */
export function goalOracleState(ctx: GoalLedgerContext, goalId: string, fingerprint: string, legacy?: {createdAt: string; fingerprint: string}): OracleConsultState {
	const safeId = safeGoalId(goalId);
	const current: OracleConsultState = { failedAttempts: 0, followupAttempted: false };
	const combined = {...current};
	let seen = false, ownsLegacy = false, ambiguous = false;
	const reduce = (state: OracleConsultState, event: GoalLedgerEvent) => {
		if (event.type === "oracle_result") state.result = { adviceId: event.adviceId, disposition: event.disposition, summary: event.summary };
		if (event.type === "oracle_failed") {
			state.failedAttempts++;
			state.lastFailure = { errorCode: event.errorCode, message: event.message };
		}
		if (event.type === "oracle_followup_attempted") state.followupAttempted = true;
	};
	const stats = scanGoalLedgerPath(ledgerRoot(ctx), goalLedgerPath(ctx), event => {
		if (!("goalId" in event) || event.goalId !== safeId) return;
		if (legacy && event.type === "goal_created") {
			if (seen || event.at !== legacy.createdAt) ambiguous = true;
			ownsLegacy = !ambiguous;
		}
		seen = true;
		if (event.type === "goal_archived" || event.type === "goal_aborted" || event.type === "goal_completed") ambiguous = true;
		if (!("fingerprint" in event)) return;
		if (event.fingerprint === fingerprint) {
			reduce(current, event);
			if (legacy) reduce(combined, event);
		} else if (legacy && ownsLegacy && !ambiguous && event.fingerprint === legacy.fingerprint && event.at >= legacy.createdAt) {
			reduce(combined, event);
		}
	});
	return ownsLegacy && !ambiguous && !stats.malformed ? combined : current;
}

// ── per-goal indexes ─────────────────────────────────────────────────────

interface LedgerFileIdentity {
	dev: number;
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
}

export interface GoalLedgerIndexEntry extends LedgerFileIdentity, GoalLedgerFacts {
	root: string;
	filePath: string;
	goalId: string;
	/** Prefix-anchor fingerprint of the covered bytes [0, size). */
	fingerprint: string;
	line: LedgerLineState;
	malformed: number;
	validEvents: number;
	matchingEvents: number;
	/** Recent, activity and latest audit/completion/lifecycle events; never Oracle state. */
	projection: GoalLedgerIndex;
	/** The goal's newest events, bounded by count and bytes. */
	tail: EventWindow;
	/** Retained bytes, counted conservatively (shared events count twice). */
	bytes: number;
	/** Replaced whenever new ledger bytes are indexed. */
	generation: object;
}

function goalIndexKey(filePath: string, goalId: string): string {
	return `${filePath}\0${goalId}`;
}

function checkpointPathFor(filePath: string): string {
	return path.join(path.dirname(filePath), LEDGER_CHECKPOINT_FILE);
}

class LedgerChangedError extends Error {}

function statLedgerPath(root: string, filePath: string): LedgerFileIdentity | null {
	try {
		assertSafeFileAncestors(root, filePath);
		const stat = fs.lstatSync(filePath);
		if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Goal ledger is not a regular file: ${filePath}`);
		return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

function sameLedgerIdentity(left: LedgerFileIdentity, right: LedgerFileIdentity): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}

function sameLedgerSnapshot(left: LedgerFileIdentity, right: LedgerFileIdentity): boolean {
	return sameLedgerIdentity(left, right)
		&& left.size === right.size
		&& left.mtimeMs === right.mtimeMs
		&& left.ctimeMs === right.ctimeMs;
}

function emptyGoalIndex(root: string, filePath: string, goalId: string, identity: LedgerFileIdentity): GoalLedgerIndexEntry {
	return {
		...identity,
		root,
		filePath,
		goalId,
		fingerprint: "",
		line: { pending: Buffer.alloc(0), discardingOversizedLine: false },
		malformed: 0,
		validEvents: 0,
		matchingEvents: 0,
		hasCompletionRequested: false,
		completedAt: undefined,
		completedArchivePath: undefined,
		archivedAt: undefined,
		archivedArchivePath: undefined,
		projection: newGoalLedgerIndex(),
		tail: new EventWindow(MAX_GOAL_INDEX_EVENTS, MAX_GOAL_INDEX_BYTES),
		bytes: 0,
		generation: {},
	};
}

function cloneProjection(projection: GoalLedgerIndex): GoalLedgerIndex {
	return { ...projection, recent: [...projection.recent], activity: [...projection.activity], oracle: new Map() };
}

function copyGoalIndex(entry: GoalLedgerIndexEntry): GoalLedgerIndexEntry {
	return {
		...entry,
		line: { pending: Buffer.from(entry.line.pending), discardingOversizedLine: entry.line.discardingOversizedLine },
		projection: cloneProjection(entry.projection),
		tail: entry.tail.clone(),
	};
}

function applyGoalIndexEvent(entry: GoalLedgerIndexEntry, event: GoalLedgerEvent): void {
	entry.validEvents++;
	if (goalIdOf(event) !== entry.goalId) return;
	entry.matchingEvents++;
	applyGoalFacts(entry, event);
	indexGoalLedgerEvent(entry.projection, event, { oracle: false });
	entry.tail.push(event);
}

function acceptGoalIndexLine(entry: GoalLedgerIndexEntry, line: ParsedLedgerLine): void {
	if (line.kind === "empty") return;
	if (line.kind === "malformed") {
		entry.malformed++;
		return;
	}
	applyGoalIndexEvent(entry, line.event);
}

function projectionEvents(projection: GoalLedgerIndex): GoalLedgerEvent[] {
	const events = new Set<GoalLedgerEvent>([...projection.recent, ...projection.activity]);
	for (const event of [projection.lastActivityEvent, projection.audit, projection.auditStarted, projection.settledAudit, projection.completion, projection.lifecycle]) {
		if (event) events.add(event);
	}
	return [...events];
}

/** Bound one goal's retained bytes: activity by its own cap, then the tail by what remains. */
function boundGoalIndexEntry(entry: GoalLedgerIndexEntry): void {
	const activity = entry.projection.activity;
	let activityBytes = 0;
	for (const event of activity) activityBytes += retainedEventBytes(event);
	while (activity.length > 1 && activityBytes > MAX_GOAL_ACTIVITY_BYTES) activityBytes -= retainedEventBytes(activity.shift()!);
	let projectionBytes = 0;
	for (const event of projectionEvents(entry.projection)) projectionBytes += retainedEventBytes(event);
	// Keep semantic pins; bound the recent display window by remaining bytes.
	while (entry.projection.recent.length > 1 && projectionBytes > MAX_GOAL_INDEX_BYTES / 2) {
		entry.projection.recent.shift();
		projectionBytes = 0;
		for (const event of projectionEvents(entry.projection)) projectionBytes += retainedEventBytes(event);
	}
	entry.tail.trim(MAX_GOAL_INDEX_BYTES - entry.line.pending.length - projectionBytes);
	entry.bytes = entry.tail.bytes + entry.line.pending.length + projectionBytes;
}

function rememberGoalIndex(entry: GoalLedgerIndexEntry): GoalLedgerIndexEntry {
	const key = goalIndexKey(entry.filePath, entry.goalId);
	goalIndexCache.delete(key);
	// An individual projection may itself exceed the cache budget. Return it
	// for this read, but do not retain it or evict unrelated bounded entries.
	if (entry.bytes > MAX_GOAL_INDEX_BYTES) return entry;
	goalIndexCache.set(key, entry);
	let retained = 0;
	for (const cached of goalIndexCache.values()) retained += cached.bytes;
	while (goalIndexCache.size > MAX_GOAL_INDEX_ENTRIES || retained > MAX_GOAL_INDEX_BYTES) {
		const oldest = goalIndexCache.entries().next().value as [string, GoalLedgerIndexEntry] | undefined;
		if (!oldest || oldest[0] === key) break;
		goalIndexCache.delete(oldest[0]);
		retained -= oldest[1].bytes;
	}
	return entry;
}

function readAt(fd: number, position: number, length: number): Buffer {
	const result = Buffer.allocUnsafe(length);
	let used = 0;
	while (used < length) {
		const count = fs.readSync(fd, result, used, length - used, position + used);
		if (count === 0) break;
		used += count;
	}
	return result.subarray(0, used);
}

/** Hash only fixed-size head and boundary anchors of a covered append-only prefix. */
function fingerprintLedgerPrefixFd(fd: number, coveredBytes: number): string {
	const stat = fs.fstatSync(fd);
	if (stat.size < coveredBytes) throw new LedgerChangedError("Goal ledger changed while its index was being validated.");
	const anchorBytes = Math.min(4096, coveredBytes);
	const tailStart = Math.max(anchorBytes, coveredBytes - anchorBytes);
	const hash = createHash("sha256");
	hash.update(`goal-ledger-prefix-v1:${coveredBytes}:`);
	hash.update(readAt(fd, 0, anchorBytes));
	if (tailStart < coveredBytes) hash.update(readAt(fd, tailStart, coveredBytes - tailStart));
	return hash.digest("hex");
}

function fingerprintLedgerPrefix(root: string, filePath: string, coveredBytes: number): string {
	const opened = openRegularFile(root, filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	try {
		return fingerprintLedgerPrefixFd(opened.fd, coveredBytes);
	} finally {
		try {
			fs.closeSync(opened.fd);
		} catch {
			// Preserve the fingerprint result or primary validation failure.
		}
	}
}

// ── single-goal checkpoint ───────────────────────────────────────────────

interface GoalProjectionJson {
	recent: GoalLedgerEvent[];
	activity: GoalLedgerEvent[];
	lastActivityEvent?: GoalLedgerEvent;
	audit?: GoalLedgerEvent;
	auditStarted?: GoalLedgerEvent;
	settledAudit?: GoalLedgerEvent;
	completion?: GoalLedgerEvent;
	lifecycle?: GoalLedgerEvent;
}

interface GoalLedgerCheckpointPayload extends GoalLedgerFacts {
	version: typeof LEDGER_CHECKPOINT_VERSION;
	format: "goal-ledger-goal-index";
	goalId: string;
	identity: LedgerFileIdentity;
	fingerprint: string;
	malformed: number;
	validEvents: number;
	matchingEvents: number;
	projection: GoalProjectionJson;
	events: GoalLedgerEvent[];
	pendingBase64: string;
	discardingOversizedLine: boolean;
}

function checkpointPayloadDigest(payload: unknown): string {
	return createHash("sha256").update("goal-ledger-checkpoint-v5:").update(JSON.stringify(payload)).digest("hex");
}

function checkpointJson(entry: GoalLedgerIndexEntry): GoalLedgerCheckpointPayload & { digest: string } {
	const p = entry.projection;
	const payload: GoalLedgerCheckpointPayload = {
		version: LEDGER_CHECKPOINT_VERSION,
		format: "goal-ledger-goal-index",
		goalId: entry.goalId,
		identity: { dev: entry.dev, ino: entry.ino, size: entry.size, mtimeMs: entry.mtimeMs, ctimeMs: entry.ctimeMs },
		fingerprint: entry.fingerprint,
		malformed: entry.malformed,
		validEvents: entry.validEvents,
		matchingEvents: entry.matchingEvents,
		hasCompletionRequested: entry.hasCompletionRequested,
		completedAt: entry.completedAt,
		completedArchivePath: entry.completedArchivePath,
		archivedAt: entry.archivedAt,
		archivedArchivePath: entry.archivedArchivePath,
		projection: {
			recent: p.recent,
			activity: p.activity,
			lastActivityEvent: p.lastActivityEvent,
			audit: p.audit,
			auditStarted: p.auditStarted,
			settledAudit: p.settledAudit,
			completion: p.completion,
			lifecycle: p.lifecycle,
		},
		events: entry.tail.newest(),
		pendingBase64: entry.line.pending.toString("base64"),
		discardingOversizedLine: entry.line.discardingOversizedLine,
	};
	// Hash the JSON form the reader will see (undefined fields omitted).
	const normalized = JSON.parse(JSON.stringify(payload)) as GoalLedgerCheckpointPayload;
	return { ...normalized, digest: checkpointPayloadDigest(normalized) };
}

function validCounter(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}

function optionalString(value: unknown): value is string | undefined {
	return value === undefined || typeof value === "string";
}

/** A checkpoint event must be a valid event of this goal within the line limit. */
function checkpointEvent(value: unknown, goalId: string): GoalLedgerEvent | null {
	if (!isValidLedgerEvent(value)) return null;
	const event = sanitizeEvent(value);
	if (goalIdOf(event) !== goalId || retainedEventBytes(event) - 1 > MAX_LEDGER_LINE_BYTES) return null;
	return event;
}

function parseCheckpointProjection(value: unknown, goalId: string): GoalLedgerIndex | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	if (!Array.isArray(raw.recent) || !Array.isArray(raw.activity)) return null;
	if (raw.recent.length > GOAL_INDEX_RECENT_LIMIT || raw.activity.length > GOAL_INDEX_ACTIVITY_LIMIT) return null;
	const projection = newGoalLedgerIndex();
	for (const candidate of raw.recent) {
		const event = checkpointEvent(candidate, goalId);
		if (!event) return null;
		projection.recent.push(event);
	}
	for (const candidate of raw.activity) {
		const event = checkpointEvent(candidate, goalId);
		if (!event) return null;
		projection.activity.push(event);
	}
	const single = (key: keyof GoalProjectionJson, types?: readonly string[]): GoalLedgerEvent | undefined | null => {
		if (raw[key] === undefined) return undefined;
		const event = checkpointEvent(raw[key], goalId);
		return event && (!types || types.includes(event.type)) ? event : null;
	};
	const auditTypes = ["audit_started", "audit_result", "audit_skipped"] as const;
	const lastActivityEvent = single("lastActivityEvent");
	const audit = single("audit", auditTypes);
	const auditStarted = single("auditStarted", ["audit_started"]);
	const settledAudit = single("settledAudit", ["audit_result"]);
	const completion = single("completion", ["completion_requested"]);
	const lifecycle = single("lifecycle");
	if ([lastActivityEvent, audit, auditStarted, settledAudit, completion, lifecycle].includes(null)) return null;
	if (projection.activity.length > 0 && !lastActivityEvent) return null;
	projection.lastActivityEvent = lastActivityEvent ?? undefined;
	projection.audit = (audit ?? undefined) as GoalAuditEvent | undefined;
	projection.auditStarted = (auditStarted ?? undefined) as GoalAuditEvent | undefined;
	projection.settledAudit = (settledAudit ?? undefined) as GoalAuditEvent | undefined;
	projection.completion = completion ?? undefined;
	projection.lifecycle = lifecycle ?? undefined;
	return projection;
}

function parseCheckpointJson(root: string, filePath: string, value: unknown): GoalLedgerIndexEntry | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	if (typeof raw.digest !== "string" || !/^[a-f0-9]{64}$/.test(raw.digest)) return null;
	const { digest, ...payload } = raw;
	if (checkpointPayloadDigest(payload) !== digest) return null;
	if (raw.version !== LEDGER_CHECKPOINT_VERSION || raw.format !== "goal-ledger-goal-index") return null;
	if (typeof raw.goalId !== "string" || safeGoalId(raw.goalId) !== raw.goalId) return null;
	if (typeof raw.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(raw.fingerprint)) return null;
	if (!validCounter(raw.malformed) || !validCounter(raw.validEvents) || !validCounter(raw.matchingEvents)) return null;
	if (typeof raw.hasCompletionRequested !== "boolean" || typeof raw.pendingBase64 !== "string") return null;
	if (!optionalString(raw.completedAt) || !optionalString(raw.completedArchivePath) || !optionalString(raw.archivedAt) || !optionalString(raw.archivedArchivePath)) return null;
	if (typeof raw.discardingOversizedLine !== "boolean" || !Array.isArray(raw.events)) return null;
	const identity = raw.identity as Record<string, unknown> | undefined;
	if (!identity || typeof identity !== "object") return null;
	for (const key of ["dev", "ino", "size", "mtimeMs", "ctimeMs"] as const) {
		if (typeof identity[key] !== "number" || !Number.isFinite(identity[key]) || identity[key] < 0) return null;
	}
	if (raw.events.length > MAX_GOAL_INDEX_EVENTS) return null;
	const projection = parseCheckpointProjection(raw.projection, raw.goalId);
	if (!projection) return null;
	const pending = Buffer.from(raw.pendingBase64, "base64");
	if (pending.length > MAX_LEDGER_LINE_BYTES || pending.toString("base64") !== raw.pendingBase64) return null;
	const entry = emptyGoalIndex(root, filePath, raw.goalId, {
		dev: identity.dev as number,
		ino: identity.ino as number,
		size: identity.size as number,
		mtimeMs: identity.mtimeMs as number,
		ctimeMs: identity.ctimeMs as number,
	});
	for (const candidate of raw.events) {
		const event = checkpointEvent(candidate, raw.goalId);
		if (!event) return null;
		entry.tail.push(event);
	}
	if (entry.tail.length !== raw.events.length) return null;
	Object.assign(entry, {
		fingerprint: raw.fingerprint,
		line: { pending, discardingOversizedLine: raw.discardingOversizedLine },
		malformed: raw.malformed,
		validEvents: raw.validEvents,
		matchingEvents: raw.matchingEvents,
		hasCompletionRequested: raw.hasCompletionRequested,
		completedAt: raw.completedAt,
		completedArchivePath: raw.completedArchivePath,
		archivedAt: raw.archivedAt,
		archivedArchivePath: raw.archivedArchivePath,
		projection,
	});
	boundGoalIndexEntry(entry);
	if (entry.tail.length !== raw.events.length || entry.bytes > MAX_GOAL_INDEX_BYTES) return null;
	return entry;
}

function readGoalCheckpoint(root: string, filePath: string, goalId: string): GoalLedgerIndexEntry | null {
	try {
		const body = readRegularFile(root, checkpointPathFor(filePath), MAX_LEDGER_CHECKPOINT_BYTES).bytes;
		const parsed = parseCheckpointJson(root, filePath, JSON.parse(body.toString("utf8")) as unknown);
		return parsed?.goalId === goalId ? parsed : null;
	} catch {
		return null;
	}
}

/** Persist the newest index as the only checkpoint; a derived optimization, so failures are ignored. */
function writeGoalCheckpoint(entry: GoalLedgerIndexEntry): void {
	try {
		const body = Buffer.from(JSON.stringify(checkpointJson(entry)), "utf8");
		if (body.length > MAX_LEDGER_CHECKPOINT_BYTES) return;
		atomicWriteRegularFile(entry.root, checkpointPathFor(entry.filePath), body);
	} catch {
		// The JSONL ledger remains authoritative.
	}
}

// ── index refresh ────────────────────────────────────────────────────────

/** Index the bytes appended after `entry.size`, then re-anchor the covered prefix. */
function scanGoalIndexTail(entry: GoalLedgerIndexEntry): GoalLedgerIndexEntry {
	const next = copyGoalIndex(entry);
	const buffer = Buffer.allocUnsafe(LEDGER_READ_CHUNK_BYTES);
	const fd = openRegularFile(next.root, next.filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK).fd;
	let finalStat: fs.Stats;
	let fingerprint = "";
	try {
		const opened = fs.fstatSync(fd);
		if (opened.dev !== next.dev || opened.ino !== next.ino || opened.size < next.size) {
			throw new LedgerChangedError("Goal ledger changed while its index was being applied.");
		}
		let position = next.size;
		while (true) {
			const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, position);
			if (bytesRead > 0) {
				position += bytesRead;
				feedLedgerBytes(next.line, buffer.subarray(0, bytesRead), (line) => acceptGoalIndexLine(next, line));
				continue;
			}
			finalStat = fs.fstatSync(fd);
			if (finalStat.size > position) continue;
			next.size = position;
			fingerprint = fingerprintLedgerPrefixFd(fd, next.size);
			break;
		}
	} finally {
		try {
			fs.closeSync(fd);
		} catch {
			// Preserve the scan result or primary validation failure.
		}
	}
	next.dev = finalStat!.dev;
	next.ino = finalStat!.ino;
	next.mtimeMs = finalStat!.mtimeMs;
	next.ctimeMs = finalStat!.ctimeMs;
	next.fingerprint = fingerprint;
	next.generation = {};
	boundGoalIndexEntry(next);
	return next;
}

function rebuildGoalIndex(root: string, filePath: string, goalId: string, identity: LedgerFileIdentity): GoalLedgerIndexEntry {
	return scanGoalIndexTail(emptyGoalIndex(root, filePath, goalId, { ...identity, size: 0 }));
}

function reusableGoalIndex(entry: GoalLedgerIndexEntry, identity: LedgerFileIdentity): GoalLedgerIndexEntry | null {
	if (!sameLedgerIdentity(entry, identity) || identity.size < entry.size) return null;
	// With no growth, changed timestamps prove an in-place rewrite. During
	// append growth timestamps necessarily change, so the append-only contract
	// is checked with fixed-size anchors; rereading every old byte would make
	// this path O(total ledger).
	if (identity.size === entry.size && (identity.mtimeMs !== entry.mtimeMs || identity.ctimeMs !== entry.ctimeMs)) return null;
	if (fingerprintLedgerPrefix(entry.root, entry.filePath, entry.size) !== entry.fingerprint) return null;
	return entry;
}

function refreshGoalIndexAttempt(root: string, filePath: string, goalId: string): GoalLedgerIndexEntry {
	const identity = statLedgerPath(root, filePath);
	if (!identity) return emptyGoalIndex(root, filePath, goalId, { dev: 0, ino: 0, size: 0, mtimeMs: 0, ctimeMs: 0 });
	const key = goalIndexKey(filePath, goalId);
	let memory = goalIndexCache.get(key);
	if (memory && sameLedgerSnapshot(memory, identity)) {
		try {
			if (fingerprintLedgerPrefix(root, filePath, memory.size) === memory.fingerprint) return rememberGoalIndex(memory);
		} catch {
			// Fall through to the authoritative rebuild path below.
		}
		memory = undefined;
	}
	let seed: GoalLedgerIndexEntry | null = null;
	try {
		const checkpoint = memory ?? readGoalCheckpoint(root, filePath, goalId);
		seed = checkpoint ? reusableGoalIndex(checkpoint, identity) : null;
	} catch {
		seed = null;
	}
	let refreshed: GoalLedgerIndexEntry;
	// A checkpoint that already covers the whole ledger needs no rewrite.
	let checkpointCurrent = !memory && !!seed && identity.size === seed.size;
	if (seed && identity.size === seed.size) refreshed = { ...copyGoalIndex(seed), ...identity };
	else if (seed) refreshed = scanGoalIndexTail(seed);
	else refreshed = rebuildGoalIndex(root, filePath, goalId, identity);

	let after = statLedgerPath(root, filePath);
	if (!after) throw new LedgerChangedError("Goal ledger disappeared while it was being indexed.");
	if (sameLedgerIdentity(refreshed, after) && after.size > refreshed.size) {
		const valid = reusableGoalIndex(refreshed, after);
		refreshed = valid ? scanGoalIndexTail(valid) : rebuildGoalIndex(root, filePath, goalId, after);
		checkpointCurrent = false;
		after = statLedgerPath(root, filePath);
		if (!after) throw new LedgerChangedError("Goal ledger disappeared while its appended tail was being indexed.");
	}
	if (!sameLedgerSnapshot(refreshed, after)) throw new LedgerChangedError("Goal ledger was replaced while it was being indexed.");
	if (!checkpointCurrent) writeGoalCheckpoint(refreshed);
	return rememberGoalIndex(refreshed);
}

function refreshGoalIndex(ctx: GoalLedgerContext, goalId: string): GoalLedgerIndexEntry {
	const root = ledgerRoot(ctx);
	const filePath = goalLedgerPath(ctx);
	const safeId = safeGoalId(goalId);
	let lastChange: LedgerChangedError | null = null;
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			return refreshGoalIndexAttempt(root, filePath, safeId);
		} catch (error) {
			if (!(error instanceof LedgerChangedError)) throw error;
			lastChange = error;
		}
	}
	throw new Error(`Goal ledger changed during three bounded index attempts: ${lastChange?.message ?? "unknown change"}`);
}

/** The index as a reader sees it, including a final event that has no newline yet. */
interface GoalLedgerView extends GoalLedgerFacts {
	entry: GoalLedgerIndexEntry;
	projection: GoalLedgerIndex;
	pendingEvent: GoalLedgerEvent | undefined;
	malformed: number;
	validEvents: number;
	matchingEvents: number;
}

function goalLedgerView(ctx: GoalLedgerContext, goalId: string): GoalLedgerView {
	const entry = refreshGoalIndex(ctx, goalId);
	const view: GoalLedgerView = {
		entry,
		projection: entry.projection,
		pendingEvent: undefined,
		malformed: entry.malformed,
		validEvents: entry.validEvents,
		matchingEvents: entry.matchingEvents,
		hasCompletionRequested: entry.hasCompletionRequested,
		completedAt: entry.completedAt,
		completedArchivePath: entry.completedArchivePath,
		archivedAt: entry.archivedAt,
		archivedArchivePath: entry.archivedArchivePath,
	};
	const pending = observePendingLedgerLine(entry.line);
	if (pending.kind === "malformed") view.malformed++;
	if (pending.kind === "event") {
		view.validEvents++;
		if (goalIdOf(pending.event) === entry.goalId) {
			view.matchingEvents++;
			view.pendingEvent = pending.event;
			view.projection = cloneProjection(entry.projection);
			indexGoalLedgerEvent(view.projection, pending.event, { oracle: false });
			applyGoalFacts(view, pending.event);
		}
	}
	return view;
}

/** Pinned audit/completion events outside `window` first (upstream order), then the window. */
function withPinnedEvents(projection: GoalLedgerIndex, window: GoalLedgerEvent[]): GoalLedgerEvent[] {
	const same = (a: GoalLedgerEvent | undefined, b: GoalLedgerEvent | undefined) => a === b || !!a && !!b && a.type === b.type && a.at === b.at && JSON.stringify(a) === JSON.stringify(b);
	const prior = same(projection.settledAudit, projection.audit) ? undefined : projection.settledAudit;
	const pinned = [prior, projection.completion, projection.auditStarted, projection.audit];
	return [...pinned.filter((event, index): event is GoalLedgerEvent => !!event
		&& !window.some(other => same(event, other))
		&& !pinned.slice(0, index).some(other => same(event, other))), ...window];
}

/**
 * One goal's exact facts and a bounded window of its events: the newest
 * `maxEvents` (default 64) of a retained tail of at most 4096 events and
 * eight MiB, preceded by the goal's latest audit and completion events when
 * they are older than the window.
 */
export function readGoalLedgerForGoal(
	ctx: GoalLedgerContext,
	goalId: string,
	options: { maxEvents?: number } = {},
): GoalLedgerGoalReadResult {
	const view = goalLedgerView(ctx, goalId);
	const maxEvents = normalizeEventLimit(options.maxEvents, DEFAULT_GOAL_EVENT_LIMIT);
	const retained = view.entry.tail.newest(view.pendingEvent ? maxEvents - 1 : maxEvents);
	const window = view.pendingEvent ? [...retained, view.pendingEvent] : retained;
	const audit = view.projection.audit;
	return {
		events: withPinnedEvents(view.projection, window),
		malformed: view.malformed,
		truncated: view.matchingEvents > window.length,
		validEvents: view.validEvents,
		revision: view.pendingEvent ? {} : view.entry.generation,
		hasCompletionRequested: view.hasCompletionRequested,
		completedAt: view.completedAt,
		completedArchivePath: view.completedArchivePath,
		archivedAt: view.archivedAt,
		archivedArchivePath: view.archivedArchivePath,
		latestAuditorResult: audit?.type === "audit_result" ? { verdict: audit.verdict, report: audit.report, at: audit.at } : undefined,
	};
}

/** Bounded runtime working set for prompts and audits: latest audit/completion events plus the 12 newest. */
export function goalRuntimeEvents(ctx: GoalLedgerContext, goalId: string): GoalLedgerEvent[] {
	const projection = goalLedgerView(ctx, goalId).projection;
	return withPinnedEvents(projection, [...projection.recent]);
}

/** Up to 64 deduplicated activity events in display order, for the dashboard. */
export function goalActivityEvents(ctx: GoalLedgerContext, goalId: string): GoalLedgerEvent[] {
	return indexedActivityEvents([...goalLedgerView(ctx, goalId).projection.activity]);
}



export function latestGoalLifecycleEvent(events: GoalLedgerEvent[], goalId: string): GoalLedgerEvent | undefined {
	for (let i = events.length - 1; i >= 0; i--) {
		const event = events[i]!
		if ("goalId" in event && event.goalId === goalId) {
			return event;
		}
	}
	return undefined;
}
