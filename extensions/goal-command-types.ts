import type { ToolModalAccess } from "./goal-dialog-controls.ts";
import type {
	GoalCommandInvoker,
	GoalContinuationControl,
	GoalControlWarnings,
	GoalOperationGuard,
	GoalPoolAccess,
	GoalRecordWriter,
	GoalRunControl,
	GoalTurnStopMarker,
	FocusSlice,
	InterruptionSlice,
	LifecycleSlice,
	RuntimeSlice,
	SchedulerSlice,
	StateSlice,
	ViewSlice,
} from "./goal-core-types.ts";
import type { SettingsMenuCore } from "./goal-settings-menu.ts";
import type { GoalDraftingCore } from "./goal-draft-start.ts";

/** What the slash commands read and change. */
export type GoalCommandsCore = SettingsMenuCore &
	GoalDraftingCore &
	GoalCommandInvoker &
	GoalControlWarnings &
	GoalContinuationControl &
	GoalRunControl &
	GoalPoolAccess &
	GoalOperationGuard &
	ToolModalAccess &
	GoalRecordWriter &
	GoalTurnStopMarker &
	StateSlice<"activeAudit" | "cacheStats" | "focusRevision" | "openGoals"> &
	{goalService: Pick<import("./goal-service.ts").GoalService, "writeSelected">} &
	FocusSlice<"setFocus" | "setGoal"> &
	LifecycleSlice<"archive" | "create" | "syncPromptFromDisk"> &
	InterruptionSlice<"reset"> &
	RuntimeSlice<"clearPostCompactReminder" | "getCheckpointGoalId" | "setCheckpoint"> &
	SchedulerSlice<"resume" | "refreshSettings"> &
	ViewSlice<"goalForDisplay">;
