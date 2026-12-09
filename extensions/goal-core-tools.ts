import { planUpdateGoal } from "./goal-tool-inputs.ts";
import { commandHint } from "./goal-controls.ts";
import { schedulerSummary } from "./goal-scheduler-state.ts";
import { CREATE_GOAL_TOOL, GET_GOAL_TOOL, UPDATE_GOAL_TOOL } from "./goal-tool-defs.ts";
import { defineTool, type AgentToolResult, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { extractVerificationContract } from "./goal-contract.ts";
import type { GoalDetailSection } from "./goal-detail.ts";
import { statusLabel } from "./goal-display.ts";
import { canContinueAfterTurn, goalTextResult } from "./goal-format.ts";
import { otherOpenGoalCount } from "./goal-pool.ts";
import { MAX_GOAL_INDEX_EVENTS, readGoalLedgerForGoal } from "./goal-ledger-core.ts";
import { loadGoalSettings } from "./settings/resolve.ts";
import { type GoalRecord, validateTokenBudgetInput } from "./goal-record.ts";
import type { GoalCompletionCore } from "./goal-completion.ts";
import type {
	GoalDiskSync,
	GoalLoadedCommands,
	GoalPoolAccess,
	HostSlice,
	LifecycleSlice,
	SchedulerSlice,
	ServiceSlice,
	ViewSlice,
} from "./goal-core-types.ts";
import type { GoalUpdateFlowsCore } from "./goal-update-flows.ts";

/**
 * What the goal tools read and change. The completion and update flows run
 * from `update_goal`, so their needs are part of it.
 */
type CoreToolsCore = GoalCompletionCore &
	GoalUpdateFlowsCore &
	GoalPoolAccess &
	GoalDiskSync &
	GoalLoadedCommands &
	HostSlice<"registerTool"> &
	ServiceSlice<"flushTurn"> &
	LifecycleSlice<"create" | "syncPromptFromDisk"> &
	SchedulerSlice<"declare"> &
	ViewSlice<"goalForDisplay">;
import { runGoalAgentPauseFlow, runGoalBlockedFlow } from "./goal-update-flows.ts";


/** The first two lines of every get_goal state read: identity and scheduler. */
function goalHeaderLines(core: CoreToolsCore, ctx: ExtensionContext, view: GoalRecord): string[] {
	const settings = loadGoalSettings(ctx.cwd);
	return [
		`Goal ${view.id}: ${statusLabel(view)}, ${view.sisyphus ? "sisyphus" : "regular"}`,
		schedulerSummary(view.scheduler, settings.maxAutonomousRuns, settings.showAutonomousRuns, settings.idleContinuationBackoff === true, core.loadedCommands),
	];
}


export function registerCoreTools(
	core: CoreToolsCore,
	deps: {
		runGoalCompletionFlow: (core: GoalCompletionCore, ctx: ExtensionContext, completionSummary?: string, signal?: AbortSignal) => Promise<AgentToolResult<unknown>>;
	},
): void {
	const { pi } = core;

	pi.registerTool(defineTool({
		...GET_GOAL_TOOL,
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			core.reconcileFocusedGoalFromDisk(ctx);
			if (core.state.goal) core.lifecycle.syncPromptFromDisk(ctx);
			const view = core.view.goalForDisplay() ?? core.state.goal;
			const params = (_params ?? {}) as { verbose?: boolean; include_history?: boolean; section?: "summary" | GoalDetailSection; task_id?: string; cursor?: string };
			const taskId = params.task_id?.trim() || undefined;
			// Concise by default: the full policy already lives in the injected goal block.
			const verbose = params.verbose === true;
			if (!view) {
				const unfocusedCount = otherOpenGoalCount(core.state.goalsById, null);
				const focusCommand = commandHint("goal-focus", core.loadedCommands);
				const { unfocusedGoalText } = await import("./goal-detail.ts");
				return goalTextResult(unfocusedGoalText(unfocusedCount, focusCommand), view);
			}
			if (params.section && params.section !== "summary") {
				if (!["objective", "tasks", "history"].includes(params.section)) return goalTextResult("Unknown goal section.", view);
				const history = params.section === "history" ? readGoalLedgerForGoal(ctx, view.id, { maxEvents: MAX_GOAL_INDEX_EVENTS }) : undefined;
				const query = {section: params.section, task_id: taskId, cursor: params.cursor};
				const { goalDetailResult } = await import("./goal-detail.ts");
				return goalDetailResult(view, query, history);
			}
			if (params.cursor || taskId) return goalTextResult("Use section=objective, tasks, or history for detail retrieval; task_id requires tasks.", view);
			const full = verbose && !params.section;
			const header = goalHeaderLines(core, ctx, view);
			const events = full || params.include_history ? readGoalLedgerForGoal(ctx, view.id).events : undefined;
			const others = full ? otherOpenGoalCount(core.state.goalsById, core.state.focusedGoalId) : 0;
			const otherGoals = others > 0 ? `Other open goals: ${others} (user can run ${commandHint("goal-list", core.loadedCommands)} or ${commandHint("goal-focus", core.loadedCommands)})` : "";
			const { verboseGoalLines, compactGoalLines } = await import("./goal-detail.ts");
			const lines = full ? verboseGoalLines(header, view, events ?? [], otherGoals) : compactGoalLines(header, view, events);
			return goalTextResult(lines.join("\n"), view);
		},
	}));

	pi.registerTool(defineTool({
		...CREATE_GOAL_TOOL,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			core.reconcileFocusedGoalFromDisk(ctx);
			const objective = params.objective.trim();
			if (!objective) throw new Error("create_goal requires a non-empty objective.");
			const objectiveMaxChars = loadGoalSettings(ctx.cwd).objectiveMaxChars ?? 0;
			if (objectiveMaxChars > 0 && objective.length > objectiveMaxChars) {
				return goalTextResult(`create_goal objective exceeds ${objectiveMaxChars} characters (${objective.length}). Shorten the objective or raise the max objective length setting.`, core.state.goal);
			}
			let tokenBudget: number | undefined;
			if (params.token_budget !== undefined) {
				// Tool callers are untrusted: re-validate the budget beyond the schema.
				const budgetGate = validateTokenBudgetInput(params.token_budget);
				if (!budgetGate.ok) return goalTextResult(budgetGate.message, core.state.goal);
				tokenBudget = budgetGate.value;
			}
			const { objective: cleanedObjective, verificationContract } = extractVerificationContract(objective);
			core.lifecycle.create(
				{ objective: cleanedObjective, autoContinue: true, sisyphus: params.mode === "sisyphus" },
				ctx,
				true,
				verificationContract,
				tokenBudget,
			);
			const created = core.state.goal;
			const otherCount = otherOpenGoalCount(core.state.goalsById, core.state.focusedGoalId);
			const { createdGoalText } = await import("./goal-detail.ts");
			return goalTextResult(createdGoalText(created, objective, cleanedObjective, otherCount), created, canContinueAfterTurn(ctx));
		},
	}));

	// update_goal is the model's terminal-outcome surface. complete → the
	// independent auditor verifies from actual evidence (no paperwork field);
	// blocked and paused → agent-initiated states that stop continuation.
	pi.registerTool(defineTool({
		...UPDATE_GOAL_TOOL,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const planned = planUpdateGoal(params);
			if (!planned.ok) return {isError: true, content: [{type: "text", text: planned.message}], details: {}, terminate: false};
			const plan = planned.plan;
			if (plan.action === "blocked") {
				const error = core.goalService.flushForAudit(ctx);
				if (error) return goalTextResult(error, core.state.goal, false);
			} else core.goalService.flushTurn(ctx);
			switch (plan.action) {
				case "continuation": return core.scheduler.declare(ctx, plan.continuation);
				case "blocked": return runGoalBlockedFlow(core, ctx, plan.reason, plan.attemptedActions, undefined, signal);
				case "paused": return runGoalAgentPauseFlow(core, ctx, plan.reason, plan.suggestedAction);
				case "complete": return deps.runGoalCompletionFlow(core, ctx, plan.completionSummary, signal);
			}
		},
	}));
}
