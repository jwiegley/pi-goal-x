import type {
	GoalContinuationControl,
	GoalFocusedGoalAccess,
	GoalLoadedCommands,
	GoalPoolAccess,
	RuntimeSlice,
	SchedulerSlice,
	WatchSlice,
} from "./goal-core-types.ts";

/** What building the model-facing goal state reads. */
export type GoalContextCore = GoalFocusedGoalAccess &
	GoalPoolAccess &
	GoalLoadedCommands &
	Pick<GoalContinuationControl, "isActionableContinuationGoal"> &
	RuntimeSlice<"clearPostCompactReminder" | "consumePostBudgetReminder" | "getCheckpointGoalId" | "isPostCompactReminderPending"> &
	SchedulerSlice<"isDenied"> &
	WatchSlice<"checkStall">;

/**
 * The model-facing goal state for one request, split by how often it changes:
 * the policy (kept in history, appended when it changes), the task list
 * (kept, appended when it changes), and request-only text sent with every
 * request and never kept: usage, scheduling, notes and one-shot reminders.
 */
export interface GoalContextParts {
	state: string;
	counters?: string;
	ephemeral?: string;
	/** Which goal this is about. A different scope starts the retained prefix over. Left out when the text stands in for a goal. */
	scope?: string;
	/** Stands in for a goal (stale checkpoint, unfocused goals, no goal). The goal that follows needs no reset. */
	interim?: boolean;
	/** Say nothing unless goal blocks were already sent. */
	onlyIfSent?: boolean;
	/** The provider keeps everything it is sent, so no request may end with text the next one drops. */
	replayed?: boolean;
}
