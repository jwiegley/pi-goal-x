import * as fs from "node:fs";
import * as path from "node:path";
import { goalStoragePath } from "./storage/goal-root.ts";
import { openRegularFile } from "./storage/safe-fs.ts";
import { safeIdPart } from "./goal-record.ts";
import type { GoalLedgerEvent } from "./goal-ledger-events.ts";
import type { GoalLedgerContext } from "./goal-ledger-types.ts";
import { isValidLedgerEvent, sanitizeEvent } from "./goal-ledger-validate.ts";

export const GOAL_LEDGER_FILE = ".pi/goals/goal_events.jsonl";
export const LEDGER_READ_CHUNK_BYTES = 64 * 1024;
export const MAX_LEDGER_LINE_BYTES = 1024 * 1024;

export function safeGoalId(value: string): string {
	return safeIdPart(value);
}

export function goalIdOf(event: GoalLedgerEvent): string | null {
	return "goalId" in event ? event.goalId : null;
}

export function goalLedgerPath(ctx: GoalLedgerContext): string {
	return goalStoragePath(ctx, GOAL_LEDGER_FILE);
}

/** Every protected ledger path is checked from the project directory down. */
export function ledgerRoot(ctx: GoalLedgerContext): string {
	return path.resolve(ctx.cwd);
}

// ── streaming line reader ────────────────────────────────────────────────

export type ParsedLedgerLine =
	| { kind: "empty" }
	| { kind: "malformed" }
	| { kind: "event"; event: GoalLedgerEvent };

export interface LedgerLineState {
	/** Bytes of the current, not yet newline-terminated line. */
	pending: Buffer;
	/** The current line already exceeded MAX_LEDGER_LINE_BYTES; skip it until its newline. */
	discardingOversizedLine: boolean;
}

function parseLedgerLine(line: Buffer): ParsedLedgerLine {
	const trimmed = line.toString("utf8").trim();
	if (!trimmed) return { kind: "empty" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed) as unknown;
	} catch {
		return { kind: "malformed" };
	}
	if (!isValidLedgerEvent(parsed)) return { kind: "malformed" };
	return { kind: "event", event: sanitizeEvent(parsed) };
}

function appendLineSegment(state: LedgerLineState, segment: Buffer): void {
	if (state.discardingOversizedLine || segment.length === 0) return;
	if (state.pending.length + segment.length > MAX_LEDGER_LINE_BYTES) {
		state.pending = Buffer.alloc(0);
		state.discardingOversizedLine = true;
		return;
	}
	// The read buffer is reused, so a retained segment must be copied.
	state.pending = state.pending.length === 0
		? Buffer.from(segment)
		: Buffer.concat([state.pending, segment], state.pending.length + segment.length);
}

function finishLedgerLine(state: LedgerLineState): ParsedLedgerLine {
	if (state.discardingOversizedLine) {
		state.pending = Buffer.alloc(0);
		state.discardingOversizedLine = false;
		return { kind: "malformed" };
	}
	const result = parseLedgerLine(state.pending);
	state.pending = Buffer.alloc(0);
	return result;
}

export function feedLedgerBytes(state: LedgerLineState, bytes: Buffer, onLine: (line: ParsedLedgerLine) => void): void {
	let cursor = 0;
	while (cursor < bytes.length) {
		const newline = bytes.indexOf(0x0a, cursor);
		const end = newline < 0 ? bytes.length : newline;
		appendLineSegment(state, bytes.subarray(cursor, end));
		if (newline < 0) return;
		onLine(finishLedgerLine(state));
		cursor = newline + 1;
	}
}

/** A final line without its newline is visible to readers but stays pending for the next scan. */
export function observePendingLedgerLine(state: LedgerLineState): ParsedLedgerLine {
	if (state.discardingOversizedLine) return { kind: "malformed" };
	return parseLedgerLine(state.pending);
}

// ── whole-ledger streaming scans ─────────────────────────────────────────

interface LedgerScanStats {
	malformed: number;
	validEvents: number;
	coveredBytes: number;
}

export function scanGoalLedgerPath(
	root: string,
	filePath: string,
	visit: (event: GoalLedgerEvent) => void,
): LedgerScanStats {
	let fd: number;
	try {
		fd = openRegularFile(root, filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK).fd;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { malformed: 0, validEvents: 0, coveredBytes: 0 };
		throw error;
	}
	const buffer = Buffer.allocUnsafe(LEDGER_READ_CHUNK_BYTES);
	const lineState: LedgerLineState = { pending: Buffer.alloc(0), discardingOversizedLine: false };
	let malformed = 0;
	let validEvents = 0;
	let position = 0;
	const accept = (line: ParsedLedgerLine): void => {
		if (line.kind === "empty") return;
		if (line.kind === "malformed") {
			malformed++;
			return;
		}
		// Visitor failures are implementation errors, not malformed input.
		visit(line.event);
		validEvents++;
	};
	try {
		while (true) {
			const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, position);
			if (bytesRead === 0) break;
			position += bytesRead;
			feedLedgerBytes(lineState, buffer.subarray(0, bytesRead), accept);
		}
		accept(observePendingLedgerLine(lineState));
	} finally {
		try {
			fs.closeSync(fd);
		} catch {
			// Preserve the scan result or primary read failure; never retry an fd
			// whose close state is unspecified.
		}
	}
	return { malformed, validEvents, coveredBytes: position };
}

/** Stream historical archive events when newer same-ID incarnations supersede index hints. */
export function findHistoricalArchivePath(ctx: GoalLedgerContext, goalId: string, matches: (path: string) => boolean): string | undefined {
	let latest: string | undefined;
	scanGoalLedgerPath(ledgerRoot(ctx), goalLedgerPath(ctx), event => {
		if ((event.type === "goal_archived" || event.type === "goal_completed") && event.goalId === goalId && event.archivePath && matches(event.archivePath)) latest = event.archivePath;
	});
	return latest;
}

export interface GoalLedgerFacts {
	hasCompletionRequested: boolean;
	completedAt: string | undefined;
	completedArchivePath: string | undefined;
	archivedAt: string | undefined;
	archivedArchivePath: string | undefined;
}

export function applyGoalFacts(facts: GoalLedgerFacts, event: GoalLedgerEvent): void {
	if (event.type === "completion_requested") facts.hasCompletionRequested = true;
	if (event.type === "goal_completed") {
		facts.completedAt = event.at;
		facts.completedArchivePath = event.archivePath;
	}
	if (event.type === "goal_archived") {
		facts.archivedAt = event.at;
		facts.archivedArchivePath = event.archivePath;
	}
}

/** Late billing needs only the two archive hints, not the dashboard index. */
export function readArchiveHints(ctx: GoalLedgerContext, goalId: string): Array<string | undefined> {
	const id = safeGoalId(goalId);
	const facts: GoalLedgerFacts = {
		hasCompletionRequested: false, completedAt: undefined, completedArchivePath: undefined,
		archivedAt: undefined, archivedArchivePath: undefined,
	};
	scanGoalLedgerPath(ledgerRoot(ctx), goalLedgerPath(ctx), event => {
		if (goalIdOf(event) === id) applyGoalFacts(facts, event);
	});
	return [facts.archivedArchivePath, facts.completedArchivePath];
}
