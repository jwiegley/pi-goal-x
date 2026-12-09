import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GoalAccounting } from "./goal-accounting.ts";
import type { GoalInterruption } from "./goal-interruption.ts";
import type { GoalRecord } from "./goal-record.ts";
import type { GoalRuntime } from "./goal-runtime.ts";
import type { GoalScheduler } from "./goal-scheduler.ts";
import type { GoalService } from "./goal-service.ts";
import type { GoalStorageContext } from "./storage/goal-root.ts";
import type { GoalSessionState } from "./goal-session-state.ts";
import type { GoalWatch } from "./goal-watch.ts";

export interface GoalProgressDeps {
	session: GoalSessionState;
	accounting: GoalAccounting;
	runtime: GoalRuntime;
	goalService: GoalService;
	watch: GoalWatch;
	scheduler(): GoalScheduler;
	interruption(): GoalInterruption;
	persist(ctx: ExtensionContext): boolean;
	updateUI(ctx: ExtensionContext): void;
}

export type AccountingOwner = {goal: GoalRecord; storage?: GoalStorageContext};
