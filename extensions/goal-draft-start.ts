import { commandInstructions } from "./goal-controls.ts";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { canContinueAfterTurn } from "./goal-format.ts";
import { goalDraftingPrompt } from "./prompts/goal-draft-prompts.ts";
import { formatGoalBudget } from "./goal-policy.ts";
import { loadGoalSettings } from "./settings/resolve.ts";
import { nowIso, type GoalRecord } from "./goal-record.ts";
import { activeDraft, clearGoalDrafting, setActiveDraft, type DraftRecorder, type GoalDraftMode } from "./goal-drafting.ts";
import type { GoalClockReset, GoalDiskSync, GoalFocusedGoalAccess, GoalLoadedCommands, GoalModalAccess, GoalToolLoader, HostSlice } from "./goal-core-types.ts";
import { t } from "./i18n/index.ts";

/** What starting a draft needs: the recorder plus asking the user, and stopping the goal clocks. */
export type GoalDraftingCore = DraftRecorder &
	HostSlice<"sendUserMessage"> &
	GoalFocusedGoalAccess &
	GoalModalAccess &
	GoalLoadedCommands &
	GoalDiskSync &
	GoalToolLoader &
	GoalClockReset;

async function awaitDraftChoice(core: GoalModalAccess, ctx: ExtensionContext, label: string): Promise<"resume" | "replace" | "cancel"> {
	const choices = [t("Resume the existing draft"), t("Replace it with a new draft"), t("Cancel")];
	core.state.enterModal();
	try {
		const selected = await ctx.ui.select(t("A {label} is already active", { label: label.toLowerCase() }), choices);
		if (!selected || selected === choices[0]!) return "resume";
		if (selected === choices[2]) return "cancel";
		return "replace";
	} finally {
		core.state.exitModal();
	}
}

function tweakDraftPrompt(topic: string, targetGoal: GoalRecord | undefined): string {
	return [
		"[GOAL TWEAK DRAFT]",
		"The user wants to revise the focused persistent goal. Discuss requirements as needed; do not edit files or start substantive work.",
		"Propose the complete revised objective with propose_goal_draft. Preserve the current goal mode. Include a complete flat task list when the revision changes a decomposable plan; omit tasks to retain the current list.",
		"For budget-only changes preserve the objective, tasks, mode and auditor. token_budget: positive integer sets the total lifetime limit; null removes it; omit to retain it. Change budgets only when requested. Do not add clarification steps when the request is clear.",
		formatGoalBudget(targetGoal?.tokenBudget),
		"Current objective:", targetGoal?.objective ?? "(goal no longer available)",
		"User request:", topic || "(ask what they want to change)",
	].join("\n");
}

/**
 * `pi -p` exits as soon as the command returns, which would cut the draft turn off and leave the
 * extension holding a stale context. A one-shot run waits here until the draft turn has finished.
 * The message is sent without waiting, so first give the turn a moment to begin.
 */
async function waitForDraftTurn(ctx: ExtensionContext): Promise<void> {
	if (!("waitForIdle" in ctx)) return;
	for (let tick = 0; tick < 100 && ctx.isIdle(); tick++) await new Promise(resolve => setTimeout(resolve, 5));
	await (ctx as ExtensionCommandContext).waitForIdle();
}

/**
 * pi-smart-router's level tag for a new goal's drafting prompt: drafting a goal contract is the
 * session's planning work, so /goal and /sisyphus ask the router for its SUPER level (John,
 * 2026-11-23). The router reads a tag only as the last token of an idle input, removes it before
 * the model sees the message, and remembers the level for the runs that follow. The tag is added
 * only where that router will remove it: smart-router/auto selected and Pi idle. On any other
 * model it would reach the model as text, on smart-router/local a level without local models is
 * refused, and a steer's tag is dropped with a warning. A tweak of an existing goal is not tagged.
 */
const ROUTER_SUPER_TAG = "#super";

function routerLevelTag(ctx: ExtensionContext, mode: GoalDraftMode): string {
	if (mode === "tweak" || !ctx.isIdle()) return "";
	const model = ctx.model as { provider?: unknown; id?: unknown } | undefined;
	return model?.provider === "smart-router" && model.id === "auto" ? "\n" + ROUTER_SUPER_TAG : "";
}

export async function startGoalDrafting(core: GoalDraftingCore, ctx: ExtensionContext, mode: GoalDraftMode, topic: string, targetGoal?: GoalRecord): Promise<void> {
	const trimmed = topic.trim();
	const label = mode === "sisyphus" ? t("Sisyphus draft") : mode === "tweak" ? t("Goal tweak draft") : t("Goal draft");
	// A second draft must never silently discard the first.
	if (activeDraft(core)) {
		const choice = ctx.hasUI
			? await awaitDraftChoice(core, ctx, label)
			: "replace"; // headless: explicit new intent wins, but not silently (notified)
		if (choice === "resume") {
			ctx.ui.notify(commandInstructions(t("A draft is already active; resuming it. Use /goal-cancel to discard it."), core.loadedCommands), "info");
			return;
		}
		if (choice === "cancel") {
			ctx.ui.notify(t("Draft start cancelled; the existing draft stays active."), "info");
			return;
		}
		ctx.ui.notify(t("Replacing the active draft with a new {label}.", { label: label.toLowerCase() }), "warning");
		clearGoalDrafting(core, ctx);
	}
	// A tweak confirmation defaults to the target goal's persisted per-goal
	// auditor setting (skipAuditor); the global `auditor disabled` setting is
	// only the fallback when the goal has no per-goal value. Confirming a
	// tweak must never silently re-enable or disable the auditor the user
	// chose when the goal was created.
	const auditorEnabled = mode === "tweak"
		? !(targetGoal?.skipAuditor ?? loadGoalSettings(ctx.cwd).disabled)
		: !loadGoalSettings(ctx.cwd).disabled;
	setActiveDraft(core, { mode, originalTopic: trimmed, targetGoalId: targetGoal?.id, startedAt: nowIso(), auditorEnabled });
	core.clearContinuationState();
	core.clearActiveAccounting();
	ctx.ui.notify(trimmed
		? t("{label} started: {topic}. The agent will clarify, propose a goal and tasks where useful, then ask you to confirm.", { label, topic: trimmed.slice(0, 60) })
		: t("{label} started. The agent will clarify, propose a goal and tasks where useful, then ask you to confirm.", { label }), "info");
	const draftSettings = loadGoalSettings(ctx.cwd);
	const basePrompt = mode === "tweak" ? tweakDraftPrompt(trimmed, targetGoal) :  goalDraftingPrompt(trimmed, mode, core.loadedCommands, draftSettings.draftStyle) + routerLevelTag(ctx, mode);
	const prompt = draftSettings.instructions?.draft ? `${basePrompt}\n\nAdditional instructions from the user:\n${draftSettings.instructions.draft}` : basePrompt;
	try {
		await core.loadTools?.();
		core.pi.sendUserMessage(prompt, { deliverAs: ctx.isIdle() ? "followUp" : "steer" });
		if (!canContinueAfterTurn(ctx)) await waitForDraftTurn(ctx);
	} catch (err) {
		clearGoalDrafting(core, ctx);
		ctx.ui.notify(t("Could not start {label}: {error}", { label: label.toLowerCase(), error: err instanceof Error ? err.message : String(err) }), "error");
	}
}
