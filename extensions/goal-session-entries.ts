import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** The fields Goal X reads from a Pi session entry. */
export interface GoalSessionEntry {
	type?: string;
	customType?: string;
	data?: unknown;
}

type SessionManager = ExtensionContext["sessionManager"];

/**
 * Hosts with indexed session history answer "latest custom entry of this type
 * on the active branch" without materializing the branch. Pi 1.4 does not
 * declare the query, so it is detected at runtime.
 */
interface IndexedCustomEntries {
	getLatestCustomEntry(customType: string, options: { scope: "active" }): GoalSessionEntry | undefined;
}

function indexedCustomEntries(manager: SessionManager): IndexedCustomEntries | null {
	const candidate = manager as Partial<IndexedCustomEntries>;
	return typeof candidate.getLatestCustomEntry === "function" ? candidate as IndexedCustomEntries : null;
}

/**
 * Return the newest active-branch entry of each requested custom type that
 * `accept` takes, keyed by custom type.
 *
 * Indexed hosts answer one query per type; malformed newest entries fall back
 * to the same reverse branch scan used on hosts without the index.
 */
export function latestActiveCustomEntries(
	manager: SessionManager,
	customTypes: readonly string[],
	accept: (customType: string, entry: GoalSessionEntry) => boolean = () => true,
): Map<string, GoalSessionEntry> {
	const found = new Map<string, GoalSessionEntry>();
	const indexed = indexedCustomEntries(manager);
	const wanted = new Set<string>();
	if (indexed) {
		for (const customType of customTypes) {
			const entry = indexed.getLatestCustomEntry(customType, { scope: "active" });
			if (!entry) continue;
			if (entry.type === "custom" && entry.customType === customType && accept(customType, entry)) found.set(customType, entry);
			else wanted.add(customType);
		}
		if (!wanted.size) return found;
	} else for (const customType of customTypes) wanted.add(customType);
	const entries = manager.getBranch() as readonly GoalSessionEntry[];
	for (let i = entries.length - 1; i >= 0 && wanted.size > 0; i--) {
		const entry = entries[i]!;
		if (entry.type !== "custom" || !entry.customType || !wanted.has(entry.customType) || found.has(entry.customType)) continue;
		if (accept(entry.customType, entry)) { found.set(entry.customType, entry); wanted.delete(entry.customType); }
	}
	return found;
}
