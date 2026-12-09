import {randomUUID} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
import {type AgentToolResult, type ExtensionContext} from "@earendil-works/pi-coding-agent";
import {GOAL_AUDIT_ENTRY, goalDetails} from "./goal-format.ts";
import {detailedSummary} from "./goal-detail.ts";
import {auditorReportText, buildCompletionReport, buildTaskSummary, taskCompletionBlockWarning, validateGoalCompletion} from "./goal-policy.ts";
import { loadGoalSettings } from "./settings/resolve.ts";
import {resolveAuditorModel, runGoalCompletionAuditor, type GoalAuditorResult} from "./goal-auditor.ts";
import {nowIso, type GoalRecord} from "./goal-record.ts";
import {latestEventsForGoal, latestSettledAuditorResultForGoal, goalRuntimeEvents, MAX_LEDGER_LINE_BYTES, type GoalLedgerEvent} from "./goal-ledger-core.ts";
import {mergeGoalPromptFromDisk} from "./storage/goal-files.ts";
import {extractVerifyCommand, isVerifyCommandTrusted} from "./goal-verify-command.ts";
import {runVerifyCommand} from "./goal-verify-runner.ts";
import {isStaleExtensionContextError} from "./goal-session-safety.ts";
import {goalStorageContext} from "./storage/goal-root.ts";
import type { ActiveGoalAudit } from "./goal-session-state.ts";
import type {
	GoalAuditQueue,
	GoalAuditStateAccess,
	GoalClockReset,
	GoalDependencies,
	GoalDiskSync,
	GoalFocusedGoalAccess,
	GoalModalAccess,
	GoalOperationGuard,
	GoalProgressCharge,
	GoalRecordWriter,
	GoalRunningGoal,
	GoalSessionHandles,
	GoalTurnStopMarker,
	GoalUiRefresh,
	ServiceSlice,
} from "./goal-core-types.ts";

/** What the completion flow and its audit read and change. */
export type GoalCompletionCore = GoalFocusedGoalAccess & Pick<GoalSessionHandles, "sessionOwner"> &
	GoalOperationGuard &
	GoalModalAccess &
	GoalAuditStateAccess &
	GoalAuditQueue &
	GoalDependencies &
	GoalUiRefresh &
	GoalDiskSync &
	GoalRunningGoal & Pick<GoalClockReset, "clearActiveAccounting"> &
	GoalTurnStopMarker &
	GoalRecordWriter &
	GoalProgressCharge &
	ServiceSlice<"admitFocusedWork" | "beginAuditDebit" | "deferOutcomeWithUsage" | "flushForAudit" | "hasPendingExternalUsage">;

function completionModel(ctx: ExtensionContext, settings: ReturnType<typeof loadGoalSettings>, goal: GoalRecord) {
	return settings.disabled || goal.skipAuditor ? undefined : resolveAuditorModel(ctx, settings);
}

function completionControls(settings: ReturnType<typeof loadGoalSettings>, goal: GoalRecord, cwd: string, selection: ReturnType<typeof completionModel>) {
	const {disableTasks, disableContracts, disabled, provider, model, thinkingLevel} = settings;
	const command = disableContracts ? undefined : extractVerifyCommand(goal.verificationContract);
	return {
		disableTasks, disableContracts, disabled, provider, model, thinkingLevel,
		effectiveModel: selection?.model ? structuredClone(selection.model) : selection?.error,
		verification: command ? {command, cwd, trusted: isVerifyCommandTrusted(cwd, command)} : undefined,
		auditorProjectResources: settings.auditorProjectResources === true,
		auditorTimeoutMinutes: settings.auditorTimeoutMinutes ?? 0,
		auditorMaxToolCalls: settings.auditorMaxToolCalls ?? 0,
	};
}

type CompletionOptions = {
	controls: ReturnType<typeof completionControls>;
	goal: GoalRecord;
	focus: {goalId: string; revision: number};
	auditorReport?: string;
	skipped?: string;
	userBypass?: boolean;
	budgetTransition?: boolean;
};

function auditedState(goal: GoalRecord, audited: GoalRecord, budgetTransition = false): object {
	const {usage, updatedAt, revision, ...state} = goal;
	void updatedAt; void revision;
	// Accounting may itself move an active goal to budget_limited.
	if (budgetTransition && audited.status === "active" && state.status === "budget_limited" &&
		typeof state.tokenBudget === "number" && usage.tokensUsed >= state.tokenBudget) state.status = "active";
	return JSON.parse(JSON.stringify(state));
}

/** One completion transaction, using current usage and the audited goal state. */
function commitCompletion(core: GoalCompletionCore, ctx: ExtensionContext, opts: CompletionOptions): AgentToolResult<unknown> {
	if (!core.state.isTokenCurrent(opts.focus)) return core.state.cancelledResult("Goal completion", opts.focus);
	core.reconcileFocusedGoalFromDisk(ctx);
	if (!core.state.goal || !isDeepStrictEqual(auditedState(core.state.goal, opts.goal, opts.budgetTransition), auditedState(opts.goal, opts.goal))) return {
		content: [{type: "text", text: "Goal completion failed: the goal changed during the audit. Recheck the current requirements and retry."}],
		details: goalDetails(core.state.goal), terminate: false,
		};
	const finalBudgetTransition = core.progress.charge(ctx);
	if (core.goalService.hasPendingExternalUsage(ctx, opts.goal.id)) return {
		isError: true, content: [{type: "text", text: "Goal usage could not be persisted. The goal remains open; retry persistence."}],
		details: goalDetails(core.state.goal), terminate: false,
	};
	let result;
	try {
		result = core.goalService.apply(ctx, {
			reconcile: false, focusToken: opts.focus,
			validateFresh: fresh => {
				const settings = loadGoalSettings(ctx.cwd);
				if (!isDeepStrictEqual(completionControls(settings, fresh, ctx.cwd, completionModel(ctx, settings, fresh)), opts.controls)) return "completion settings changed during the audit. Recheck the current requirements and retry";
				return isDeepStrictEqual(auditedState(fresh, opts.goal, opts.budgetTransition || finalBudgetTransition), auditedState(opts.goal, opts.goal))
					? undefined : "the goal changed during the audit. Recheck the current requirements and retry";
			},
			rebaseUsage: true,
			mutate: current => ({...current, status: "complete", stopReason: "agent", updatedAt: nowIso()}),
			});
	} catch (error) {result = {ok: false as const, message: error instanceof Error ? error.message : String(error)};}
	if (!result.ok) return {
		content: [{type: "text", text: `Goal completion failed: ${result.message}. The goal was not completed.`}],
		details: goalDetails(core.state.goal), terminate: false,
		};
	// Stop timing only after completion commits; the final assistant usage arrives at turn_end.
	core.clearActiveAccounting();
	core.runtime.markTurnStopped(result.goal.id);
	core.updateUI(ctx);
	const report = buildCompletionReport({detailedSummary: detailedSummary(core.state.goal), auditorReport: opts.auditorReport, auditSkippedReason: opts.skipped, taskSummary: core.state.goal?.taskList ? buildTaskSummary(core.state.goal.taskList) : null});
	return {content: [{type: "text", text: report + (opts.userBypass ? "\n\nThe goal is complete. Provide a final summary of what was accomplished." : "")}], details: goalDetails(core.state.goal), ...(opts.userBypass ? {} : {terminate: true})};
}

/**
 * Bills the audit's tokens to the goal, whatever the verdict. Charging saves the goal and so bumps its
 * revision; the completion check validates audited state under the goal lock.
 */
function chargeAuditTokens(core: GoalCompletionCore, ctx: ExtensionContext, target: GoalRecord, tokens: number, onAccepted: () => void): {budgetTransition: boolean; persisted: boolean} {
	const reconciled = core.reconcileFocusedGoalFromDisk(ctx);
	if (!reconciled || core.state.goal?.id !== target.id || core.state.goal.createdAt !== target.createdAt) {
		return {budgetTransition: false, persisted: false};
	}
	return core.progress.chargeTokens(ctx, tokens, onAccepted);
}

/** Capture one audit owner; every outcome and callback belongs to that owner. */
export async function runGoalCompletionFlow(core: GoalCompletionCore, ctx: ExtensionContext, completionSummary?: string, requested: Pick<GoalRecord, "id" | "createdAt"> | null = core.state.goal, signal?: AbortSignal): Promise<AgentToolResult<unknown>> {
	const isRequestedGoal = () => core.state.goal?.id === requested?.id && core.state.goal?.createdAt === requested?.createdAt;
	const replaced = () => ({isError: true, content: [{type: "text" as const, text: "Requested goal was replaced before completion; no audit was started."}], details: goalDetails(core.state.goal), terminate: false});
	if (signal?.aborted) return core.state.cancelledResult("Goal completion", core.state.focusToken(requested?.id ?? ""));
	if (!isRequestedGoal()) return replaced();
	const flushError = core.goalService.flushForAudit(ctx);
	if (flushError) return {content: [{type: "text", text: flushError}], details: goalDetails(core.state.goal)};
	if (!core.reconcileFocusedGoalFromDisk(ctx)) return {isError: true, content: [{type: "text", text: "Goal could not be reconciled; pending usage may still require persistence. Retry before completion."}], details: goalDetails(core.state.goal), terminate: false};
	if (!isRequestedGoal()) return replaced();
	const gate = validateGoalCompletion({goal: core.state.goal, runningGoalId: core.runningGoalId});
	if (!gate.ok) return {content: [{type: "text", text: gate.message}], details: goalDetails(core.state.goal)};
	if (!core.state.goal) throw new Error("Goal disappeared during completion validation.");
	const settings = loadGoalSettings(ctx.cwd);
	const warning = !settings.disableTasks && core.state.goal.taskList ? taskCompletionBlockWarning(core.state.goal.taskList) : null;
	if (warning) return {content: [{type: "text", text: warning}], details: goalDetails(core.state.goal)};

	let target = core.state.goal;
	try { target = core.goalService.admitFocusedWork(ctx, target); }
	catch (error) { return {isError: true, content: [{type: "text", text: `Completion deferred: ${String(error)}`}], details: goalDetails(target), terminate: false}; }
	target = mergeGoalPromptFromDisk(ctx, target);
	const focus = core.state.focusToken(target.id);
	const storage = goalStorageContext(ctx);
	// Effective settings (global, project and environment), the same ones the auditor itself runs with.
	const config = settings;
	const label = config.provider || config.model || config.thinkingLevel
		? `${config.provider ?? "default"}/${config.model ?? "default"}${config.thinkingLevel ? `:${config.thinkingLevel}` : ""}` : "default";
	const auditId = randomUUID();
	const append = (event: GoalLedgerEvent) => core.goalService.appendEvents(storage, [event], {immediate: true});
	const message = (phase: string, text: string, auditor = label) => core.auditMessages.enqueue(ctx, {customType: GOAL_AUDIT_ENTRY, content: text, display: true, details: {phase, goalId: target.id, auditor}});
	const cancelled = () => core.state.cancelledResult("Goal completion", focus);
	const persistenceError = (): AgentToolResult<unknown> => ({isError: true, content: [{type: "text", text: "The audit outcome could not be persisted. The goal remains open; inspect the storage diagnostic and retry."}], details: goalDetails(core.state.goal), terminate: false});
	append({type: "completion_requested", goalId: target.id, at: nowIso()});
	core.state.activeAudit?.cancel("A newer completion attempt replaced this audit.");

	// A confirmed verify command runs first. A failure rejects the completion without spending an audit.
	let verifyNote: string | undefined;
	const selection = completionModel(ctx, settings, target);
	if (selection?.error) return {isError: true, content: [{type: "text", text: selection.error}], details: goalDetails(core.state.goal), terminate: false};
	const controls = completionControls(settings, target, ctx.cwd, selection);
	const verifyCommand = controls.verification?.command;
	if (verifyCommand) {
		if (!controls.verification?.trusted) {
			ctx.ui.notify(`The verify command in this goal was not confirmed on this machine, so it was not run: ${verifyCommand}`, "warning");
		} else {
			ctx.ui.notify(`Running verify command: ${verifyCommand}`, "info");
			const owner = core.sessionOwner;
			if (!owner || owner.lifetime.signal.aborted) return cancelled();
			const lifetime = owner.lifetime.signal;
			const verifySignal = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
			let finish!: () => void;
			const settled = new Promise<void>(resolve => { finish = resolve; });
			owner.verifiers.add(settled);
			let result;
			try { result = await runVerifyCommand(ctx.cwd, verifyCommand, undefined, verifySignal); }
			finally { owner.verifiers.delete(settled); finish(); }
			// Verification yields to the host. Never reconcile through a retired context.
			if (verifySignal.aborted || owner !== core.sessionOwner || !core.state.isTokenCurrent(focus) || !isRequestedGoal()) return cancelled();
			if (!core.reconcileFocusedGoalFromDisk(ctx) || !isRequestedGoal()) return cancelled();
			if (!core.state.goal || !isDeepStrictEqual(auditedState(core.state.goal, target), auditedState(target, target))) {
				return {content: [{type: "text", text: "Goal requirements changed during verification; retry completion."}], details: goalDetails(core.state.goal), terminate: false};
			}
			if (!result.ok) {
				const how = result.timedOut ? "timed out" : `exited with code ${result.exitCode}`;
				return {content: [{type: "text", text: `Goal completion rejected: the verify command \`${verifyCommand}\` ${how}. Fix the problem and request completion again.\n\n${result.output || "(no output)"}`}], details: goalDetails(core.state.goal)};
			}
			verifyNote = `The verify command \`${verifyCommand}\` passed (exit 0). Output tail:\n${result.output || "(no output)"}`;
		}
	}

	if (signal?.aborted) return cancelled();
	const skipReason = target.skipAuditor ? "per-goal auditor disabled" : config.disabled ? "auditor disabled in settings" : undefined;
	if (skipReason) {
		if (!append({type: "audit_skipped", auditId, goalId: target.id, reason: "disabled", provider: config.provider, model: config.model, thinkingLevel: config.thinkingLevel, at: nowIso()})) return persistenceError();
		message("skipped", `Audit skipped — ${skipReason}.`);
		return commitCompletion(core, ctx, {goal: target, focus, controls, skipped: skipReason});
	}

	// Escape stops the auditor, but its follow-up choice lives until the audit is retired.
	const choiceLifetime = new AbortController();
	let ownsModal = false;
	function releaseModal(): void {
		if (!ownsModal) return;
		ownsModal = false;
		core.state.exitModal();
	}
	const run: ActiveGoalAudit = {
		controller: new AbortController(), phase: "running",
		cancel: reason => {
			if (run.phase === "settling" || run.phase === "settled") return;
			releaseModal();
			run.controller.abort();
			choiceLifetime.abort();
			settle({type: "audit_result", auditId, goalId: target.id, verdict: "error", report: reason, at: nowIso()});
		},
		};
	const current = () => core.state.activeAudit === run && core.state.isTokenCurrent(focus) && run.phase !== "settled";
	function settle(event: GoalLedgerEvent): boolean {
		if (run.phase === "settling" || run.phase === "settled") return false;
		// Persist the same bounded event on first append and on any storage retry.
		if (event.type === "audit_result" && (event.report.length > MAX_LEDGER_LINE_BYTES ||
			Buffer.byteLength(JSON.stringify(event), "utf8") > MAX_LEDGER_LINE_BYTES)) {
			event = {...event, report: event.report.slice(0, 4096) + "\n[Report truncated for goal ledger.]"};
		}
		run.phase = "settling";
		let accepted = false;
		try { return accepted = append(event); }
		finally {
			if (!accepted) core.goalService.deferOutcomeWithUsage(storage, target, event);
			run.phase = "settled";
			if (core.state.activeAudit === run) {
				core.state.activeAudit = null;
				core.view.stopAuditAnimation();
				core.view.auditProgress = null;
				core.view.widgetRef.current?.invalidate();
			}
		}
	}
	const parentAborted = () => run.cancel("Parent tool cancelled completion.");
	core.state.activeAudit = run;
	signal?.addEventListener("abort", parentAborted, {once: true});
	try {
		if (!append({type: "audit_started", auditId, goalId: target.id, provider: config.provider, model: config.model, thinkingLevel: config.thinkingLevel, at: nowIso()})) {
			run.cancel("Audit could not start because its ledger entry failed.");
			return persistenceError();
		}
		message("started", `Auditor: I am starting the independent completion audit.\nGoal id: ${target.id}\nAuditor model: ${label}`);
		const startedAt = Date.now();
		core.view.clearAuditResult();
		core.view.auditProgress = {recentOutput: [], phase: "running", elapsedMs: 0, auditorLabel: label};
		core.view.stopAuditAnimation();
		core.view.auditAnimationTimer = setInterval(() => {
			if (!current() || !core.view.auditProgress) return;
			core.view.auditProgress.elapsedMs = Date.now() - startedAt;
			core.view.widgetRef.current?.invalidate();
		}, 80);
		core.view.auditAnimationTimer.unref?.();
		const ledger = goalRuntimeEvents(storage, target.id);
		const tail = latestEventsForGoal(ledger, target.id, 8);
		const previous = latestSettledAuditorResultForGoal(ledger, target.id);
		let warmContext = tail.length ? `Recent goal events (from the shared ledger):\n${tail.map(e => `- ${e.at} ${e.type}${"taskId" in e ? ` (task ${e.taskId})` : ""}${"evidence" in e && e.evidence ? ` evidence: ${e.evidence}` : ""}`).join("\n")}` : null;
		if (verifyNote) warmContext = `${warmContext ?? ""}\n${verifyNote}`;
		if (previous?.verdict === "disapproved") warmContext = `${warmContext ?? ""}\nPrevious rejection (verify whether resolved): ${previous.report.slice(0, 600)}`;
		const finishDebit = core.goalService.beginAuditDebit(storage, target);
		let auditor: GoalAuditorResult;
		try {
			auditor = await (core.dependencies.runCompletionAuditor ?? runGoalCompletionAuditor)({ctx, goal: target, detailedSummary: detailedSummary(target), completionSummary: completionSummary?.trim() || undefined, settings, selection, warmContext, signal: run.controller.signal, onProgress: progress => {
				if (!current() || run.phase !== "running") return;
				core.view.auditProgress = {...progress, elapsedMs: Date.now() - startedAt};
				core.view.widgetRef.current?.invalidate();
			}});
		} catch (error) {auditor = {approved: false, disapproved: false, output: "", error: error instanceof Error ? error.message : String(error)};}
		let charge: ReturnType<typeof chargeAuditTokens>;
		try {
			if (!current()) return cancelled();
			charge = chargeAuditTokens(core, ctx, target, auditor.tokens ?? 0, () => finishDebit());
		} finally {
			// If reconciliation lost the owner, bill the ticket captured before dispatch.
			// If focused storage already accepted the debit, finishing again is a no-op.
			finishDebit(auditor.tokens);
		}
		const {budgetTransition, persisted} = charge;
		if (!current()) return cancelled();
		if (!persisted) {
			settle({type: "audit_result", auditId, goalId: target.id, verdict: "error", report: "Audit token charge could not be persisted.", at: nowIso()});
			return {isError: true, content: [{type: "text", text: "Audit token charge could not be persisted. The goal remains open; retry persistence."}], details: goalDetails(core.state.goal), terminate: false};
		}
		core.view.stopAuditAnimation();
		core.view.auditProgress = null;

		if (run.phase === "awaiting-choice") {
			core.updateUI(ctx);
			if (!current()) return cancelled();
			core.state.enterModal();
			ownsModal = true;
			let choice;
			try {choice = await (await import("./widgets/goal-escape-dialog.ts")).showEscapeDialog(ctx, target.objective, choiceLifetime.signal);}
			finally {releaseModal();}
			if (!current()) return cancelled();
			if (choice === "complete_without_audit") {
				if (!settle({type: "audit_skipped", auditId, goalId: target.id, reason: "user_aborted", provider: config.provider, model: config.model, thinkingLevel: config.thinkingLevel, at: nowIso()})) return persistenceError();
				message("skipped", "Audit skipped — user bypassed audit via Escape.");
				return commitCompletion(core, ctx, {goal: target, focus, controls, budgetTransition, skipped: "auditor bypassed (user pressed Escape during audit)", userBypass: true});
			}
			if (!settle({type: "audit_result", auditId, goalId: target.id, verdict: "error", report: "Audit aborted — the goal remains active and work continues.", at: nowIso()})) return persistenceError();
			core.updateUI(ctx);
			return {content: [{type: "text", text: "Audit aborted — the goal remains active and work continues."}], details: goalDetails(core.state.goal)};
		}
		const report = auditorReportText(auditor.output);
		const verdict = auditor.approved ? "approved" : auditor.error ? "error" : "disapproved";
		if (!settle({type: "audit_result", auditId, goalId: target.id, verdict, report: auditor.output || auditor.error || "Auditor produced no output.", at: nowIso()})) return persistenceError();
		core.view.setAuditResult(verdict, auditor.output || auditor.error || "Auditor produced no output.");
		if (!auditor.approved) {
			const text = ["Goal audit rejected.", "", "Goal completion rejected by independent auditor.", auditor.model ? `Auditor model: ${auditor.model}${auditor.thinkingLevel ? `:${auditor.thinkingLevel}` : ""}` : undefined, auditor.error ? `Auditor error: ${auditor.error}` : undefined, "", report || "Auditor produced no approval marker."].filter(line => line !== undefined).join("\n");
			message("rejected", text, auditor.model);
			return {content: [{type: "text", text}], details: goalDetails(core.state.goal)};
		}
		message("approved", ["Auditor: I approve this completion claim.", auditor.model ? `Auditor model: ${auditor.model}${auditor.thinkingLevel ? `:${auditor.thinkingLevel}` : ""}` : undefined, "", report || "Auditor approved completion."].filter(line => line !== undefined).join("\n"), auditor.model);
		return commitCompletion(core, ctx, {goal: target, focus, controls, budgetTransition, auditorReport: report});
	} catch (error) {
		if (isStaleExtensionContextError(error)) return cancelled();
		throw error;
	} finally {
		signal?.removeEventListener("abort", parentAborted);
		// Covers a dialog/host exception as well as late cancellation; settlement is claimed once.
		if (run.phase !== "settled") run.cancel("Completion audit ended without a terminal result.");
	}
}
