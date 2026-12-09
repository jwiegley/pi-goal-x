import { enterToolModal, pendingDialog } from "./goal-dialog-controls.ts";
import { trustVerifyCommand } from "./goal-verify-command.ts";
import { t } from "./i18n/index.ts";
import { uiCommandHint, type GoalCommandId } from "./goal-controls.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { extractVerificationContract, sisyphusObjectiveSufficient } from "./goal-contract.ts";
import { noGoalSummary, oneLineSummary } from "./goal-format.ts";
import {
	unfocusedOpenGoalsNotice,
	goalSelectorLabel,
	otherOpenGoalCount,
} from "./goal-pool.ts";
import { clearGoalCommandMessage } from "./goal-policy.ts";
import { goalLedgerPath, invalidateGoalLedgerCache, readGoalLedger, readGoalLedgerForGoal } from "./goal-ledger-core.ts";
import { invalidateGoalSettingsCache } from "./settings/files.ts";
import { loadGoalSettings } from "./settings/resolve.ts";
import { invalidateGoalPoolCache, readActiveGoalPool, refreshActiveGoalPool } from "./storage/goal-files.ts";
import { cloneGoal, nowIso, type GoalMode, type GoalRecord } from "./goal-record.ts";
import { activeDraft, clearGoalDrafting, hasActiveDraft } from "./goal-drafting.ts";
import { startGoalDrafting } from "./goal-draft-start.ts";
import type { GoalCommandsCore } from "./goal-command-types.ts";

function poolRevisions(pool: ReadonlyMap<string, GoalRecord>): Map<string, number> {
	return new Map([...pool].map(([id, goal]) => [id, goal.revision ?? 0]));
}

function sessionFileOf(ctx: ExtensionContext): string | undefined {
	return (ctx.sessionManager as { getSessionFile?: () => string | undefined } | undefined)?.getSessionFile?.();
}

/** Builds the command handlers invoked by the light shell. */
export function goalCommandInvoker(core: GoalCommandsCore): NonNullable<GoalCommandsCore["invokeGoalCommand"]> {
	type Handler = (args: string, ctx: ExtensionContext) => Promise<void | boolean>;
	const actions = new Map<GoalCommandId, Handler>();
	const define = (id: GoalCommandId, handler: Handler): void => { actions.set(id, handler); };

	function setFocus(goalId: string | null, ctx: ExtensionContext, reason: Parameters<typeof core.focus.setFocus>[2], opts?: { recordLedger?: boolean }): void {
		core.focus.setFocus(goalId, ctx, reason, opts);
		const draft = activeDraft(core);
		if (goalId && draft?.mode === "tweak" && draft.targetGoalId !== goalId) clearGoalDrafting(core, ctx);
	}

	async function showGoalList(ctx: ExtensionContext): Promise<void> {
		const pool = new Map(core.state.goalsById), focused = core.state.focusedGoalId;
		const {buildGoalListText} = await import("./goal-detail.ts");
		ctx.ui.notify(buildGoalListText(pool, focused), "info");
	}
	/** Ask the user to pick one of `open`; `onPicked` runs while the modal is still open. False when they decline. */
	async function pickOpenGoal(ctx: ExtensionContext, title: string, open: GoalRecord[], onPicked?: (goalId: string) => void): Promise<GoalRecord | null> {
		const labels = open.map((item) => goalSelectorLabel(item, core.state.focusedGoalId));
		const byLabel = new Map(labels.map((label, index) => [label, open[index]]));
		const modal = enterToolModal(core);
		try {
			const selected = await pendingDialog(modal.signal, undefined, () => ctx.ui.select(title, labels, {signal: modal.signal}));
			if (modal.signal.aborted) return null;
			const picked = selected ? byLabel.get(selected) : undefined;
			if (!picked || core.state.goalsById.get(picked.id)?.createdAt !== picked.createdAt) {
				ctx.ui.notify(t("Goal focus unchanged."), "info");
				return null;
			}
			onPicked?.(picked.id);
			return picked;
		} finally {
			modal.release();
		}
	}

	async function chooseOpenGoal(ctx: ExtensionContext, title: string, select = true): Promise<GoalRecord | null> {
		core.reconcileFocusedGoalFromDisk(ctx);
		if (core.state.goal && core.state.goal.status !== "complete") return core.state.goal;
		const open = core.state.openGoals();
		if (open.length === 0) return null;
		if (open.length === 1) {
			const only = open[0];
			if (!only) return null;
			if (select) setFocus(only.id, ctx, "selected");
			return only;
		}
		if (!ctx.hasUI) {
			ctx.ui.notify(unfocusedOpenGoalsNotice(open.length), "warning");
			return null;
		}
		return pickOpenGoal(ctx, title, open, select ? goalId => setFocus(goalId, ctx, "selected") : undefined);
	}

	/**
	 * When no goal is focused but open goals exist, let the user pick one.
	 * "cancelled" means they declined; "none" means there is nothing to pick;
	 * "ready" leaves `core.state.goal` as the command should act on it.
	 */
	async function pickWhenUnfocused(ctx: ExtensionContext, title: string): Promise<"ready" | "cancelled" | "none"> {
		if (core.state.goal) return "ready";
		if (otherOpenGoalCount(core.state.goalsById, null) === 0) return "none";
		return (await chooseOpenGoal(ctx, title)) ? "ready" : "cancelled";
	}

	async function focusGoalCommand(ctx: ExtensionContext): Promise<void> {
		const open = core.state.openGoals();
		if (open.length === 0) {
			ctx.ui.notify(t("No open goals. Use {draft} to draft one, or {direct} <objective> to start immediately.", { draft: uiCommandHint("goal", core.loadedCommands), direct: uiCommandHint("goal-direct", core.loadedCommands) }), "warning");
			return;
		}
		if (open.length === 1) {
			const only = open[0];
			if (!only) return;
			setFocus(only.id, ctx, "selected");
			core.armFocusedContinuation(ctx);
			ctx.ui.notify(t("Focused goal: {summary}", { summary: oneLineSummary(only) }), "info");
			return;
		}
		if (!ctx.hasUI) {
			await showGoalList(ctx);
			return;
		}
		const picked = await pickOpenGoal(ctx, t("Focus open goal"), open, (goalId) => {
			setFocus(goalId, ctx, "selected");
			core.armFocusedContinuation(ctx);
		});
		if (picked) ctx.ui.notify(t("Focused goal: {summary}", { summary: oneLineSummary(core.state.goal) }), "info");
	}

	function unfocusGoalCommand(ctx: ExtensionContext): void {
		const runtimeGoalId = core.state.goal?.id ?? core.runningGoalId ?? core.runtime.getCheckpointGoalId();
		core.reconcileFocusedGoalFromDisk(ctx);
		const current = core.state.goal;
		const detachedGoalId = current?.id ?? runtimeGoalId;
		let wasBusy = false;
		try {
			wasBusy = !ctx.isIdle();
		} catch {}
		if (detachedGoalId && wasBusy) core.runtime.markTurnStopped(detachedGoalId);
		setFocus(null, ctx, "unfocused", { recordLedger: false });
		core.runningGoalId = null;
		core.runtime.setCheckpoint(null);
		core.runtime.clearPostCompactReminder();
		core.state.activeAudit?.cancel("Goal cleared during completion audit.");
		if (detachedGoalId && wasBusy) {
			try {
				ctx.abort?.();
			} catch {}
		}
		if (!current) {
			const openCount = otherOpenGoalCount(core.state.goalsById, null);
			ctx.ui.notify(openCount > 0 ? unfocusedOpenGoalsNotice(openCount) : noGoalSummary(core.loadedCommands), "info");
			return;
		}
		ctx.ui.notify(t("Goal unfocused for this session. It remains open in .pi/goals: {id}", { id: current.id }), "info");
	}

	function handleDirectGoalSet(rawObjective: string, ctx: ExtensionContext, mode: GoalMode): void {
		const raw = rawObjective.trim();
		if (!raw) {
			const command = `${uiCommandHint(mode === "sisyphus" ? "sisyphus-direct" : "goal-direct", core.loadedCommands)} <objective>`;
			ctx.ui.notify(t("No objective provided. Use {command}.", { command }), "warning");
			return;
		}
		if (mode === "sisyphus" && !sisyphusObjectiveSufficient(raw)) {
			ctx.ui.notify(t("A Sisyphus objective needs ordered steps with per-step done criteria. Use {command} for guided drafting, or provide numbered steps (1) ..., 2) ...) in the objective.", { command: uiCommandHint("sisyphus", core.loadedCommands) }), "warning");
			return;
		}
		const settings = loadGoalSettings(ctx.cwd);
		const { objective, verificationContract } = settings.disableContracts ? { objective: raw, verificationContract: undefined } : extractVerificationContract(raw);
		clearGoalDrafting(core, ctx);
		core.clearContinuationState();
		core.clearActiveAccounting();
		trustVerifyCommand(ctx.cwd, verificationContract);
		core.lifecycle.create({ objective, autoContinue: true, sisyphus: mode === "sisyphus" }, ctx, true, verificationContract);
	}

	async function runGoalRecovery(rawArgs: string, ctx: ExtensionContext): Promise<void> {
		const { showRecoveryReport, runRecoveryReport, confirmRecoveryRepair } = await import("./goal-recovery.ts");
		const report = runRecoveryReport(ctx);
		if (/^repair$/i.test(rawArgs)) return confirmRecoveryRepair(ctx, report);
		return showRecoveryReport(ctx, report, core.loadedCommands, sessionFileOf(ctx));
	}

	let ledgerRefreshBaseline: { path: string; validEvents: number; malformed: number } | null = null;

	async function runGoalRefresh(ctx: ExtensionContext): Promise<void> {
		// Snapshot cache-served state before invalidation; ledger reads are compared with the last refresh.
		const ledgerPath = goalLedgerPath(ctx);
		const counts = () => readGoalLedger(ctx, {maxEvents: 1});
		const snapshot = (pool: ReadonlyMap<string, GoalRecord>, ledger: {validEvents: number; malformed: number}) => ({
			poolIds: [...pool.keys()], revisions: poolRevisions(pool),
			ledgerEvents: ledger.validEvents, ledgerMalformed: ledger.malformed, settings: JSON.stringify(loadGoalSettings(ctx.cwd)),
		});
		const before = snapshot(readActiveGoalPool(ctx), ledgerRefreshBaseline?.path === ledgerPath ? ledgerRefreshBaseline : counts());

		invalidateGoalPoolCache();
		invalidateGoalLedgerCache();
		invalidateGoalSettingsCache();

		const afterPool = refreshActiveGoalPool(ctx);
		// Pick up the new revision of the focused goal now, so a buffered in-turn goal is kept.
		core.reconcileFocusedGoalFromDisk(ctx);
		const ledger = counts();
		ledgerRefreshBaseline = {path: ledgerPath, validEvents: ledger.validEvents, malformed: ledger.malformed};
		const after = snapshot(afterPool, ledger);
		const {goalRefreshText} = await import("./goal-status.ts");
		ctx.ui.notify(goalRefreshText(before, after), "info");
		core.scheduler.refreshSettings(ctx);
		core.updateUI(ctx);
	}


	async function showGoalStatus(rawArgs: string, ctx: ExtensionContext): Promise<void> {
		core.reconcileFocusedGoalFromDisk(ctx);
		if (core.state.goal) core.lifecycle.syncPromptFromDisk(ctx);
		const view = core.view.goalForDisplay() ?? core.state.goal;
		const otherCount = otherOpenGoalCount(core.state.goalsById, core.state.focusedGoalId);
		const verbose = /^\s*verbose\b/i.test(rawArgs);
		const health = /^\s*health\b/i.test(rawArgs);
		const ledger = view ? readGoalLedgerForGoal(ctx, view.id) : readGoalLedger(ctx, { maxEvents: 1 });
		const {commandStatusText} = await import("./goal-status.ts");
		const text = commandStatusText(ctx, {
			commands: core.loadedCommands, goal: view, focused: view !== null && core.state.focusedGoalId === view.id,
			otherOpenGoals: otherCount, ledgerEvents: ledger.events, ledgerMalformed: ledger.malformed, verbose, health,
		}, sessionFileOf(ctx), () => core.state.cacheStats.line());
		ctx.ui.notify(text, "info");
		core.updateUI(ctx);
	}

	async function handleGoalPause(ctx: ExtensionContext): Promise<boolean> {
		const focused = core.state.goal;
		if (!core.reconcileFocusedGoalFromDisk(ctx)) return false;
		if (!focused && !core.state.goal && !core.state.openGoals().length) {
			ctx.ui.notify(t("No goal is set."), "warning");
			return false;
		}
		const revision = core.state.focusRevision;
		const target = focused ?? await chooseOpenGoal(ctx, t("Pause which open goal?"), false);
		if (!target || core.state.focusRevision !== revision) return false;
		const current = core.state.goal;
		if (focused && (!current || current.id !== target.id || current.createdAt !== target.createdAt || current.status !== target.status)) return false;
		if (target.status === "complete") {
			ctx.ui.notify(t("Goal is complete."), "warning");
			return false;
		}
		if (!focused || target.status === "paused") {
			const saved = core.goalService.writeSelected(ctx, target);
			if (!saved) {
				ctx.ui.notify(t("Could not pause the goal; refresh and retry."), "warning");
				return false;
			}
			if (!focused) {
				core.state.goalsById.set(saved.id, saved);
				setFocus(saved.id, ctx, "selected");
			}
		} else if (!core.pauseActiveGoal(ctx)) return false;
		if (target.status === "paused") {
			ctx.ui.notify(t("Goal is already paused. Use {command} to continue.", { command: uiCommandHint("goal-resume", core.loadedCommands) }), "info");
			if (!ctx.isIdle()) ctx.abort?.();
			return true;
		}
		if (!focused) ctx.ui.notify(t("Goal paused."), "info");
		core.interruption.reset();
		ctx.ui.setStatus("goal-interrupt", undefined);
		ctx.abort?.();
		return true;
	}

	async function handleGoalResume(ctx: ExtensionContext, rawArgs = ""): Promise<void> {
		// Send any text first, so no early return below can drop it.
		const text = rawArgs.trim();
		if (text) core.pi.sendUserMessage(text, { deliverAs: ctx.isIdle() ? "followUp" : "steer" });
		const focused = core.state.goal;
		if (!core.reconcileFocusedGoalFromDisk(ctx)) return;
		const revision = core.state.focusRevision;
		const target = focused ?? await chooseOpenGoal(ctx, t("Resume or focus open goal"), false);
		if (!target) {
			if (!core.state.openGoals().length) ctx.ui.notify(t("No goal is focused."), "warning");
			return;
		}
		if (revision !== core.state.focusRevision || (focused && core.state.goal?.createdAt !== focused.createdAt)) return;
		clearGoalDrafting(core, ctx);
		if (!core.scheduler.resume(ctx, focused ? undefined : change => {
			const saved = core.goalService.writeSelected(ctx, target, change);
			if (saved) {
				core.state.goalsById.set(saved.id, saved);
				setFocus(saved.id, ctx, "selected");
			}
			return saved;
		})) return;
		ctx.ui.notify(t("Goal resumed; autonomous allowance renewed."), "info");
		// Append ledger event for resumption
		try {
			core.goalService.appendEvents(ctx, [{
				type: "goal_resumed",
				goalId: target.id,
				reason: "user",
				at: nowIso(),
			}]);
		} catch {
			// Ledger append failure should not crash resume
		}
	}

	async function handleGoalClear(ctx: ExtensionContext): Promise<void> {
		core.reconcileFocusedGoalFromDisk(ctx);
		if (await pickWhenUnfocused(ctx, t("Clear which open goal?")) === "cancelled") return;
		if (!core.state.goal) {
			ctx.ui.notify(clearGoalCommandMessage({ archived: false }), "warning");
			return;
		}
		// Snapshot the selected goal id and focus revision before asking.
		const target = cloneGoal(core.state.goal);
		const focusToken = core.state.focusToken(target.id);
		// Headless behavior is explicit: guidance without mutation. Clearing
		// requires an interactive confirmation (follow-up Stage 2).
		if (!ctx.hasUI) {
			ctx.ui.notify(t("Run {command} in an interactive session to confirm clearing: {summary}", { command: uiCommandHint("goal-clear", core.loadedCommands), summary: oneLineSummary(target) }), "warning");
			return;
		}
		const confirmed = await ctx.ui.confirm(t("Clear goal?"), oneLineSummary(target));
		if (!confirmed) {
			ctx.ui.notify(t("Goal clear cancelled."), "info");
			return;
		}
		// Reconcile and validate the same focus token after confirmation, then
		// archive. Cancellation above changes no file, focus entry, ledger
		// entry, or runtime state.
		core.reconcileFocusedGoalFromDisk(ctx);
		// The confirmation named one version of the goal; an edit in the
		// meantime (another session, a tweak) needs a fresh confirmation.
		if (
			!core.state.isTokenCurrent(focusToken)
			|| !core.state.goal
			|| core.state.goal.id !== target.id
			|| (core.state.goal.revision ?? 0) !== (target.revision ?? 0)
		) {
			ctx.ui.notify(t("Goal changed while confirming; nothing was cleared."), "warning");
			return;
		}
		if (!core.lifecycle.archive(ctx, "user", target)) {
			ctx.ui.notify("The goal could not be archived, so it stays open and focused. Refresh and try again.", "warning");
			return;
		}
		core.focus.setGoal(null, ctx, true, "cleared");
		ctx.ui.notify(clearGoalCommandMessage({ archived: true }), "info");
	}

	async function runGoalTweak(replacement: string, ctx: ExtensionContext): Promise<void> {
		core.reconcileFocusedGoalFromDisk(ctx);
		const pick = await pickWhenUnfocused(ctx, t("Tweak which open goal?"));
		if (pick === "cancelled") return;
		if (pick === "none") {
			ctx.ui.notify(t("No goal is set. Use {draft} to draft one, or {direct} <objective> to create one immediately.", { draft: uiCommandHint("goal", core.loadedCommands), direct: uiCommandHint("goal-direct", core.loadedCommands) }), "warning");
			return;
		}
		const currentGoal = core.state.goal;
		if (!currentGoal) return;
		if (currentGoal.status === "complete") {
			ctx.ui.notify(t("Goal is complete. Use {draft} to draft a new one, or {direct} <objective> to create one immediately.", { draft: uiCommandHint("goal", core.loadedCommands), direct: uiCommandHint("goal-direct", core.loadedCommands) }), "warning");
			return;
		}
		const trimmed = replacement.trim();
		if (!trimmed) {
			ctx.ui.notify(t("Describe the requested change: {command} <change>, for example remove the token budget", { command: uiCommandHint("goal-tweak", core.loadedCommands) }), "info");
			return;
		}
		const max = loadGoalSettings(ctx.cwd).objectiveMaxChars;
		if (max !== undefined && max > 0 && trimmed.length > max) {
			ctx.ui.notify(t("Requested change exceeds {max} characters ({length}).", { max, length: trimmed.length }), "warning");
			return;
		}
		await startGoalDrafting(core, ctx, "tweak", trimmed, currentGoal);
	}

	// /goal and /sisyphus are the guided default. -direct commands are the explicit bypass.
	define("goal",
		(rawArgs, ctx) => startGoalDrafting(core, ctx, "goal", rawArgs));
	define("sisyphus",
		(rawArgs, ctx) => startGoalDrafting(core, ctx, "sisyphus", rawArgs));
	define("goal-cancel",
		async (_rawArgs, ctx) => {
			if (!hasActiveDraft(core)) {
				ctx.ui.notify(t("No active draft to cancel."), "info");
				return;
			}
			clearGoalDrafting(core, ctx);
			core.clearContinuationState();
			ctx.ui.notify(t("Draft cancelled; no goal was created. The execution profile is restored."), "info");
		});
	define("goal-direct",
		async (rawArgs, ctx) => { handleDirectGoalSet(rawArgs, ctx, "goal"); });
	define("sisyphus-direct",
		async (rawArgs, ctx) => { handleDirectGoalSet(rawArgs, ctx, "sisyphus"); });
	define("goal-list",
		async (_rawArgs, ctx) => {
			core.reconcileFocusedGoalFromDisk(ctx);
			await showGoalList(ctx);
			core.updateUI(ctx);
		});
	define("goal-status",
		showGoalStatus);
	define("goal-refresh",
		(_rawArgs, ctx) => runGoalRefresh(ctx));
	define("goal-recovery",
		(rawArgs, ctx) => runGoalRecovery((rawArgs ?? "").trim(), ctx));
	define("goal-focus",
		(_rawArgs, ctx) => focusGoalCommand(ctx));
	define("goal-unfocus",
		async (_rawArgs, ctx) => {
			unfocusGoalCommand(ctx);
		});
	define("goal-settings",
		async (rawArgs, ctx) => {
			if (rawArgs.trim() === "controls") await (await import("./widgets/goal-controls-dialog.ts")).showGoalControls(core, ctx);
			else await (await import("./goal-settings-menu.ts")).handleSettingsMenu(core, ctx);
		});
	define("goal-tweak",
		runGoalTweak);
	define("goal-clear",
		(_rawArgs, ctx) => handleGoalClear(ctx));
	define("goal-pause",
		(_rawArgs, ctx) => handleGoalPause(ctx));
	define("goal-resume",
		(rawArgs, ctx) => handleGoalResume(ctx, rawArgs));
	return async (id, args, ctx) => {
		const action = actions.get(id);
		if (!action) return;
		const modal = enterToolModal(core);
		try { return await action(args, ctx); }
		finally { modal.release(); }
	};
}
