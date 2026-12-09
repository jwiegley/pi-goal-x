import type { GoalRecord } from "./goal-record.ts";
import { goalStorageRoot, type GoalStorageContext } from "./storage/goal-root.ts";

/** Events can consume a follow-up without loading the Oracle. */
export interface ArmedAdvice {
	goalId: string;
	fingerprint: string;
	adviceId: string;
	text: string;
}

const markers = new Map<string, ArmedAdvice>();
function markerKey(ctx: GoalStorageContext, goal: GoalRecord): string {
	return JSON.stringify([goalStorageRoot(ctx), goal.id, goal.createdAt]);
}

export function rearmOracleAdvice(ctx: GoalStorageContext, goal: GoalRecord, advice: Omit<ArmedAdvice, "goalId">): ArmedAdvice {
	const armed = {...advice, goalId: goal.id};
	markers.set(markerKey(ctx, goal), armed);
	return armed;
}

export function hasPendingOracleAdviceForFocusedGoal(ctx: GoalStorageContext, goal: GoalRecord): boolean {
	return markers.size > 0 && markers.has(markerKey(ctx, goal));
}

export function consumeOracleFollowupMarker(ctx: GoalStorageContext, goal: GoalRecord): ArmedAdvice | undefined {
	if (!markers.size) return;
	const key = markerKey(ctx, goal);
	const armed = markers.get(key);
	markers.delete(key);
	return armed;
}
