import {isDeepStrictEqual} from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { budgetReached } from "./goal-accounting.ts";
import { cloneGoal, nowIso, type GoalRecord } from "./goal-record.ts";
import {goalStorageContext, goalStorageRoot} from "./storage/goal-root.ts";
import { legacyReceipt } from "./storage/goal-files.ts";

import type { GoalProgressDeps, AccountingOwner } from "./goal-progress-types.ts";

/** Charges tokens and time to the focused goal and moves it to budget_limited when the budget runs out. */
export class GoalProgress {
	private deps: GoalProgressDeps;
	private accountingOwner: AccountingOwner | null = null;

	constructor(deps: GoalProgressDeps) {
		this.deps = deps;
	}

	private rejectReplacedOwner(ctx: ExtensionContext, current: GoalRecord | null, completedTurnTokens?: number): boolean {
		const owner = this.accountingOwner;
		const {accounting, goalService} = this.deps;
		if (!owner || !current || current.id !== owner.goal.id ||
			(!accounting.isActiveFor(owner.goal.id) && !accounting.isStoppedFor(owner.goal.id))) return false;
		const storageChanged = !!owner.storage && (owner.storage.cwd !== ctx.cwd || owner.storage.goalStorageRoot !== goalStorageRoot(ctx));
		if (!storageChanged && current.createdAt === owner.goal.createdAt) return false;
		const debit = accounting.isActiveFor(owner.goal.id)
			? accounting.charge({completedTurnTokens})
			: {tokens: Math.max(0, Math.trunc(completedTurnTokens ?? 0)), seconds: 0};
		if (debit.tokens || debit.seconds) goalService.retainExternalUsage(owner.storage ?? ctx, owner.goal, debit.tokens, debit.seconds);
		if (completedTurnTokens === undefined) accounting.clear();
		else { accounting.reset(); this.accountingOwner = null; }
		return true;
	}

	/** Starts timing the focused goal, unless something says it should not accrue time right now. */
	begin(ctx?: ExtensionContext): AccountingOwner | undefined {
		const { session, accounting } = this.deps;
		const scheduler = this.deps.scheduler();
		const goal = session.goal;
		const runningElsewhere = session.runningGoalId && session.runningGoalId !== goal?.id;
		if (scheduler.isDenied() || runningElsewhere || scheduler.isWaiting() || this.deps.interruption().isHeld() || goal?.status !== "active" || !!legacyReceipt(goal)) {
			accounting.reset();
			return;
		}
		this.accountingOwner = {goal: cloneGoal(goal), storage: ctx ? goalStorageContext(ctx) : undefined};
		accounting.begin(goal.id);
		return this.accountingOwner;
	}

	charge(ctx: ExtensionContext, opts: { completedTurnTokens?: number; runningGoalId?: string; turnOwner?: AccountingOwner; onAccepted?: () => void } = {}): boolean {
		const { session, accounting, goalService } = this.deps;
		const owner = opts.turnOwner;
		const runningId = owner?.goal.id ?? opts.runningGoalId ?? session.runningGoalId;
		if (this.deps.scheduler().isDenied()) {
			accounting.clear();
			opts.onAccepted?.(); // Denied work is intentionally not billed.
			return false;
		}
		// Focus commands can stop or restart the timer while the provider is still
		// producing this turn. Its final usage belongs to the owner captured at turn_start.
		if (owner?.storage && opts.completedTurnTokens !== undefined) {
			const sameStorage = owner.storage.cwd === ctx.cwd && owner.storage.goalStorageRoot === goalStorageRoot(ctx);
			const sameId = session.goal?.id === owner.goal.id;
			const replaced = sameId && session.goal?.createdAt !== owner.goal.createdAt;
			if (!sameStorage || !sameId || replaced || (!accounting.isActiveFor(owner.goal.id) && !accounting.isStoppedFor(owner.goal.id))) {
				const debit = this.accountingOwner === owner && accounting.isActiveFor(owner.goal.id)
					? accounting.charge(opts) : {tokens: Math.max(0, Math.trunc(opts.completedTurnTokens)), seconds: 0};
				if (debit.tokens || debit.seconds) goalService.retainExternalUsage(owner.storage, owner.goal, debit.tokens, debit.seconds);
				if (this.accountingOwner === owner) accounting.reset();
				opts.onAccepted?.();
				return false;
			}
		}
		if (runningId && runningId !== session.goal?.id) {
			const owner = this.accountingOwner;
			if (owner?.goal.id === runningId && owner.storage &&
				(accounting.isActiveFor(runningId) || accounting.isStoppedFor(runningId))) {
				const debit = accounting.isActiveFor(runningId) ? accounting.charge(opts)
					: {tokens: Math.max(0, Math.trunc(opts.completedTurnTokens ?? 0)), seconds: 0};
				if (debit.tokens || debit.seconds) goalService.retainExternalUsage(owner.storage, owner.goal, debit.tokens, debit.seconds);
				if (opts.completedTurnTokens !== undefined) accounting.reset();
				opts.onAccepted?.();
			}
			accounting.clear();
			return false;
		}
		// A complete goal waits for archival at turn end, so skip the disk check for it.
		const focused = session.goal;
		if (this.rejectReplacedOwner(ctx, focused, opts.completedTurnTokens)) { opts.onAccepted?.(); return false; }
		if (focused && goalService.hasPendingExternalUsage(ctx, focused.id)) {
			// Capture the parent turn before retrying: recovery can itself stop accounting.
			const debit = accounting.isActiveFor(focused.id)
				? accounting.charge({completedTurnTokens: opts.completedTurnTokens})
				: {tokens: opts.completedTurnTokens !== undefined && accounting.takeStopped(focused.id) ? Math.max(0, Math.trunc(opts.completedTurnTokens)) : 0, seconds: 0};
			if (debit.tokens || debit.seconds) {
				const saved = goalService.chargeExternalUsage(ctx, debit.tokens, debit.seconds, opts.onAccepted);
				if (opts.completedTurnTokens !== undefined) accounting.reset();
				if (!saved) return false;
				return this.onExternalUsageRecovered(ctx, opts.completedTurnTokens === undefined);
			}
			if (!goalService.reconcileFocused(ctx, {preserveMemoryUsage: true})) return false;
			return false;
		}
		if (focused?.activePath && focused.status !== "complete") {
			// Losing focus during reconciliation must not lose the final interval with it.
			const seconds = owner && accounting.isActiveFor(owner.goal.id) ? accounting.liveSeconds() : 0;
			let reconciled = false;
			try { reconciled = goalService.reconcileFocused(ctx, {preserveMemoryUsage: true}); }
			finally {
				if (!reconciled && owner?.storage && opts.completedTurnTokens !== undefined) {
					goalService.retainExternalUsage(owner.storage, owner.goal, opts.completedTurnTokens, seconds);
					if (this.accountingOwner === owner) accounting.reset();
					opts.onAccepted?.();
				}
			}
			if (!reconciled) return false;
		}
		const goal = session.goal;
		if (this.rejectReplacedOwner(ctx, goal, opts.completedTurnTokens)) { opts.onAccepted?.(); return false; }
		if (!goal || goal.status !== "active" || !accounting.isActiveFor(goal.id)) {
			// The turn that completed, paused or blocked the goal still spent its tokens (the time was already billed).
			const lateTokens = Math.max(0, Math.trunc(opts.completedTurnTokens ?? 0));
			if (goal && lateTokens > 0 && accounting.takeStopped(goal.id)) {
				// Completion has closed the turn buffer. Retain the debit before acknowledging
				// the provider, even when the following archive and teardown both hit a lock.
				if (goal.status === "complete") {
					goalService.chargeExternalUsage(ctx, lateTokens, 0, opts.onAccepted);
					return false;
				}
				return this.addUsage(ctx, lateTokens, 0, true, false, opts.onAccepted).budgetTransition;
			}
			// Keep the goal remembered: this turn's own tokens arrive at turn end.
			if (goal && goal.status !== "active") accounting.clear();
			else this.begin(ctx);
			opts.onAccepted?.(); // No accounting interval or stopped turn belonged to this goal.
			return false;
		}

		// The charge is idempotent: the same interval is never billed twice.
		const { tokens, seconds } = accounting.charge({ completedTurnTokens: opts.completedTurnTokens });
		if (tokens === 0 && seconds === 0) { opts.onAccepted?.(); return false; }
		return this.addUsage(ctx, tokens, seconds, true, opts.completedTurnTokens === undefined, opts.onAccepted).budgetTransition;
	}

	/** Apply the budget effects of an external charge persisted after lock contention. */
	onExternalUsageRecovered(ctx: ExtensionContext, preserveTurnDebit = true): boolean {
		const goal = this.deps.session.goal;
		if (!goal) return false;
		const transitioned = goal.status === "active" && typeof goal.tokenBudget === "number" && budgetReached(goal)
			? this.limitBudget(ctx, goal.tokenBudget, preserveTurnDebit) : false;
		this.deps.watch.warnAboutBudget(ctx, goal);
		return transitioned;
	}

	/** Bills tokens spent outside the main turns, such as an audit, to the focused goal. */
	chargeTokens(ctx: ExtensionContext, tokens: number, onAccepted?: () => void): {budgetTransition: boolean; persisted: boolean} {
		const spent = Math.max(0, Math.trunc(tokens));
		if (spent <= 0 || !this.deps.session.goal) return {budgetTransition: false, persisted: true};
		return this.addUsage(ctx, spent, 0, true, true, onAccepted);
	}

	private addUsage(ctx: ExtensionContext, tokens: number, seconds: number, save = true, preserveTurnDebit = true, onAccepted?: () => void): {budgetTransition: boolean; persisted: boolean} {
		const { session } = this.deps;
		const goal = session.goal;
		if (!goal) return {budgetTransition: false, persisted: false};
		let persisted = true;
		if (save && !this.deps.goalService.canBufferUsage(ctx, goal)) {
			persisted = this.deps.goalService.chargeExternalUsage(ctx, tokens, seconds, onAccepted) !== null;
			this.deps.updateUI(ctx);
		} else {
			this.deps.goalService.prepareTurnUsage(ctx, goal);
			const next = cloneGoal(goal);
			next.usage.tokensUsed += tokens;
			next.usage.activeSeconds += seconds;
			next.updatedAt = nowIso();
			session.goal = next;
			onAccepted?.();
			persisted = !save || this.deps.persist(ctx);
		}
		if (!persisted) {
			if (!preserveTurnDebit) this.deps.accounting.reset();
			return {budgetTransition: false, persisted: false};
		}

		// Saving can replace the goal with what was written, so read it back.
		const saved = session.goal;
		if (!saved) return {budgetTransition: false, persisted};
		const reachesBudget = saved.status === "active" && typeof saved.tokenBudget === "number" && budgetReached(saved);
		if (reachesBudget && !preserveTurnDebit) this.deps.accounting.reset();
		const budgetTransition = reachesBudget ? this.limitBudget(ctx, saved.tokenBudget!, preserveTurnDebit) : false;
		this.deps.watch.warnAboutBudget(ctx, saved);
		return {budgetTransition, persisted};
	}

	/**
	 * Marks the goal budget_limited exactly once. It is no longer active, so
	 * accounting stops and this cannot fire again. Records the ledger event,
	 * arms the one-time wrap-up reminder, and cancels pending continuations.
	 */
	private limitBudget(ctx: ExtensionContext, budget: number, preserveTurnDebit = true): boolean {
		const { goalService, runtime, accounting, session } = this.deps;
		const expected = session.goal;
		if (!expected) return false;
		const state = (goal: GoalRecord) => {
			const {usage, updatedAt, revision, ...rest} = goal;
			void usage; void updatedAt; void revision;
			return JSON.parse(JSON.stringify(rest));
		};
		let transition;
		try { transition = goalService.apply(ctx, {
			reconcile: false,
			...(!goalService.canBufferUsage(ctx, expected) ? {validateFresh: (fresh: GoalRecord) =>
				isDeepStrictEqual(state(fresh), state(expected)) ? undefined : "Goal changed before budget transition", rebaseUsage: true} : {}),
			mutate: (g) => ({ ...g, status: "budget_limited" as const, updatedAt: nowIso() }),
			ledger: (written) => [{
				type: "goal_budget_limited",
				goalId: written.id,
				budget,
				tokensUsed: written.usage.tokensUsed,
				at: written.updatedAt,
			}],
		}); } catch (error) {
			goalService.deferBudgetEnforcement(ctx, error instanceof Error ? error.message : String(error));
			return false;
		}
		if (!transition.ok) {
			goalService.deferBudgetEnforcement(ctx, transition.message);
			return false;
		}
		runtime.armPostBudgetReminder();
		runtime.clearContinuationState();
		if (preserveTurnDebit) accounting.clear(); else accounting.reset();
		this.deps.updateUI(ctx);
		return true;
	}
}
