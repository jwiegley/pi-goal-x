import type { AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { commandHint } from "./goal-controls.ts";
import { goalDetails, goalTextResult } from "./goal-format.ts";
import { validateGoalAgentPause, validateGoalBlock } from "./goal-policy.ts";
import { goalOracleState, type GoalLedgerEvent } from "./goal-ledger-core.ts";
import { nowIso } from "./goal-record.ts";
import { goalStorageContext } from "./storage/goal-root.ts";
import type {
	GoalDiskSync,
	GoalFocusedGoalAccess,
	GoalLoadedCommands,
	GoalOperationGuard,
	GoalProgressCharge,
	GoalRecordWriter,
	GoalRunControl,
	GoalTurnStopMarker,
	GoalUiRefresh,
	GoalSessionHandles,
	ServiceSlice,
} from "./goal-core-types.ts";

/** What the blocked and agent-pause flows read and change. */
export type GoalUpdateFlowsCore = GoalFocusedGoalAccess &
	Pick<GoalSessionHandles, "sessionOwner"> &
	GoalOperationGuard &
	GoalUiRefresh &
	GoalTurnStopMarker &
	GoalRunControl &
	GoalDiskSync &
	GoalLoadedCommands &
	GoalRecordWriter &
	GoalProgressCharge &
	ServiceSlice<"admitFocusedWork" | "beginAuditDebit" | "deferOutcomeWithUsage">;
import {
	oracleAdviceId,
	buildBlockerFingerprint,
	rearmOracleAdvice,
	renderActionableOracleAdvice,
	renderOracleAdviceReminder,
	runBlockerOracle,
} from "./goal-oracle.ts";
import { type ResolvedGoalOracleSettings } from "./settings/schema.ts";
import { loadSettingsSnapshot } from "./settings/resolve.ts";

/** Immediate writes return false if the ledger did not accept the event. */
function appendBestEffort(core: GoalUpdateFlowsCore, ctx: ExtensionContext, event: GoalLedgerEvent, immediate = false): boolean {
	try { return core.goalService.appendEvents(ctx, [event], {immediate}); }
	catch { return false; }
}

/**
 * update_goal({status: "blocked"}): a distinct agent-blocked state that stops
 * continuation. The three-consecutive-turn blocker rule is prompt policy. With
 * the opt-in Oracle (issue #26) the blocker is consulted once per fingerprint
 * before the goal is actually blocked.
 */
export async function runGoalBlockedFlow(core: GoalUpdateFlowsCore, ctx: ExtensionContext, reasonInput?: string, attemptedActions: string[] = [], consultOracle = runBlockerOracle, signal?: AbortSignal): Promise<AgentToolResult<unknown>> {
	if (!core.reconcileFocusedGoalFromDisk(ctx)) {
		return goalTextResult("Block request deferred: goal storage could not be reconciled. Retry after storage is available.", core.state.goal, false);
	}
	const gate = validateGoalBlock({ goal: core.state.goal, runningGoalId: core.runningGoalId });
	if (!gate.ok) return goalTextResult(gate.message, core.state.goal);
	if (!core.state.goal) throw new Error("Goal disappeared during blocked validation.");

	// Issue #26: the blocker reason is required for update_goal(blocked) —
	// it feeds the fingerprint, the ledger event, and the user-facing report.
	const reason = reasonInput?.trim() ?? "";
	if (!reason) {
		return goalTextResult('update_goal({ status: "blocked" }) requires a "reason" describing the concrete blocker. The goal remains active.', core.state.goal, false);
	}

	let goalAtBlock = core.state.goal;
	try { goalAtBlock = core.goalService.admitFocusedWork(ctx, goalAtBlock); }
	catch (error) { return goalTextResult(`Block request deferred: ${String(error)}`, goalAtBlock, false); }
	const focusToken = core.state.focusToken(goalAtBlock.id);
	const fingerprint = buildBlockerFingerprint(goalAtBlock, reason);
	const matchesRequest = (goal: typeof goalAtBlock) => goal.createdAt === goalAtBlock.createdAt && buildBlockerFingerprint(goal, reason) === fingerprint;
	const commitBlocked = (): AgentToolResult<unknown> => {
		const result = core.goalService.apply(ctx, {
			reconcile: false,
			refreshFromDisk: true,
			focusToken,
			validateFresh: g => !signal?.aborted && g.status === "active" && matchesRequest(g) ? undefined : "Goal changed or request cancelled.",
			rebaseUsage: true,
			mutate: (g) => ({
				...g,
				status: "blocked" as const,
				stopReason: "agent" as const,
				pauseReason: reason,
				updatedAt: nowIso(),
			}),
			ledger: (written) => [{
				type: "goal_blocked",
				goalId: written.id,
				reason: written.pauseReason ?? "blocked",
				source: "agent",
				at: written.updatedAt,
			}],
		});
		if (!result.ok) {
			return goalTextResult(`Goal blocked state update failed: ${result.message ?? "the state mutation was rejected"}. The goal was NOT marked blocked. Retry after resolving the conflict.`, core.state.goal, false);
		}
		core.clearContinuationState();
		core.clearActiveAccounting();
		if (result.goal) core.runtime.markTurnStopped(result.goal.id);
		core.updateUI(ctx);
		return goalTextResult("Goal blocked. Continuation stopped; the goal is waiting for the user to resume, revise, or clear it. Stop now; do not start another tool call.", core.state.goal, true);
	};

	// Oracle disabled: existing block transition, unchanged behavior.
	const oracleSettings = loadSettingsSnapshot(ctx.cwd).value.oracle;
	if (!oracleSettings?.enabled) return commitBlocked();

	const consult = goalOracleState(ctx, goalAtBlock.id, fingerprint, {
		createdAt: goalAtBlock.createdAt, fingerprint: buildBlockerFingerprint(goalAtBlock, reason, "legacy"),
	});

	// One actionable result already exists.
	if (consult.result?.disposition === "actionable") {
		if (consult.followupAttempted) return commitBlocked();
		// Re-arm without consulting again and refuse the block.
		const adviceText = renderOracleAdviceReminder(rearmOracleAdvice(ctx, goalAtBlock, {
			fingerprint,
			adviceId: consult.result.adviceId,
			text: consult.result.summary,
		}));
		return goalTextResult(`${adviceText}\n\nThe goal was NOT marked blocked.`, goalAtBlock, false);
	}
	if (consult.result?.disposition === "needs_human" || consult.result?.disposition === "insufficient_context") {
		return commitBlocked();
	}
	if (consult.failedAttempts >= oracleSettings.maxFailedAttemptsPerBlocker) {
		appendBestEffort(core, ctx, {
			type: "oracle_failed",
			goalId: goalAtBlock.id,
			fingerprint,
			attempt: consult.failedAttempts,
			errorCode: consult.lastFailure?.errorCode ?? "provider",
			message: "failure limit reached; blocking with durable Oracle failure annotation",
			at: nowIso(),
		});
		return commitBlocked();
	}

	// Reload retires this session without aborting the parent tool.
	const lifetime = core.sessionOwner?.lifetime.signal;
	if (!lifetime || lifetime.aborted || signal?.aborted) return goalTextResult("Oracle consultation cancelled.", goalAtBlock, false);
	signal = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
	// Consult once.
	appendBestEffort(core, ctx, {
		type: "oracle_started",
		goalId: goalAtBlock.id,
		fingerprint,
		provider: oracleSettings.provider ?? "(unresolved)",
		model: oracleSettings.model ?? "(unresolved)",
		thinkingLevel: oracleSettings.thinkingLevel,
		reason: reason.slice(0, 1000),
		at: nowIso(),
	});

	// Register before yielding: clean teardown must join the child even when focus moves.
	const storage = goalStorageContext(ctx);
	const finishDebit = core.goalService.beginAuditDebit(storage, goalAtBlock);
	let run: Awaited<ReturnType<typeof runBlockerOracle>>;
	try {
		run = await consultOracle({
			ctx,
			goal: goalAtBlock,
			reason,
			attemptedActions: attemptedActions.slice(0, 8),
			settings: oracleSettings as ResolvedGoalOracleSettings,
			recentEvidence: "",
			signal,
		});
	} catch (error) { finishDebit(); throw error; }
	// Queue usage for the captured incarnation, never the goal now in focus.
	finishDebit(run.tokens);
	const ownsResult = () => core.state.isTokenCurrent(focusToken) && core.state.goal?.createdAt === goalAtBlock.createdAt;
	if (!ownsResult()) return core.state.cancelledResult("Blocker Oracle", focusToken);
	const fields = {goalId: goalAtBlock.id, fingerprint, at: nowIso()};
	const outcome: GoalLedgerEvent = run.ok ? {
		...fields, type: "oracle_result", adviceId: oracleAdviceId(fingerprint, run.advice),
		disposition: run.advice.disposition, summary: run.advice.disposition === "actionable"
			? run.advice.alternatives[run.advice.recommendedIndex]!.steps.join("\n").slice(0, 500)
			: run.advice.diagnosis.slice(0, 500),
		recommendedTitle: run.advice.alternatives[run.advice.recommendedIndex]?.title?.slice(0, 200),
	} : {
		...fields, type: "oracle_failed", attempt: consult.failedAttempts + 1,
		errorCode: run.errorCode, message: run.message.slice(0, 300),
	};
	const reconciled = core.reconcileFocusedGoalFromDisk(ctx);
	if (!ownsResult()) return core.state.cancelledResult("Blocker Oracle", focusToken);
	if (!reconciled) {
		// Recovery verifies the active incarnation under its lock before recording the outcome.
		core.goalService.deferOutcomeWithUsage(storage, goalAtBlock, outcome);
		return goalTextResult("Oracle result not applied: original goal changed or its usage could not be persisted.", core.state.goal, false);
	}
	if (!core.state.goal || !matchesRequest(core.state.goal)) return goalTextResult("Oracle result not applied: goal requirements changed.", core.state.goal, false);
	const budgetLimited = core.state.goal.status === "budget_limited";
	if (!budgetLimited && core.state.goal?.status !== "active") return goalTextResult("Oracle result not applied: original goal is no longer active.", core.state.goal, false);
	if (!appendBestEffort(core, ctx, outcome, true)) {
		core.goalService.deferOutcomeWithUsage(storage, goalAtBlock, outcome);
		return goalTextResult("Oracle outcome pending ledger recovery; no further consultation until recorded.", core.state.goal, false);
	}
	const stoppedAtBudget = () => goalTextResult("Oracle consultation recorded; goal is budget limited.", core.state.goal, false);

	if (!run.ok) {
		if (budgetLimited) return stoppedAtBudget();
		if (run.errorCode === "aborted") {
			return goalTextResult("Oracle consultation was aborted; the goal remains active.", goalAtBlock, false);
		}
		const retryable = consult.failedAttempts + 1 < oracleSettings.maxFailedAttemptsPerBlocker;
		return goalTextResult(`Oracle consultation failed (${run.errorCode}): ${run.message.slice(0, 200)}${retryable ? " The goal remains active; try again or continue working." : ""}`, goalAtBlock, false);
	}

	if (budgetLimited) return stoppedAtBudget();
	const advice = run.advice;
	if (signal?.aborted || !ownsResult() || !core.state.goal || !matchesRequest(core.state.goal))
		return goalTextResult("Oracle advice not applied: request cancelled or goal changed.", core.state.goal, false);

	if (advice.disposition === "needs_human" || advice.disposition === "insufficient_context") {
		return commitBlocked();
	}

	const text = renderActionableOracleAdvice(advice);
	rearmOracleAdvice(storage, goalAtBlock, {fingerprint, adviceId: oracleAdviceId(fingerprint, advice), text});
	return goalTextResult(text, goalAtBlock, false);
}

/**
 * Agent-initiated immediate pause: update_goal({status: "paused"}) with a
 * required reason pauses an active goal right away and records goal_paused
 * with source "agent". It is distinct from blocked (three-consecutive-turn
 * gate) and from the user-owned pause/resume commands.
 */
export async function runGoalAgentPauseFlow(core: GoalUpdateFlowsCore, ctx: ExtensionContext, reason: string | undefined, suggestedAction: string | undefined): Promise<AgentToolResult<unknown>> {
	core.reconcileFocusedGoalFromDisk(ctx);
	const gate = validateGoalAgentPause({ goal: core.state.goal, runningGoalId: core.runningGoalId });
	if (!gate.ok) return goalTextResult(gate.message, core.state.goal);
	const trimmedReason = reason?.trim() ?? "";
	if (!trimmedReason) {
		return goalTextResult('update_goal({ status: "paused" }) requires a "reason" describing why the work is pausing.', core.state.goal);
	}
	if (!core.state.goal) throw new Error("Goal disappeared during pause validation.");
	core.progress.charge(ctx);
	const trimmedAction = suggestedAction?.trim();
	const result = core.goalService.apply(ctx, {
		reconcile: false,
		refreshFromDisk: true,
		mutate: (g) => ({
			...g,
			status: "paused" as const,
			autoContinue: false,
			stopReason: "agent" as const,
			pauseReason: trimmedReason,
			pauseSuggestedAction: trimmedAction || undefined,
			updatedAt: nowIso(),
		}),
		ledger: (written) => [{
			type: "goal_paused" as const,
			goalId: written.id,
			reason: written.pauseReason ?? trimmedReason,
			suggestedAction: written.pauseSuggestedAction,
			source: "agent",
			at: written.updatedAt,
		}],
	});
	if (!result.ok) {
		// Surface the conflict instead of claiming the goal is paused, and keep
		// the turn alive so the agent can retry.
		return goalTextResult(`Goal pause update failed: ${result.message ?? "the state mutation was rejected"}. The goal was NOT paused. Retry after resolving the conflict.`, core.state.goal, false);
	}
	core.clearContinuationState();
	core.clearActiveAccounting();
	if (result.goal) core.runtime.markTurnStopped(result.goal.id);
	core.updateUI(ctx);
	const suggestion = trimmedAction ? ` Suggested next step: ${trimmedAction}` : "";
	return {
		content: [{ type: "text", text: `Goal paused by the agent: ${trimmedReason}.${suggestion} Stop now; the user can resume with ${commandHint("goal-resume", core.loadedCommands)} or revise with ${commandHint("goal-tweak", core.loadedCommands)}.` }],
		details: goalDetails(core.state.goal, `Pause reason: ${trimmedReason}${trimmedAction ? `\nSuggested action: ${trimmedAction}` : ""}`), // E7
		terminate: true,
	};
}
