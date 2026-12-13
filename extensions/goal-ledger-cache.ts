import type { GoalLedgerIndexEntry } from "./goal-ledger-core.ts";

export const goalIndexCache = new Map<string, GoalLedgerIndexEntry>();

/** Drop cached per-goal indexes at session boundaries; the ledger and its checkpoint stay on disk. */
export function invalidateGoalLedgerCache(): void {
	goalIndexCache.clear();
}

/** Diagnostics: cached per-goal indexes and their conservatively counted bytes. */
export function goalLedgerCacheStats(): { entries: number; bytes: number } {
	let bytes = 0;
	for (const entry of goalIndexCache.values()) bytes += entry.bytes;
	return { entries: goalIndexCache.size, bytes };
}
