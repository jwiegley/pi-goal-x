import type {GoalRecord} from "../goal-record.ts";
import {findJsonObjectEnd} from "./goal-file-format.ts";
import {legacyReceipt, MAX_CHECKED_GOAL_FILE_BYTES, type GoalFileSnapshot} from "./goal-files.ts";
import {isSafeActivePath, type GoalFileContext} from "./goal-paths.ts";

/** Compute the byte-preserving identity edit from the displayed receipt and the locked snapshot. */
export function legacyGoalContent(ctx: GoalFileContext, activePath: string, shown: GoalRecord, fresh: GoalFileSnapshot): string {
	const receipt = legacyReceipt(shown);
	if (!receipt || !fresh.goal || receipt !== legacyReceipt(fresh.goal) || fresh.goal.id !== shown.id || !isSafeActivePath(ctx, activePath))
		throw new Error("Legacy goal changed after selection.");
	const text = fresh.bytes.toString("utf8"), end = findJsonObjectEnd(text);
	const header = JSON.parse(text.slice(0, end + 1));
	if (Object.hasOwn(header, "createdAt") || header.id !== shown.id || !Buffer.from(text).equals(fresh.bytes))
		throw new Error("Cannot establish legacy goal identity without changing existing metadata.");
	const content = text.slice(0, end) + ',"createdAt":' + JSON.stringify(shown.createdAt) + text.slice(end);
	if (Buffer.byteLength(content, "utf8") > MAX_CHECKED_GOAL_FILE_BYTES) throw new Error("Migrated goal would exceed file size limit.");
	return content;
}
