import type { GoalContextCore } from "./goal-context-parts.ts";
import type {
	FocusSlice,
	GoalAuditQueue,
	GoalContinuationControl,
	GoalControlWarnings,
	GoalDiskSync,
	GoalLoadedCommands,
	GoalModalAccess,
	GoalRunControl,
	GoalSessionHandles,
	GoalToolProfile,
	GoalToolLoader,
	GoalUiRefresh,
	HostSlice,
	InterruptionSlice,
	LifecycleSlice,
	ProgressSlice,
	RuntimeSlice,
	SchedulerSlice,
	ServiceSlice,
	StateSlice,
	ViewSlice,
	WatchSlice,
} from "./goal-core-types.ts";
import type { TerminalInputCore } from "./goal-terminal-input.ts";

/** What the host event handlers read and change. */
export type GoalEventsCore = GoalContextCore &
	TerminalInputCore &
	GoalAuditQueue &
	GoalContinuationControl &
	GoalControlWarnings &
	GoalDiskSync &
	GoalLoadedCommands &
	GoalModalAccess &
	GoalRunControl &
	GoalSessionHandles &
	GoalToolProfile &
	GoalToolLoader &
	GoalUiRefresh &
	HostSlice<"on" | "appendEntry" | "sendMessage"> &
	StateSlice<"assignFocusedGoalId" | "cacheStats" | "goalWorkToolCalledThisTurn" | "hasExplicitSessionFocus" | "invalidate"> &
	FocusSlice<"appendEntry" | "load" | "setFocus"> &
	ServiceSlice<"admitFocusedWork" | "appendEvents" | "apply" | "beginTurn" | "deferOutcomeWithUsage" | "drainPendingUsageOnShutdown" | "endSession" | "endTurn" | "flushTurn" | "isTurnBuffered" | "joinAuditDebits" | "persist" | "retainExternalUsage"> &
	InterruptionSlice<"continueWithUser" | "finishTurn" | "ignoreAbort" | "isHeld" | "reset" | "settled"> &
	LifecycleSlice<"persist" | "refreshDisplayFromDisk"> &
	ProgressSlice<"begin" | "charge"> &
	RuntimeSlice<
		| "advanceTurn"
		| "armPostCompactReminder"
		| "clearContinuationState"
		| "clearNetworkErrorBackoff"
		| "currentTurnStoppedGoalId"
		| "isStaleCheckpointBlocked"
		| "scheduleNetworkErrorRetry"
		| "setCheckpoint"
	> &
	SchedulerSlice<"begin" | "isDenied" | "message" | "noteTool" | "pauseForError" | "recordWork" | "rejectCheckpoint" | "restore" | "resume" | "schedule" | "settled" | "shutdown" | "turn"> &
	ViewSlice<"clear" | "clearAuditResult" | "stopAuditAnimation"> &
	WatchSlice<"touchActivity">;
