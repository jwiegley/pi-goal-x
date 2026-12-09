import type { GoalLedgerEvent } from "./goal-ledger-events.ts";
import type { GoalStorageContext } from "./storage/goal-root.ts";

export type GoalLedgerContext = GoalStorageContext;

export interface GoalLedgerReadResult {
	events: GoalLedgerEvent[];
	malformed: number;
	/** True when older events lie outside the returned window. */
	truncated: boolean;
	/** Valid events in the whole ledger. */
	validEvents: number;
	/** Opaque generation for borrowed, read-only history views; replaced when the history changes. */
	revision?: object;
}

export type GoalAuditorResult = { verdict: "approved" | "disapproved" | "error"; report: string; at: string };

/** Exact per-goal facts from the whole ledger, plus a bounded window of the goal's events. */
export interface GoalLedgerGoalReadResult extends GoalLedgerReadResult {
	hasCompletionRequested: boolean;
	completedAt: string | undefined;
	completedArchivePath: string | undefined;
	archivedAt: string | undefined;
	archivedArchivePath: string | undefined;
	/** Result of the goal's latest applicable audit; undefined while a newer audit has no result. */
	latestAuditorResult: GoalAuditorResult | undefined;
}
