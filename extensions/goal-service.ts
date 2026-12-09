
import {createHash} from "node:crypto";
import {findTaskInTree} from "./goal-policy.ts";
import {legacyGoalContent} from "./storage/goal-legacy-admission.ts";
import { cloneGoal, nowIso, type GoalRecord, type GoalTask } from "./goal-record.ts";
import { findHistoricalArchivePath, readGoalLedgerForGoal, settleOracleOutcome, type GoalLedgerEvent } from "./goal-ledger-core.ts";
import {
	legacyReceipt,
	refreshActiveGoalPool,
	GOALS_DIR,
	ARCHIVED_GOALS_DIR,
	archiveGoalFile,
	archivedUsageOwner,
	archivedUsageOwnerAtPath,
	hasPendingArchiveRecovery,
	atomicWriteGoalFile,
	serializeGoalFile,
	readActiveGoalPoolView,
	resolveGoalPath,
	sanitizeGoalPaths,
	writeActiveGoalFile,
	readGoalFileSnapshotChecked,
	type GoalFileSnapshot,
} from "./storage/goal-files.ts";
import { acquireGoalLock, withGoalLock, type GoalLock } from "./storage/goal-lock-core.ts";
import {goalStorageRoot} from "./storage/goal-root.ts";
import { appendLedgerEventsBestEffort } from "./goal-ledger-sink.ts";
import { planReconcile } from "./goal-reconcile.ts";
import { applyTaskBatch, applyTaskUpdate, withUpdatedTask } from "./goal-task-update.ts";
import { TurnBuffer } from "./goal-turn-buffer.ts";
import { addUsage, UsageBaseline, usageSince } from "./goal-usage-baseline.ts";
import type {
	GoalMutationOutcome,
	GoalMutationResult,
	GoalMutationSpec,
	GoalServiceContext,
	GoalServiceRef,
	GoalTaskUpdateOutcome,
	GoalTaskUpdateSpec,
} from "./goal-service-types.ts";

export type { GoalMutationOutcome, GoalServiceRef, GoalTaskUpdateSpec };

const NO_FOCUSED_GOAL = "No focused goal to mutate.";
const NO_TASK_LIST = "The goal has no task list.";

/** All callers hold the original goal lock through verification, persistence, and readback. */
function admitLegacyGoalLocked(ctx: GoalServiceContext, activePath: string, shown: GoalRecord, fresh: GoalFileSnapshot) {
	const content = legacyGoalContent(ctx, activePath, shown, fresh);
	atomicWriteGoalFile(ctx, GOALS_DIR, activePath, content);
	const saved = readGoalFileSnapshotChecked(ctx, resolveGoalPath(ctx, GOALS_DIR, activePath));
	if (saved.goal?.id !== shown.id || saved.goal.createdAt !== shown.createdAt || !Buffer.from(content).equals(saved.bytes))
		throw new Error("Could not verify the migrated goal.");
	// The on-disk header may omit or misstate activePath. Keep the pathname
	// admitted under the lock as the in-memory owner without rewriting bytes.
	return {...saved, goal: {...saved.goal, activePath}};
}

function staleFocusTokenMessage(token: { goalId: string }): string {
	return `Mutation cancelled because goal ${token.goalId} is no longer focused in this session. The shared goal was not modified.`;
}

/** Ledger events a mutation spec produces for the written record; a throwing spec yields none. */
function ledgerEventsFor(spec: GoalMutationSpec, written: GoalRecord, onError: (error: unknown) => void): GoalLedgerEvent[] {
	if (!spec.ledger) return [];
	try {
		return typeof spec.ledger === "function" ? spec.ledger(written) : spec.ledger;
	} catch (error) {
		onError(error);
		return [];
	}
}

/**
 * GoalService — the extension's sole mutation boundary for goal records.
 *
 * Ordered pipeline for every focused-goal mutation (mirrors TECH.md storage
 * section):
 *
 *   1. safe focused record reconciliation from disk;
 *   2. expected goal id + focus revision check;
 *   3. mutation on a clone;
 *   4. active-file write (or archival for complete/clear/abort);
 *   5. ledger append best effort;
 *   6. in-memory pool/focus commit;
 *   7. runtime/UI effects (returned and signalled through the ref hooks).
 *
 * If the active-file write fails it throws, so memory/ledger/focus/archive are
 * never committed. A failed ledger append after the authoritative write keeps
 * the successful state transition and reports diagnostics via the hook, matching
 * the current best-effort ledger semantics.
 *
 * The parts that need no storage live next to it: the turn buffer
 * (goal-turn-buffer.ts), the reconcile decision (goal-reconcile.ts), task
 * updates (goal-task-update.ts) and usage merging (goal-usage-baseline.ts).
 */
/** Everything a goal file saves, in a fixed key order, except the two fields every write changes. */
function savedContent(goal: GoalRecord): string {
	const sorted = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(sorted);
		if (value === null || typeof value !== "object") return value;
		return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, item]) => [key, sorted(item)]));
	};
	const { updatedAt: _updatedAt, revision: _revision, ...rest } = goal;
	return JSON.stringify(sorted(rest));
}

/** Compare confirmed content while allowing independent additive usage. */
export function sameConfirmedGoal(fresh: GoalRecord, confirmed: GoalRecord): boolean {
	return fresh.id === confirmed.id && fresh.createdAt === confirmed.createdAt &&
		savedContent({...fresh, usage: confirmed.usage}) === savedContent(confirmed);
}

export class GoalService {
	private readonly ref: GoalServiceRef;
	private readonly usage = new UsageBaseline();
	private readonly turn = new TurnBuffer();
	private readonly pendingLockReleases = new Set<GoalLock>();
	private lastFlushed: {root: string; id: string; createdAt: string; content: string} | null = null;
	private readonly pendingExternalUsage = new Map<string, {ctx: GoalServiceContext; goal: GoalRecord; tokens: number; seconds: number; reportedMissing?: boolean; outcomes?: GoalLedgerEvent[]}>();
	private readonly unbillableExternalUsage: Array<{ctx: GoalServiceContext; goal: GoalRecord; tokens: number; seconds: number}> = [];
	private readonly auditDebits = new Set<Promise<string | undefined>>();
	constructor(ref: GoalServiceRef) {
		this.ref = ref;
	}

	/** Open (or reopen) the per-turn transaction for the focused goal. */
	beginTurn(ctx: GoalServiceContext, goalId: string | null): void {
		if (this.turn.active) {
			this.flushTurn(ctx);
			// Lock contention must not discard the previous transaction. Keep it
			// open so the next turn boundary retries the same buffered write.
			if (this.turn.active) return;
		}
		if (goalId) {
			const goal = this.ref.getFocused();
			if (!goal || goal.id !== goalId) return;
			const key = this.externalUsageKey(ctx, goalId, goal.createdAt);
			if (this.pendingExternalUsage.has(key)) {
				const result = this.flushPendingExternalUsage(key, ctx);
				if (!result || typeof result === "string" || this.pendingExternalUsage.has(key)) {
					this.ref.onDiagnostic({severity: "warning", source: "storage", goalId, message: "External usage remains pending; no turn was opened."});
					return;
				}
			}
		}
		this.turn.open(ctx, goalId, this.ref.getFocused());
	}

	/**
	 * Flush the buffered transaction: one lock acquire, one (archived or
	 * active) goal-file write with a revision bump, one batched ledger append.
	 * No-op when nothing was buffered. Returns the written record or null.
	 */
	flushTurn(ctx: GoalServiceContext): GoalRecord | null {
		if (!this.turn.active) return null;
		ctx = this.turn.context ?? ctx;
		this.turn.flushError = null;
		const goal = this.turn.goal;
		if (!goal) {
			this.turn.active = false;
			return null;
		}
		let lock: GoalLock;
		try {
			lock = this.acquireLock(ctx, goal.id);
		} catch {
			this.turn.flushError = "Goal storage is locked; pending changes have not been persisted.";
			// Another writer holds the lock; preserve the buffer so a later turn
			// boundary can retry it instead of silently losing the mutation.
			return null;
		}
		return this.runUnderGoalLock(lock, goal.id, () => {
			const freshSnapshot = this.readFreshDiskGoalSnapshot(ctx, goal);
			const freshDisk = freshSnapshot?.goal ?? null;
			const expected = this.turn.base ?? goal;
			const additiveWrite = !!freshDisk && freshDisk.usage.tokensUsed >= expected.usage.tokensUsed &&
				freshDisk.usage.activeSeconds >= expected.usage.activeSeconds &&
				(freshDisk.usage.tokensUsed !== expected.usage.tokensUsed || freshDisk.usage.activeSeconds !== expected.usage.activeSeconds);
			if (!freshDisk || goal.id !== expected.id || goal.createdAt !== expected.createdAt ||
				((freshDisk.revision ?? 0) !== (expected.revision ?? 0) && !additiveWrite) ||
				freshDisk.usage.tokensUsed < expected.usage.tokensUsed || freshDisk.usage.activeSeconds < expected.usage.activeSeconds ||
				savedContent({...freshDisk, usage: expected.usage}) !== savedContent(expected)) {
				this.rejectConflictedTurn(ctx, goal, expected, freshDisk);
				return null;
			}
			const next = { ...goal, usage: addUsage(freshDisk.usage, usageSince(goal.usage, expected.usage)), revision: (freshDisk.revision ?? 0) + 1 };
			// Only the locked total includes usage from both writers. Commit the limit
			// with that total, not as a second mutation after releasing the lock.
			const newlyLimited = next.status === "active" && typeof next.tokenBudget === "number" && next.usage.tokensUsed >= next.tokenBudget;
			if (newlyLimited) next.status = "budget_limited";
			const written = this.turn.archive || next.status === "complete"
				? this.archiveValidated(ctx, next, freshSnapshot!)
				: writeActiveGoalFile(ctx, next);
			this.turn.active = false;
			// A staged budget event predates the additive merge; report the total we wrote.
			const ledger = this.turn.ledger.map(event => event.type === "goal_budget_limited" && event.goalId === written.id
				? {...event, tokensUsed: written.usage.tokensUsed} : event);
			if (newlyLimited) ledger.push({type: "goal_budget_limited", goalId: written.id, budget: written.tokenBudget!, tokensUsed: written.usage.tokensUsed, at: written.updatedAt});
			this.appendMutationLedger(ctx, written, ledger);
			this.usage.track(written);
			this.lastFlushed = {root: goalStorageRoot(ctx), id: written.id, createdAt: written.createdAt, content: savedContent(written)};
			if (this.ref.getFocusedGoalId() === written.id) {
				this.ref.setFocused(written);
				if (newlyLimited) this.ref.onBufferedBudgetLimit?.();
			} else this.ref.getPool().set(written.id, written);
			return written;
		});
	}

	private retainTurnDelta(ctx: GoalServiceContext, goal: GoalRecord, base: GoalRecord): void {
		// Lifetime totals from different incarnations never measure this turn's work.
		if (goal.id !== base.id || goal.createdAt !== base.createdAt) {
			this.ref.onDiagnostic({severity: "warning", source: "storage", goalId: goal.id, message: "Cannot recover turn usage from a different goal incarnation."});
			return;
		}
		const delta = usageSince(goal.usage, base.usage);
		if (delta.tokens || delta.seconds) this.enqueueExternalUsage(ctx, goal, delta.tokens, delta.seconds);
	}
	/**
	 * Reject the speculative transaction: never overwrite another writer. The
	 * session retains its own usage delta separately while the goal still exists,
	 * and forgets the goal when it is gone.
	 */
	private rejectConflictedTurn(ctx: GoalServiceContext, goal: GoalRecord, expected: GoalRecord, freshDisk: GoalRecord | null): void {
		const message = `Goal ${goal.id} changed in another process; buffered changes were rejected. Refresh and retry.`;
		this.turn.flushError = message;
		this.turn.reject();
		this.retainTurnDelta(ctx, goal, expected);
		if (freshDisk && this.ref.getFocusedGoalId() === goal.id) {
			this.ref.setFocused(freshDisk);
			this.usage.track(freshDisk);
		} else if (!freshDisk) {
			this.ref.getPool().delete(goal.id);
			if (this.ref.getFocusedGoalId() === goal.id) {
				this.ref.assignFocusedGoalId(null);
				this.ref.onFocusedGoalLost(goal.id, ctx);
			}
		}
		this.ref.onDiagnostic({ severity: "warning", source: "storage", goalId: goal.id, message });
	}

	/** Completion must never audit state that failed to flush. */
	flushForAudit(ctx: GoalServiceContext): string | null {
		this.flushTurn(ctx);
		return this.turn.flushError;
	}

	/** End the turn: flush any pending transaction (safe to call always). */
	endTurn(ctx: GoalServiceContext): void {
		this.flushTurn(ctx);
	}

	/** True while the transaction buffer is open. */
	isTurnBuffered(): boolean {
		return this.turn.active;
	}

	private appendLedger(ctx: GoalServiceContext, events: GoalLedgerEvent[]): boolean {
		return appendLedgerEventsBestEffort(ctx, events, diagnostic => this.ref.onDiagnostic(diagnostic));
	}

	/** A committed budget crossing cannot be emitted by a later transition. Retry its history, not its usage. */
	private appendMutationLedger(ctx: GoalServiceContext, written: GoalRecord, events: GoalLedgerEvent[]): void {
		let accepted = false;
		try { accepted = this.appendLedger(ctx, events); }
		finally {
			if (!accepted) for (const event of events) {
				if (event.type === "goal_budget_limited") this.deferOutcomeWithUsage(ctx, written, event);
			}
		}
	}
	private reportLedgerSpecError(goalId: string, error: unknown): void {
		this.ref.onDiagnostic({ severity: "warning", source: "ledger", goalId, message: `Ledger spec error during goal mutation: ${String(error)}` });
	}

	private reportGoalLockReleaseFailure(goalId: string, error: unknown): void {
		this.ref.onDiagnostic({ severity: "warning", source: "lock", goalId, message: `Goal lock release failed after the operation completed; its result was preserved: ${error instanceof Error ? error.message : String(error)}` });
	}

	private retryPendingLockReleases(): void {
		for (const lock of this.pendingLockReleases) {
			try { lock.release(); this.pendingLockReleases.delete(lock); } catch { /* retain for the next attempt */ }
		}
	}

	private acquireLock(ctx: GoalServiceContext, goalId: string, options?: {attempts?: number; retryMs?: number; staleTtlMs?: number}): GoalLock {
		this.retryPendingLockReleases();
		return acquireGoalLock(ctx, goalId, options);
	}

	private runUnderGoalLock<T>(lock: GoalLock, goalId: string, body: () => T): T {
		try {
			return withGoalLock(lock, body, error => { this.pendingLockReleases.add(lock); this.reportGoalLockReleaseFailure(goalId, error); });
		} catch (error) {
			// Release is idempotent; retaining even after a body-only failure is safe.
			this.pendingLockReleases.add(lock);
			throw error;
		}
	}

	/** Safe focused record reconciliation from disk. */
	reconcileFocused(ctx: GoalServiceContext, opts: { preserveMemoryUsage?: boolean } = {}): boolean {
		const focused = this.ref.getFocusedGoalId();
		const current = this.ref.getFocused();
		const key = focused && current?.id === focused ? this.externalUsageKey(ctx, focused, current.createdAt) : null;
		if (key && focused && this.pendingExternalUsage.has(key)) {
			const result = this.flushPendingExternalUsage(key, ctx);
			if (result === null) return false;
			if (result === "missing") {
				this.ref.getPool().delete(focused);
				this.ref.assignFocusedGoalId(null);
				this.ref.onFocusedGoalLost(focused, ctx);
				return false;
			}
			if (result === "replaced") return this.reconcileFocused(ctx, opts);
			if (this.pendingExternalUsage.has(key)) return false;
		}
		const source = readActiveGoalPoolView(ctx);
		// A refresh is not a new selection. Never adopt a replacement legacy file as the displayed owner.
		if (current && legacyReceipt(current)) {
			const observed = source.get(current.id);
			if (observed && legacyReceipt(observed) !== legacyReceipt(current)) return false;
		}
		const plan = planReconcile({
			current: this.ref.getFocused(),
			focusedGoalId: this.ref.getFocusedGoalId(),
			view: this.ref.getPool(),
			source,
			buffered: this.turn.active ? this.turn.goal : null,
			preserveMemoryUsage: opts.preserveMemoryUsage,
		});
		switch (plan.kind) {
			case "unchanged":
				if (plan.goal) this.ref.onReconciled(plan.goal);
				return true;
			case "pool-only":
				this.ref.replacePool(plan.pool);
				return true;
			case "focus":
				this.ref.replacePool(plan.pool);
				plan.pool.set(plan.goal.id, plan.goal);
				this.ref.assignFocusedGoalId(plan.goal.id);
				if (plan.fromDisk) {
					// A clean turn may adopt another writer's usage before its first local debit.
					// Its baseline must follow the disk sample, not the merged memory total.
					const disk = source.get(plan.goal.id);
					if (disk && !this.turn.goal && this.turn.base && this.canBufferUsage(ctx, disk)) {
						this.turn.base = {...disk, usage: {...disk.usage}};
					}
					this.ref.onReconciled(plan.goal);
					this.usage.track(plan.goal);
				}
				return true;
			case "lost":
				this.ref.replacePool(plan.pool);
				this.ref.assignFocusedGoalId(null);
				this.ref.onFocusedGoalLost(plan.lostGoalId, ctx);
				return false;
		}
	}

	/** Commit the pick before publishing focus. A paused no-op still needs a locked read. */
	writeSelected(ctx: GoalServiceContext, shown: GoalRecord, change?: (fresh: GoalRecord) => GoalRecord): GoalRecord | null {
		if (this.turn.active && this.flushForAudit(ctx)) return null;
		if (this.pendingExternalUsage.has(this.externalUsageKey(ctx, shown.id, shown.createdAt))) return null;
		let lock: GoalLock;
		try { lock = this.acquireLock(ctx, shown.id); } catch { return null; }
		return this.runUnderGoalLock(lock, shown.id, () => {
			const snapshot = this.readFreshDiskGoalSnapshot(ctx, shown);
			let fresh = snapshot?.goal;
			if (!snapshot || !fresh || fresh.id !== shown.id || fresh.createdAt !== shown.createdAt || fresh.status !== shown.status || legacyReceipt(fresh) !== legacyReceipt(shown)) return null;
			if (!change && fresh.status === "paused") return fresh;
			if (!change && fresh.status !== "active") return null;
			if (legacyReceipt(shown)) {
				try { fresh = admitLegacyGoalLocked(ctx, shown.activePath!, shown, snapshot).goal!; }
				catch { return null; }
			}
			const next = change ? change(fresh) : {...fresh, status: "paused" as const, stopReason: "user" as const,
				autoContinue: false, pauseReason: undefined, pauseSuggestedAction: undefined};
			const written = writeActiveGoalFile(ctx, {...next, revision: (fresh.revision ?? 0) + 1, updatedAt: nowIso()});
			this.usage.track(written);
			if (!change) this.appendLedger(ctx, [{type: "goal_paused", goalId: written.id, reason: "user", status: "paused", at: written.updatedAt}]);
			return written;
		});
	}
	private readFreshDiskGoalSnapshot(ctx: GoalServiceContext, current: GoalRecord): GoalFileSnapshot | null {
		if (!current.activePath) return null;
		const filePath = resolveGoalPath(ctx, GOALS_DIR, current.activePath);
		try {
			const snapshot = readGoalFileSnapshotChecked(ctx, filePath);
			if (!snapshot.goal) throw new Error(`Could not read a valid goal record from ${current.activePath}`);
			// The descriptor was opened at this checked path; never trust a stale
			// or missing path embedded in the file for a subsequent write.
			return {...snapshot, goal: {...snapshot.goal, activePath: current.activePath}};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
	}

	/** Archive exactly the active file validated under the goal lock. */
	private archiveValidated(ctx: GoalServiceContext, goal: GoalRecord, source: GoalFileSnapshot): GoalRecord {
		if (hasPendingArchiveRecovery(ctx, goal.id, goal.createdAt))
			throw new Error(`Goal ${goal.id} has a pending recovery claim; finish recovery before archival.`);
		return archiveGoalFile(ctx, goal, source, (error, quarantinePath) => this.ref.onDiagnostic({
			severity: "warning",
			source: "storage",
			goalId: goal.id,
			message: `Goal archive committed, but its private claim could not be removed; inspect and remove ${quarantinePath} manually: ${error instanceof Error ? error.message : String(error)}`,
		}));
	}

	/**
	 * The single ordered mutation pipeline for a focused goal.
	 * Returns the written record plus focus-change effects; the extension maps
	 * failures to user-facing results.
	 *
	 * Cross-process control (follow-up Stage 4): after the session-local
	 * validation, an exclusive per-goal lock is acquired (bounded, with stale
	 * recovery) and the authoritative file is re-read under the lock. If the
	 * persisted revision differs from the one captured at reconciliation, the
	 * mutation returns a typed conflict carrying the current revision instead
	 * of overwriting blindly. On success the revision is incremented, the file
	 * is written atomically, ledger events are appended best-effort, memory is
	 * committed, and the lock is released in a finally block.
	 */
	apply(ctx: GoalServiceContext, spec: GoalMutationSpec): GoalMutationOutcome {
		// 1. reconcile (unless the caller opts out — e.g. the tweak path, which
		//    must not clobber the authoritative new objective with the old file).
		const previous = this.ref.getFocused();
		// Even callers that skip ordinary reconciliation must settle queued usage
		// before a new draft can take that goal's usage baseline.
		if (spec.reconcile === false && previous && this.hasPendingExternalUsage(ctx, previous.id)) {
			if (!this.reconcileFocused(ctx)) return {ok: false, message: "Goal usage is still pending; retry the mutation after recovery."};
			const recovered = this.ref.getFocused();
			if (recovered?.id !== previous.id || recovered.createdAt !== previous.createdAt || recovered.status !== previous.status) {
				return {ok: false, message: "Goal changed during usage recovery; review it and retry the mutation."};
			}
		} else if (spec.reconcile !== false && !this.reconcileFocused(ctx)) {
			return { ok: false, message: "The focused goal was lost during reconciliation; the mutation was not applied." };
		}
		const current = this.ref.getFocused();
		if (!current) return { ok: false, message: NO_FOCUSED_GOAL };

		// 2. expected goal id + focus revision validation.
		if (spec.expectedGoalId != null && current.id !== spec.expectedGoalId) {
			return { ok: false, message: `Mutation rejected: expected goal ${spec.expectedGoalId} but the focused goal is ${current.id}.` };
		}
		if (spec.focusToken && !this.ref.isTokenCurrent(spec.focusToken)) {
			return { ok: false, message: staleFocusTokenMessage(spec.focusToken) };
		}

		// During a turn the mutation is buffered in memory (no lock, no disk write
		// yet); the flush acquires the lock, writes, and appends the ledger once.
		if (this.turn.active) {
			if (spec.validateFresh) {
				// A validated mutation of B can use B's lock without flushing A's draft.
				if (this.turn.goalId && this.turn.goalId !== current.id && this.turn.sameStorage(ctx)) return this.applyLocked(ctx, spec, current);
				return { ok: false, message: "Goal changes are still buffered; flush and retry." };
			}
			return this.applyBuffered(ctx, spec, current);
		}
		return this.applyLocked(ctx, spec, current);
	}

	/** A rejected user control must not remain staged for a later turn-end flush. */
	applyImmediate(ctx: GoalServiceContext, spec: GoalMutationSpec): GoalMutationOutcome {
		const intended = this.ref.getFocused();
		if (!intended) return {ok: false, message: NO_FOCUSED_GOAL};
		const {id, createdAt, status} = intended;
		try {
			if (this.turn.active) {
				this.flushTurn(ctx);
				if (this.turn.flushError) return {ok: false, message: this.turn.flushError};
			}
			return this.apply(ctx, {
				...spec,
				expectedGoalId: spec.expectedGoalId ?? id,
				rebaseUsage: true,
				validateFresh: fresh => fresh.id !== id || fresh.createdAt !== createdAt || fresh.status !== status
					? "Goal changed before the control was applied; refresh and retry."
					: spec.validateFresh?.(fresh),
			});
		} catch (error) {
			return {ok: false, message: error instanceof Error ? error.message : String(error)};
		}
	}

	/** Buffered mutation path: the flush at turn end does the single write + ledger batch. */
	admitFocusedWork(ctx: GoalServiceContext, current: GoalRecord): GoalRecord {
		if (!legacyReceipt(current)) return current;
		const saved = this.runUnderGoalLock(this.acquireLock(ctx, current.id), current.id, () => {
			const snapshot = this.readFreshDiskGoalSnapshot(ctx, current);
			if (!snapshot) throw new Error("Selected legacy goal no longer exists.");
			return admitLegacyGoalLocked(ctx, current.activePath!, current, snapshot).goal!;
		});
		if (this.canBufferUsage(ctx, current)) this.turn.base = {...saved, usage: this.turn.base?.usage ?? saved.usage};
		const admitted = {...saved, usage: current.usage};
		this.ref.setFocused(admitted);
		return admitted;
	}

	private applyBuffered(ctx: GoalServiceContext, spec: GoalMutationSpec, current: GoalRecord): GoalMutationOutcome {
		if (this.turn.goalId !== null && current.id !== this.turn.goalId) {
			// Focus changed mid-turn: persist the previous buffer first.
			this.flushTurn(ctx);
			if (this.turn.active) return { ok: false, message: this.turn.flushError ?? "Previous goal changes are still awaiting persistence." };
			this.turn.switchTo(current);
		}
		if (!this.canBufferUsage(ctx, current)) return {ok: false, message: "Goal incarnation changed during this turn; retry after the turn is flushed."};
		const receipt = legacyReceipt(current);
		if (this.turn.base && legacyReceipt(this.turn.base) !== receipt)
			return {ok: false, message: "Goal changed after selection; retry the buffered mutation."};
		if (receipt) {
			try {
				current = this.admitFocusedWork(ctx, current);
			} catch (error) { return {ok: false, message: String(error)}; }
		}
		if (!this.turn.goal) this.turn.stage(current);
		const mutated = sanitizeGoalPaths(ctx, {
			...spec.mutate(cloneGoal(current)),
			revision: (current.revision ?? 0) + 1,
		});
		this.turn.ledger.push(...ledgerEventsFor(spec, mutated, error => this.reportLedgerSpecError(mutated.id, error)));
		this.turn.goal = mutated;
		this.turn.archive = spec.archive === true;
		return this.commitMutation(spec, current.id, mutated);
	}

	/** Immediate mutation path: exclusive per-goal lock + optimistic revision check. */
	private applyLocked(ctx: GoalServiceContext, spec: GoalMutationSpec, current: GoalRecord): GoalMutationOutcome {
		const capturedRevision = current.revision ?? 0;
		const lock = this.acquireLock(ctx, current.id);
		return this.runUnderGoalLock(lock, current.id, (): GoalMutationOutcome => {
			let freshSnapshot = this.readFreshDiskGoalSnapshot(ctx, current);
			let freshDisk = freshSnapshot?.goal ?? null;
			if (!freshSnapshot || !freshDisk) {
				return { ok: false, message: `Goal ${current.id} was deleted or archived by another process while this mutation was in progress; the mutation was not applied.` };
			}
			if (freshDisk.createdAt !== current.createdAt || freshDisk.id !== current.id || legacyReceipt(freshDisk) !== legacyReceipt(current))
				return {ok: false, message: "Goal was replaced; the mutation was not applied."};
			const validationError = spec.validateFresh?.(freshDisk);
			if (validationError) return { ok: false, message: validationError };
			const diskRevision = freshDisk.revision ?? 0;
			if (diskRevision !== capturedRevision && !(spec.rebaseUsage && spec.validateFresh)) {
				return { ok: false, message: `Goal ${current.id} was modified by another process (revision ${capturedRevision} -> ${diskRevision}); current revision is ${diskRevision}. Refresh and retry; the mutation was not applied.` };
			}

			if (legacyReceipt(current)) {
				try { freshSnapshot = admitLegacyGoalLocked(ctx, current.activePath!, current, freshSnapshot); }
				catch (error) { return {ok: false, message: String(error)}; }
				freshDisk = freshSnapshot.goal!;
				current = {...freshDisk, usage: current.usage};
				this.ref.setFocused(current);
			}
			// 3. mutation on a clone (after an optional authoritative objective merge).
			const base = spec.rebaseUsage && spec.validateFresh
				? { ...freshDisk, usage: addUsage(freshDisk.usage, this.usage.deltaFor(current, freshDisk)) }
				: spec.refreshFromDisk ? { ...current, objective: freshDisk.objective } : current;
			if (spec.alreadyApplied?.(freshDisk)) {
				// Adopt the winning record without marking any rebased local usage as persisted.
				return {...this.commitMutation(spec, current.id, base, freshDisk), unchanged: true};
			}
			const mutated = {
				...spec.mutate(cloneGoal(base)),
				revision: diskRevision + 1,
			};

			// 4. authoritative file write (active or archive). A failure here throws
			//    and prevents any memory/ledger/focus/archive commit.
			const written = spec.archive ? this.archiveValidated(ctx, mutated, freshSnapshot) : writeActiveGoalFile(ctx, mutated);

			this.appendMutationLedger(ctx, written, ledgerEventsFor(spec, written, error => this.reportLedgerSpecError(written.id, error)));

			return this.commitMutation(spec, current.id, written);
		});
	}

	/** In-memory pool/focus commit and runtime/UI effects of a written mutation. */
	private commitMutation(spec: GoalMutationSpec, previousGoalId: string, written: GoalRecord, baseline = written): GoalMutationResult {
		const commitFocused = spec.commitFocused !== false;
		if (commitFocused) {
			this.ref.setFocused(written);
			this.usage.track(baseline);
		}
		const goalId = commitFocused ? written.id : this.ref.getFocusedGoalId();
		const focusChanged = commitFocused && previousGoalId !== written.id;
		if (focusChanged) this.ref.onFocusChanged(previousGoalId, written.id);
		return { ok: true, goal: written, previousGoalId, goalId, focusChanged };
	}

	/**
	 * Disk-fresh single-task transaction. During a turn it applies to the
	 * buffered goal in memory (validation still runs against the in-turn
	 * state) and the flush writes once. Otherwise:
	 *  1. reconcile the focused record;
	 *  2. validate focus token/id;
	 *  3. acquire the per-goal lock and re-read the authoritative file;
	 *  4. a stale writer retries ONCE with the fresh state — the transition
	 *     validation re-checks that the same task and relevant status/structure
	 *     are unchanged, so a genuinely concurrent edit is rejected rather than
	 *     silently merged;
	 *  5. load the fresh task, validate the transition, update only that task;
	 *  6. write with an incremented revision, append the ledger, and commit.
	 * Expected races (removed task, removed task list) return typed failures
	 * instead of throwing.
	 */
	updateTask(ctx: GoalServiceContext, spec: GoalTaskUpdateSpec): GoalTaskUpdateOutcome {
		if (this.turn.active) {
			const focused = this.ref.getFocused();
			if (!focused || !this.canBufferUsage(ctx, focused)) return {ok: false, message: "Another goal owns the open turn; retry the task update after it is flushed."};
			return this.updateTaskBuffered(ctx, spec);
		}
		return this.updateTaskAttempt(ctx, spec, 1);
	}

	private updateTaskBuffered(ctx: GoalServiceContext, spec: GoalTaskUpdateSpec): GoalTaskUpdateOutcome {
		let current = this.turn.goal ?? this.ref.getFocused();
		if (!current) return { ok: false, message: NO_FOCUSED_GOAL };
		if (spec.focusToken && !this.ref.isTokenCurrent(spec.focusToken)) {
			return { ok: false, message: staleFocusTokenMessage(spec.focusToken) };
		}
		if (!current.taskList) return { ok: false, message: NO_TASK_LIST };
		if (legacyReceipt(current)) {
			try { current = this.admitFocusedWork(ctx, current); }
			catch (error) { return {ok: false, message: String(error)}; }
		}
		if (!current.taskList) return { ok: false, message: NO_TASK_LIST };
		const applied = applyTaskUpdate(current.taskList.tasks, spec);
		if (!applied.ok) return applied;
		const { updatedTask, updatedTasks } = applied;
		const mutated = sanitizeGoalPaths(ctx, withUpdatedTask(current, spec, updatedTask, updatedTasks, (current.revision ?? 0) + 1));
		this.turn.ledger.push(...this.taskLedgerEvents(spec, mutated, updatedTask));
		this.turn.goal = mutated;
		this.ref.setFocused(mutated);
		return { ok: true, goal: mutated, task: updatedTask };
	}

	/** Ordered all-or-nothing batch. Each validator sees earlier changes in the clone. */
	updateTasks(ctx: GoalServiceContext, specs: GoalTaskUpdateSpec[]): GoalMutationOutcome {
		if (!this.reconcileFocused(ctx)) return { ok: false, message: NO_FOCUSED_GOAL };
		const current = this.ref.getFocused();
		if (!current?.taskList) return { ok: false, message: NO_TASK_LIST };
		if (specs.some(spec => spec.focusToken && !this.ref.isTokenCurrent(spec.focusToken)))
			return {ok: false, message: "The focused goal changed; no updates applied."};
		const run = (): GoalMutationOutcome => {
			let base = current;
			if (this.turn.active && legacyReceipt(base)) {
				try { base = this.admitFocusedWork(ctx, base); }
				catch (error) { return {ok: false, message: String(error)}; }
			}
			if (!this.turn.active) {
				const snapshot = this.readFreshDiskGoalSnapshot(ctx, current);
				let fresh = snapshot?.goal;
				if (!fresh || fresh.createdAt !== current.createdAt || legacyReceipt(fresh) !== legacyReceipt(current) || (fresh.revision ?? 0) !== (current.revision ?? 0)) return { ok: false, message: "The goal changed in another process; no updates applied. Refresh and retry." };
				if (legacyReceipt(current)) {
					try {
						fresh = admitLegacyGoalLocked(ctx, current.activePath!, current, snapshot!).goal!;
						this.ref.setFocused(fresh);
					} catch (error) { return {ok: false, message: String(error)}; }
				}
				if (fresh.status !== "active" || !fresh.taskList) return { ok: false, message: "The persisted goal is no longer active with tasks; no updates applied." };
				base = { ...fresh, usage: current.usage };
			}
			const next = cloneGoal(base);
			const batch = applyTaskBatch(next, specs, token => this.ref.isTokenCurrent(token));
			if (!batch.ok) return batch;
			if (this.turn.active) return this.apply(ctx, { reconcile: false, expectedGoalId: current.id, focusToken: specs[0]?.focusToken, mutate: () => next, ledger: batch.events });
			const written = writeActiveGoalFile(ctx, { ...next, revision: (base.revision ?? 0) + 1 });
			this.appendLedger(ctx, batch.events);
			this.usage.track(written);
			this.ref.setFocused(written);
			return { ok: true, goal: written, previousGoalId: current.id, goalId: written.id, focusChanged: false };
		};
		return this.turn.active ? run() : this.runUnderGoalLock(this.acquireLock(ctx, current.id), current.id, run);
	}

	private updateTaskAttempt(ctx: GoalServiceContext, spec: GoalTaskUpdateSpec, retriesLeft: number, original?: GoalRecord): GoalTaskUpdateOutcome {
		if (!this.reconcileFocused(ctx)) {
			return { ok: false, message: "The focused goal was lost during reconciliation; the task was not updated." };
		}
		const current = this.ref.getFocused();
		if (!current) return { ok: false, message: NO_FOCUSED_GOAL };
		if (spec.focusToken && !this.ref.isTokenCurrent(spec.focusToken)) {
			return { ok: false, message: staleFocusTokenMessage(spec.focusToken) };
		}
		if (original && (current.id !== original.id || current.createdAt !== original.createdAt || JSON.stringify(findTaskInTree(current.taskList?.tasks ?? [], spec.taskId)) !== JSON.stringify(findTaskInTree(original.taskList?.tasks ?? [], spec.taskId)))) return {ok: false, message: "Goal tasks changed during retry; the task was not updated."};
		const capturedRevision = current.revision ?? 0;
		const lock = this.acquireLock(ctx, current.id);
		let retryRequested = false;
		let retryReleaseFailed = false;
		let retryReleaseError: unknown;
		let outcome: GoalTaskUpdateOutcome | null;
		try {
		outcome = withGoalLock<GoalTaskUpdateOutcome | null>(lock, () => {
			const snapshot = this.readFreshDiskGoalSnapshot(ctx, current);
			let freshDisk = snapshot?.goal;
			if (!freshDisk || freshDisk.id !== current.id || freshDisk.createdAt !== current.createdAt || legacyReceipt(freshDisk) !== legacyReceipt(current)) {
				return { ok: false, message: `Goal ${current.id} was deleted, archived or replaced while the task update was in progress; the task was not updated.` };
			}
			if (freshDisk.status !== "active") return {ok: false, message: "The persisted goal is no longer active; the task was not updated."};
			if (legacyReceipt(current)) {
				try {
					freshDisk = admitLegacyGoalLocked(ctx, current.activePath!, current, snapshot!).goal!;
					this.ref.setFocused(freshDisk);
				} catch (error) { return {ok: false, message: String(error)}; }
			}
			const diskRevision = freshDisk.revision ?? 0;
			if (diskRevision !== capturedRevision) {
				if (retriesLeft > 0) {
					retryRequested = true;
					return null;
				}
				return { ok: false, message: `Goal ${current.id} was modified by another process (revision ${capturedRevision} -> ${diskRevision}); current revision is ${diskRevision}. The task was not updated.` };
			}
			const base = legacyReceipt(current) ? freshDisk : { ...current, objective: freshDisk.objective };
			if (!base.taskList) return { ok: false, message: NO_TASK_LIST };
			const applied = applyTaskUpdate(base.taskList.tasks, spec);
			if (!applied.ok) return applied;
			const { updatedTask, updatedTasks } = applied;
			const written = writeActiveGoalFile(ctx, withUpdatedTask(base, spec, updatedTask, updatedTasks, capturedRevision + 1));
			this.appendLedger(ctx, this.taskLedgerEvents(spec, written, updatedTask));
			this.ref.setFocused(written);
			return { ok: true, goal: written, task: updatedTask };
		}, (error) => {
			this.pendingLockReleases.add(lock);
			if (retryRequested) { retryReleaseFailed = true; retryReleaseError = error; }
			else this.reportGoalLockReleaseFailure(current.id, error);
		});
		} catch (error) {
			this.pendingLockReleases.add(lock);
			throw error;
		}
		if (retryReleaseFailed) throw retryReleaseError;
		if (retryRequested) {
			refreshActiveGoalPool(ctx);
			return this.updateTaskAttempt(ctx, spec, retriesLeft - 1, original ?? current);
		}
		return outcome!;
	}

	/** Ledger events for a task update. An unexpected spec error keeps the state transition and is reported. */
	private taskLedgerEvents(spec: GoalTaskUpdateSpec, written: GoalRecord, updatedTask: GoalTask): GoalLedgerEvent[] {
		if (!spec.ledger) return [];
		try {
			return spec.ledger(written, updatedTask);
		} catch (err) {
			this.ref.onDiagnostic({
				severity: "warning",
				source: "ledger",
				goalId: spec.taskId,
				message: `Ledger spec error during task update: ${String(err)}`,
			});
			return [];
		}
	}

	private externalUsageKey(ctx: GoalServiceContext, goalId: string, createdAt: string): string {
		return JSON.stringify([ctx.cwd, goalStorageRoot(ctx), goalId, createdAt]);
	}

	hasPendingExternalUsage(ctx: GoalServiceContext, goalId: string): boolean {
		const goal = this.ref.getFocused();
		return !!goal && goal.id === goalId && this.pendingExternalUsage.has(this.externalUsageKey(ctx, goalId, goal.createdAt));
	}

	deferOutcomeWithUsage(ctx: GoalServiceContext, goal: GoalRecord, event: GoalLedgerEvent): void {
		const key = this.enqueueExternalUsage(ctx, goal, 0, 0);
		(this.pendingExternalUsage.get(key)!.outcomes ??= []).push(event);
	}

	private enqueueExternalUsage(ctx: GoalServiceContext, goal: GoalRecord, tokens: number, seconds: number): string {
		const storage = {cwd: ctx.cwd, goalStorageRoot: goalStorageRoot(ctx)};
		const key = this.externalUsageKey(storage, goal.id, goal.createdAt);
		const pending = this.pendingExternalUsage.get(key);
		// Flushing a buffered turn can enqueue history while recovery owns this entry.
		if (pending) {
			pending.goal = goal;
			pending.tokens += tokens;
			pending.seconds += seconds;
		} else {
			this.pendingExternalUsage.set(key, {ctx: storage, goal, tokens, seconds});
		}
		return key;
	}

	deferBudgetEnforcement(ctx: GoalServiceContext, reason: string): void {
		const goal = this.ref.getFocused();
		if (goal) {
			this.enqueueExternalUsage(ctx, goal, 0, 0);
			this.ref.onDiagnostic({severity: "warning", source: "storage", goalId: goal.id, message: `Budget enforcement deferred: ${reason}`});
		}
	}

	/** Keep a provider's billing owner even after its verdict and UI have been retired. */
	beginAuditDebit(ctx: GoalServiceContext, goal: GoalRecord): (detachedTokens?: number) => void {
		let finish!: (key?: string) => void;
		const ticket = new Promise<string | undefined>(resolve => {finish = resolve;});
		this.auditDebits.add(ticket);
		return (tokens = 0) => {
			if (!this.auditDebits.delete(ticket)) return;
			let key: string | undefined;
			try {
				if (tokens > 0) {
					key = this.enqueueExternalUsage(ctx, goal, tokens, 0);
					// Detached billing uses captured storage only. A matching open draft must settle first.
					if (!this.canBufferUsage(ctx, goal)) this.flushPendingExternalUsage(key);
				}
			} finally {finish(key);}
		};
	}

	/** Join only requests already in flight. Never clean up a successor session after an await. */
	async joinAuditDebits(waitForStorage = false): Promise<void> {
		const keys = new Set((await Promise.all(this.auditDebits)).filter((key): key is string => key !== undefined));
		for (const key of keys) {
			if (!key) continue;
			const pending = this.pendingExternalUsage.get(key);
			if (pending && !this.canBufferUsage(pending.ctx, pending.goal)) this.flushPendingExternalUsage(key);
		}
		if (waitForStorage) await this.drainPendingUsageOnShutdown(keys);
	}

	/** Before runner disposal, retry only captured owner keys. Do not adopt records or update the UI. */
	async drainPendingUsageOnShutdown(keys = new Set(this.pendingExternalUsage.keys())): Promise<void> {
		if (!keys.size && !this.pendingLockReleases.size) return;
		const {finishUsageArchiveRecovery} = await import("./goal-recovery.ts");
		for (let delay = 25; keys.size || this.pendingLockReleases.size; delay = Math.min(1000, delay * 2)) {
			this.retryPendingLockReleases();
			for (const key of keys) {
				const pending = this.pendingExternalUsage.get(key);
				if (pending && !this.canBufferUsage(pending.ctx, pending.goal)) this.flushPendingExternalUsage(key, undefined, false, finishUsageArchiveRecovery);
				if (!this.pendingExternalUsage.has(key)) keys.delete(key);
			}
			if (keys.size || this.pendingLockReleases.size) await new Promise(resolve => setTimeout(resolve, delay));
		}
	}
	retainExternalUsage(ctx: GoalServiceContext, goal: GoalRecord, tokens: number, seconds: number): void {
		this.enqueueExternalUsage(ctx, goal, tokens, seconds);
	}


	/** Record out-of-turn usage without overwriting the authoritative goal fields. */
	chargeExternalUsage(ctx: GoalServiceContext, tokens: number, seconds: number, onQueued?: () => void): GoalRecord | null {
		const current = this.ref.getFocused();
		if (!current) return null;
		// A matching draft owns its local delta; recovery flushes that draft separately.
		const local = this.turn.goal && this.canBufferUsage(ctx, current) ? {tokens: 0, seconds: 0} : this.usage.deltaFor(current, current);
		const key = this.enqueueExternalUsage(ctx, current, tokens + local.tokens, seconds + local.seconds);
		onQueued?.();
		if (local.tokens || local.seconds) this.ref.setFocused({...current, usage: {
			tokensUsed: current.usage.tokensUsed - local.tokens, activeSeconds: current.usage.activeSeconds - local.seconds}});
		const result = this.flushPendingExternalUsage(key, ctx, false);
		return typeof result === "string" ? null : result;
	}

	/** Retry an unpersisted external charge against the current locked disk record. */
	private flushPendingExternalUsage(key: string, currentCtx?: GoalServiceContext, recovered = true,
		finishArchive?: typeof archivedUsageOwner): GoalRecord | "missing" | "replaced" | null {
		const pending = this.pendingExternalUsage.get(key);
		if (!pending) return this.ref.getFocused();
		const goalId = pending.goal.id;
		const storageFailure = (operation: string, error: unknown) => {
			this.ref.onDiagnostic({severity: "warning", source: "storage", goalId, message: `${operation}: ${error instanceof Error ? error.message : String(error)}`});
			return null;
		};
		// Adopt a recovered total only after this owner's open transaction is settled.
		// Teardown has already transferred an unflushed draft when it drains without currentCtx.
		if (currentCtx && this.canBufferUsage(pending.ctx, pending.goal)) {
			this.flushTurn(pending.ctx);
			if (this.turn.active || this.turn.flushError) return null;
		}
		let lock: GoalLock;
		try { lock = this.acquireLock(pending.ctx, goalId, {attempts: 4, retryMs: 25}); }
		catch { return null; }
		const written = this.runUnderGoalLock(lock, goalId, () => {
			const finish = () => {
				while (pending.outcomes?.length) {
					const event = pending.outcomes[0]!;
					const result = settleOracleOutcome(pending.ctx, event);
					if (!result.ok) {
						if (result.permanent && event.type !== "ledger_event_omitted") {
							const value = pending.goal.createdAt;
							const createdAt = value.length <= 128 && !value.startsWith("sha256:") ? value
								: "sha256:" + createHash("sha256").update(value, "utf16le").digest("hex");
							pending.outcomes[0] = {type: "ledger_event_omitted", goalId, createdAt,
								eventType: event.type.slice(0, 80), omissionId: crypto.randomUUID(), reason: result.permanent, at: nowIso()};
							continue;
						}
						this.ref.onDiagnostic({severity: "warning", source: "ledger", goalId, message: `Deferred event not settled: ${String(result.error)}`});
						return false;
					}
					pending.outcomes.shift();
				}
				return this.pendingExternalUsage.delete(key);
			};
			let snapshot: GoalFileSnapshot | null;
			try { snapshot = this.readFreshDiskGoalSnapshot(pending.ctx, pending.goal); }
			catch (error) {
				return storageFailure("External usage retry failed", error);
			}
			const fresh = snapshot?.goal;
			let marked: boolean;
			try { marked = hasPendingArchiveRecovery(pending.ctx, goalId, pending.goal.createdAt); }
			catch (error) { return storageFailure("Recovery marker check failed", error); }
			if (marked && !finishArchive) return null;
			if (marked || !snapshot || !fresh || fresh.id !== goalId || fresh.createdAt !== pending.goal.createdAt) {
				if (!marked && !pending.tokens && !pending.seconds && pending.outcomes?.length) {
					if (!finish()) return null;
					return fresh ? "replaced" as const : "missing" as const;
				}
				// Archival may finish before a cancelled provider reports its usage.
				// Read the published path, not a guess from the pre-archive timestamp.
				try {
					const ledger = readGoalLedgerForGoal(pending.ctx, goalId);
					const hints = [ledger.archivedArchivePath, ledger.completedArchivePath];
					let archived: GoalRecord | null;
					if (marked && finishArchive) archived = finishArchive(pending.ctx, pending.goal, hints);
					else {
						archived = hints.map(hint => archivedUsageOwnerAtPath(pending.ctx, pending.goal, hint)).find(Boolean) ?? null;
						if (!archived) {
							const historical = findHistoricalArchivePath(pending.ctx, goalId, path => !!archivedUsageOwnerAtPath(pending.ctx, pending.goal, path));
							archived = archivedUsageOwner(pending.ctx, pending.goal, [historical]);
						}
					}
					if (archived?.archivedPath) {
						const path = archived.archivedPath;
						const next = {...archived, usage: addUsage(archived.usage, pending), updatedAt: nowIso(), revision: (archived.revision ?? 0) + 1};
						atomicWriteGoalFile(pending.ctx, ARCHIVED_GOALS_DIR, path, serializeGoalFile(next));
						pending.tokens = pending.seconds = 0;
						if (!finish()) return null;
						return next;
					}
				} catch (error) {
					return storageFailure("Archived usage retry failed", error);
				}
				if (!finish()) return null;
				this.unbillableExternalUsage.push(pending);
				this.ref.onDiagnostic({severity: "warning", source: "storage", goalId, message: "Pending external usage cannot be billed: its active goal is missing or replaced; usage remains in memory."});
				return fresh ? "replaced" as const : "missing" as const;
			}
			const usage = addUsage(fresh.usage, {tokens: pending.tokens, seconds: pending.seconds});
			const reachedBudget = !currentCtx && fresh.status === "active" && typeof fresh.tokenBudget === "number" && usage.tokensUsed >= fresh.tokenBudget;
			let written: GoalRecord;
			try { written = !reachedBudget && !pending.tokens && !pending.seconds && pending.outcomes?.length ? fresh : writeActiveGoalFile(pending.ctx, {...fresh, usage,
				status: reachedBudget ? "budget_limited" : fresh.status,
				updatedAt: nowIso(), revision: (fresh.revision ?? 0) + 1}); }
			catch (error) {
				return storageFailure("External usage write failed", error);
			}
			// Disk accepted this delta. Ledger contention must retain the outcome, never the charge.
			pending.tokens = pending.seconds = 0;
			if (reachedBudget) (pending.outcomes ??= []).push({type: "goal_budget_limited", goalId, budget: fresh.tokenBudget!, tokensUsed: written.usage.tokensUsed, at: written.updatedAt});
			if (!finish()) return null;
			if (this.ref.getFocusedGoalId() === goalId && currentCtx?.cwd === pending.ctx.cwd && !!currentCtx && goalStorageRoot(currentCtx) === pending.ctx.goalStorageRoot) {
				this.usage.track(written);
				this.ref.setFocused(written);
			}
			return written;
		});
		if (written && typeof written !== "string" && !written.archivedPath && recovered && currentCtx && this.ref.getFocusedGoalId() === goalId &&
			currentCtx.cwd === pending.ctx.cwd && goalStorageRoot(currentCtx) === pending.ctx.goalStorageRoot) {
			this.ref.onExternalUsageRecovered?.(written, currentCtx);
		}
		return written;
	}
	/** Write the record (archived once complete), record it as the usage baseline and focus it. */
	private writeFocused(ctx: GoalServiceContext, record: GoalRecord, source: GoalFileSnapshot): GoalRecord {
		const written = record.status === "complete" ? this.archiveValidated(ctx, record, source) : writeActiveGoalFile(ctx, record);
		this.usage.track(written);
		this.ref.setFocused(written);
		return written;
	}

	canBufferUsage(ctx: GoalServiceContext, goal: GoalRecord): boolean {
		const owner = this.turn.base ?? this.turn.goal;
		return this.turn.active && this.turn.sameStorage(ctx) && (!owner || (owner.id === goal.id && owner.createdAt === goal.createdAt));
	}

	prepareTurnUsage(ctx: GoalServiceContext, goal: GoalRecord): void {
		if (this.canBufferUsage(ctx, goal) && !this.turn.base && !this.turn.goal) this.turn.stage(goal);
	}

	/**
	 * Persist the focused goal: bump updatedAt, merge objective from disk, write
	 * active or archive. Serialized by the per-goal lock with a short bounded
	 * budget. If another process bumped the revision meanwhile, the persist
	 * does not clobber the disk's authoritative fields — instead the session's
	 * additive usage/accounting delta since the last baseline is merged onto
	 * the disk record (concurrent work is never silently dropped).
	 */
	persist(ctx: GoalServiceContext): GoalRecord | null {
		const focused = this.ref.getFocusedGoalId();
		const currentGoal = this.ref.getFocused();
		const key = focused && currentGoal?.id === focused ? this.externalUsageKey(ctx, focused, currentGoal.createdAt) : null;
		if (key && this.pendingExternalUsage.has(key)) {
			if (!("ui" in ctx)) return null;
			const result = this.flushPendingExternalUsage(key, ctx);
			if (!result || typeof result === "string" || this.pendingExternalUsage.has(key)) return null;
		}
		const current = this.ref.getFocused();
		if (!current || legacyReceipt(current)) return null;
		// Within a turn the persist is buffered; the flush at turn end performs
		// the single write + ledger batch.
		if (this.turn.active) {
			// Focus may have moved while the previous owner's flush was locked.
			// Never pair the new focus with that transaction's usage baseline.
			if (!this.canBufferUsage(ctx, current)) return null;
			const next = { ...current, updatedAt: nowIso() };
			this.turn.goal = next;
			this.ref.setFocused(next);
			return next;
		}
		// A successful flush already saved this exact owner and state. A newer
		// disk record needs no write unless local state or usage changed.
		const last = this.lastFlushed;
		if (last && last.root === goalStorageRoot(ctx) && last.id === current.id && last.createdAt === current.createdAt && last.content === savedContent(current)) return current;
		const capturedRevision = current.revision ?? 0;
		let lock: GoalLock;
		try {
			lock = this.acquireLock(ctx, current.id, { attempts: 4, retryMs: 25 }); // 100ms bound
		} catch {
			// Another writer holds the goal lock; skip this persist tick.
			return null;
		}
		return this.runUnderGoalLock(lock, current.id, () => {
			const freshSnapshot = this.readFreshDiskGoalSnapshot(ctx, current);
			const freshDisk = freshSnapshot?.goal ?? null;
			if (!freshSnapshot || !freshDisk || freshDisk.id !== current.id || freshDisk.createdAt !== current.createdAt) return null;
			if ((freshDisk.revision ?? 0) !== capturedRevision) {
				// Revision moved concurrently: merge only the additive usage
				// delta from this session onto the disk record and advance its
				// revision. All other fields stay authoritative from disk.
				const delta = this.usage.deltaFor(current, freshDisk);
				if (delta.tokens === 0 && delta.seconds === 0) return null;
				const merged = {
					...freshDisk,
					usage: addUsage(freshDisk.usage, delta),
					updatedAt: nowIso(),
					revision: (freshDisk.revision ?? 0) + 1,
				};
				return this.writeFocused(ctx, merged, freshSnapshot);
			}
			// The turn-end flush already saved this goal. When the file holds exactly
			// what memory holds, a write would only bump the revision and the time,
			// so skip it: the second goal write and pool snapshot rewrite of every turn.
			if (savedContent(freshDisk) === savedContent(current)) return current;
			return this.writeFocused(ctx, { ...current, objective: freshDisk.objective, updatedAt: nowIso(), revision: capturedRevision + 1 }, freshSnapshot);
		});
	}

	/** Create a goal: write active file → ledger → memory/focus commit. */
	create(ctx: GoalServiceContext, spec: { goal: GoalRecord; ledger?: GoalLedgerEvent[] }): GoalMutationResult {
		const lock = this.acquireLock(ctx, spec.goal.id);
		return this.runUnderGoalLock(lock, spec.goal.id, () => {
			const previousGoalId = this.ref.getFocused()?.id ?? null;
			const written = writeActiveGoalFile(ctx, spec.goal);
			if (spec.ledger) this.appendLedger(ctx, spec.ledger);
			this.ref.setFocused(written);
			this.usage.track(written);
			const focusChanged = previousGoalId !== written.id;
			if (focusChanged) this.ref.onFocusChanged(previousGoalId, written.id);
			return { ok: true, goal: written, previousGoalId, goalId: written.id, focusChanged };
		});
	}

	/** Audit outcomes can bypass the current turn without flushing unrelated work. */
	appendEvents(ctx: GoalServiceContext, events: GoalLedgerEvent[], opts: {immediate?: boolean} = {}): boolean {
		if (this.turn.active && !opts.immediate && this.turn.sameStorage(ctx)) {
			this.turn.ledger.push(...events);
			return true;
		}
		return this.appendLedger(ctx, events);
	}

	/** Detach an outgoing session's buffer after its final persistence attempt. */
	endSession(ctx?: GoalServiceContext): void {
		try {
			const storage = this.turn.context ?? ctx;
			if (storage) this.flushTurn(storage);
		} finally {
			this.retryPendingLockReleases();
			if (this.turn.active) {
				const storage = this.turn.context ?? ctx, goal = this.turn.goal, base = this.turn.base;
				if (storage && goal && base) {
					this.retainTurnDelta(storage, goal, base);
				}
				this.ref.onDiagnostic({severity: "warning", source: "storage", message: this.turn.flushError ?? "Outgoing goal changes could not be persisted before session replacement."});
			}
			for (const key of this.pendingExternalUsage.keys()) {
				try { this.flushPendingExternalUsage(key, undefined, false); }
				catch (error) { this.ref.onDiagnostic({severity: "warning", source: "storage", message: `External usage drain failed: ${error instanceof Error ? error.message : String(error)}`}); }
			}
			if (this.pendingExternalUsage.size || this.unbillableExternalUsage.length) this.ref.onDiagnostic({severity: "warning", source: "storage", message: "External usage remains pending in memory and could not be persisted before session replacement."});
			this.turn.reset();
			this.usage.clear();
		}
	}
}
