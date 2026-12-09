import { createHash } from "node:crypto";
import { taskIndex } from "./goal-task-index.ts";
import type { GoalRecord, GoalTask } from "./goal-record.ts";
import { displayObjectiveTitle, formatDuration, formatTokenValue, statusLabel, truncateText } from "./goal-display.ts";
import { noGoalSummary, goalDetails } from "./goal-format.ts";
import type { GoalCommands } from "./goal-controls.ts";
import { buildUnfocusedOpenGoalsSummary, openGoalsFromPool } from "./goal-pool.ts";
import { modelBudgetLine } from "./goal-accounting.ts";
import { buildGoalCreatedReport, buildTaskSummary, sisyphusStepProgress } from "./goal-policy.ts";
import { deriveTasksFromObjective } from "./goal-task-derive.ts";
import { latestAuditorResultForGoal, latestAuditForGoal, latestEventsForGoal, type GoalLedgerEvent } from "./goal-ledger-core.ts";
import { countTaskSubtree } from "./goal-task-count.ts";

function usageLines(goal: GoalRecord): string[] {
	return [
		`Time spent: ${formatDuration(goal.usage.activeSeconds)}`,
		`Tokens used: ${formatTokenValue(goal.usage.tokensUsed)}`,
	];
}

export function detailedSummary(goal: GoalRecord | null, commands?: GoalCommands): string {
	if (!goal) return noGoalSummary(commands);
	const lines = [
		`Goal: ${goal.objective}`,
		`Status: ${statusLabel(goal)}`,
		`Auto-continue: ${goal.autoContinue ? "on" : "off"}`,
		...usageLines(goal),
	];
	if (goal.sisyphus) {
		lines.push("Mode: Sisyphus (prompt/criteria variant; shared goal lifecycle)");
	}
	if (goal.taskList) {
		const taskSummary = buildTaskSummary(goal.taskList);
		lines.push(`Tasks: ${taskSummary}`);
		// Find first pending task at any depth (BFS)
		const queue = [...(goal.taskList.tasks ?? [])];
		let firstPending: { id: string; title: string } | undefined;
		while (queue.length > 0 && !firstPending) {
			const t = queue.shift()!;
			if (t.status === "pending") firstPending = t;
			else if (t.subtasks) queue.push(...t.subtasks);
		}
		if (firstPending) {
			lines.push(`Next pending task: ${firstPending.id} — ${firstPending.title}`);
		}
	}
	if (goal.activePath) lines.push(`File: ${goal.activePath}`);
	if (goal.archivedPath) lines.push(`Archive: ${goal.archivedPath}`);
	if (goal.stopReason) lines.push(`Stop reason: ${goal.stopReason}`);
	if (goal.pauseReason) lines.push(`Agent pause reason: ${goal.pauseReason}`);
	if (goal.pauseSuggestedAction) lines.push(`Agent suggests: ${goal.pauseSuggestedAction}`);
	return lines.join("\n");
}

/**
 * E1: per-goal history block (last audit verdict + recent lifecycle events)
 * surfaced by get_goal and /goal-status; the ledger already records it.
 */
export function buildGoalHistoryBlock(goal: GoalRecord | null, ledgerEvents: GoalLedgerEvent[]): string {
	if (!goal) return "";
	const lines: string[] = [];
	const audit = latestAuditorResultForGoal(ledgerEvents, goal.id);
	if (latestAuditForGoal(ledgerEvents, goal.id)?.type === "audit_started") lines.push("Latest audit: no recorded result.");
	if (audit) {
		lines.push(`Last audit: ${audit.verdict} (${audit.at.slice(0, 10)}) — ${truncateText(audit.report, 90)}`);
	}
	const recent = latestEventsForGoal(ledgerEvents, goal.id, 6);
	if (recent.length > 0) {
		lines.push("Recent events:");
		for (const event of recent) {
			lines.push(`  ${event.at.slice(11, 19)} ${event.type}`);
		}
	}
	return lines.join("\n");
}

/**
 * F1: task-detail block mirroring the widget — counts, next pending with
 * contracts, recent completions with evidence. Used by get_goal.
 */
export function buildGoalTaskDetailBlock(goal: GoalRecord): string {
	if (!goal.taskList || goal.taskList.tasks.length === 0) return "";
	const { total, complete, skipped } = countTaskSubtree(goal.taskList.tasks);
	const lines: string[] = [];
	const header = `${complete}/${total} tasks complete${skipped > 0 ? ` (${skipped} skipped)` : ""}`;
	const pending: Array<{ task: GoalTask; depth: number }> = [];
	const recent: GoalTask[] = [];
	(function walk(tasks: GoalTask[], depth: number): void {
		for (const t of tasks) {
			if (t.status === "pending") pending.push({ task: t, depth });
			if (t.status === "complete" && recent.length < 2) recent.push(t);
			if (t.subtasks && t.subtasks.length > 0) walk(t.subtasks, depth + 1);
		}
	})(goal.taskList.tasks, 0);
	lines.push(`Tasks: ${header}`);
	for (const entry of pending.slice(0, 3)) {
		lines.push(`${"  ".repeat(entry.depth)}[ ] ${entry.task.id}: ${entry.task.title}`);
		if (entry.task.verificationContract) lines.push(`${"  ".repeat(entry.depth + 1)}contract: ${entry.task.verificationContract}`);
	}
	if (pending.length > 3) lines.push(`(+${pending.length - 3} more pending — expand the dashboard with Ctrl+Shift+T)`);
	for (const t of recent) {
		lines.push(`[x] ${t.id}: ${t.title}${t.evidence ? ` — ${t.evidence}` : ""}`);
	}
	return lines.join("\n");
}
export function buildGoalListText(pool: Map<string, GoalRecord>, focusedGoalId: string | null): string {
	const open = openGoalsFromPool(pool);
	if (open.length === 0) return "No open goals. Use /goal <objective> or /sisyphus <objective> to start immediately.";
	const lines = [`Open goals: ${open.length}`, ""];
	for (const goal of open) {
		const focused = goal.id === focusedGoalId ? "*" : " ";
		const mode = goal.sisyphus ? "sisyphus" : "goal";
		const usage = goal.usage.tokensUsed > 0 || goal.usage.activeSeconds > 0
			? ` · ${formatDuration(goal.usage.activeSeconds)} · ${formatTokenValue(goal.usage.tokensUsed).split(" ")[0]}`
			: "";
		lines.push(`${focused} ${goal.id} — ${statusLabel(goal)} · ${mode}${usage}`);
		lines.push(`  ${displayObjectiveTitle(goal.objective)}`);
		if (goal.activePath) lines.push(`  ${goal.activePath}`);
	}
	return lines.join("\n");
}

const GOAL_DETAIL_PAGE_CHARS = 4000;
export type GoalDetailSection = "objective" | "tasks" | "history";
interface GoalDetailQuery { section: GoalDetailSection; task_id?: string; cursor?: string }
type GoalDetailPage = {ok: true; text: string; content: string; nextCursor?: string; totalChars: number} | {ok: false; text: string};

interface DetailSource { source: string; key: string }
const detailCache: Array<{inputs: readonly unknown[]; result: DetailSource}> = [];
let detailCacheChars = 0;

function compiledSource(goal: GoalRecord, query: GoalDetailQuery, events: readonly GoalLedgerEvent[], revision?: object): DetailSource | undefined {
	const index = query.section === "tasks" ? taskIndex(goal.taskList?.tasks) : undefined;
	const inputs = [goal.id, query.section, query.task_id, ...(query.section === "objective" ? [goal.objective, goal.verificationContract]
		: query.section === "tasks" ? [index, goal.currentTaskId] : [revision])];
	// Arbitrary caller-owned histories remain content checked; only the ledger can supply a generation.
	const cacheable = query.section !== "history" || revision !== undefined;
	if (cacheable) for (let i = detailCache.length - 1; i >= 0; i--) {
		const entry = detailCache[i]!;
		if (inputs.length === entry.inputs.length && inputs.every((value, j) => value === entry.inputs[j])) return entry.result;
	}
	let source: string;
	if (query.section === "objective") source = `${goal.objective}${goal.verificationContract ? `\n\nVerification contract:\n${goal.verificationContract}` : ""}`;
		else if (query.section === "history") source = events.filter(e => "goalId" in e && e.goalId === goal.id).map(e => JSON.stringify(e)).join("\n");
		else {
		const rows = index!.ordered;
		const selected = query.task_id ? rows.find(row => row.task.id === query.task_id) : undefined;
		if (query.task_id && !selected) return undefined;
		source = (selected ? [selected] : rows).map(({task: {subtasks, ...task}, parentId}) => JSON.stringify({...task, parent_id: parentId, ...(task.id === goal.currentTaskId ? {current: true} : {})})).join("\n");
	}
	const key = createHash("sha256").update(JSON.stringify([goal.id, query.section, query.task_id, source])).digest("hex");
	const result = {source, key};
	// Full data remains available even when it exceeds the bounded shared page cache.
	if (cacheable && source.length <= 16_000_000) {
		while (detailCache.length >= 16 || detailCacheChars + source.length > 16_000_000) detailCacheChars -= detailCache.shift()!.result.source.length;
		detailCache.push({inputs, result}); detailCacheChars += source.length;
	}
	return result;
}

/** Stable, lossless detail text. Ledger revisions are opaque generations, never timestamps. */
export function goalDetailPage(goal: GoalRecord, query: GoalDetailQuery, events: readonly GoalLedgerEvent[] = [], historyRevision?: object): GoalDetailPage {
	if (query.task_id !== undefined && query.section !== "tasks") return {ok: false, text: "task_id requires section=tasks."};
	const compiled = compiledSource(goal, query, events, historyRevision);
	if (!compiled) return {ok: false, text: `Task "${query.task_id}" not found.`};
	const {source, key} = compiled;
	let offset = 0;
	if (query.cursor) {
		try {
			if (query.cursor.length > 256) throw new Error();
			const parsed = JSON.parse(Buffer.from(query.cursor, "base64url").toString("utf8"));
			if (parsed.v !== 1 || parsed.key !== key || !Number.isSafeInteger(parsed.offset) || parsed.offset < 0 || parsed.offset > source.length) throw new Error();
			offset = parsed.offset;
		} catch { return {ok: false, text: "Invalid or stale cursor: goal details changed or the section/task differs. Restart this section without cursor."}; }
	}
	let end = Math.min(offset + GOAL_DETAIL_PAGE_CHARS, source.length);
	if (end < source.length && /[\uD800-\uDBFF]/.test(source[end - 1]!)) end--;
	const content = source.slice(offset, end);
	const nextCursor = end < source.length ? Buffer.from(JSON.stringify({v: 1, key, offset: end})).toString("base64url") : undefined;
	const text = `${query.section} for ${goal.id} (${offset}–${end}/${source.length} chars)\n${content}${nextCursor ? `\nMore content: repeat this section/task with cursor="${nextCursor}".` : "\nEnd of section."}`;
	return {ok: true, text, content, nextCursor, totalChars: source.length};
}

export function goalDetailResult(view: GoalRecord, query: GoalDetailQuery, history?: {events: GoalLedgerEvent[]; revision?: object; truncated: boolean}) {
	const page = goalDetailPage(view, query, history?.events, history?.revision);
	const text = history?.truncated ? `Earlier history lies outside the retained window.\n\n${page.text}` : page.text;
	return {content: [{type: "text" as const, text}], details: {...goalDetails(view), ...(page.ok ? {page: {content: page.content, nextCursor: page.nextCursor, totalChars: page.totalChars}} : {})}};
}

export function unfocusedGoalText(count: number, focusCommand: string): string {
	return count > 0
		? `${buildUnfocusedOpenGoalsSummary(count)}\n\nCall create_goal with the objective to create and focus a new goal, or ask the user to run ${focusCommand} to choose an open goal.`
		: "No goal is set in this session. Call create_goal with the objective when the user explicitly asks to start a persistent goal.";
}

/** Current + first-pending (excluding current) task pointers for concise get_goal. */
function conciseTaskPointers(goal: GoalRecord): { findCurrentTask?: GoalTask; firstPendingTask?: GoalTask } {
	if (!goal.taskList) return {};
	const index = taskIndex(goal.taskList.tasks);
	const firstPendingTask = index.pending.find(task => task.id !== goal.currentTaskId);
	const findCurrentTask = goal.currentTaskId ? index.byId.get(goal.currentTaskId) : undefined;
	return { findCurrentTask, firstPendingTask };
}

/** Full legacy get_goal output. */
export function verboseGoalLines(lines: string[], view: GoalRecord, events: GoalLedgerEvent[], otherGoals: string): string[] {
	lines.push(`Objective: ${view.objective}`, "");
	lines.push(`Status: ${statusLabel(view)}`);
	lines.push(`Mode: ${view.sisyphus ? "sisyphus" : "regular"}`);
	if (view.sisyphus) {
		// E6: sisyphus ordered-step progress.
		const steps = sisyphusStepProgress(view);
		if (steps) lines.push(`At step: ${steps.current} of ${steps.total}`);
	}
	const usageBits: string[] = [];
	if (view.usage.activeSeconds > 0) usageBits.push(formatDuration(view.usage.activeSeconds));
	if (view.usage.tokensUsed > 0) usageBits.push(formatTokenValue(view.usage.tokensUsed));
	lines.push(`Cumulative goal usage (not context occupancy): ${usageBits.length > 0 ? usageBits.join(" · ") : "none"}`);
	const budget = modelBudgetLine(view);
	if (budget) lines.push(`Budget: ${budget}`);
	if (view.taskList) {
		lines.push(`Tasks: ${buildTaskSummary(view.taskList)}`);
		// F1: task-detail block mirroring the widget.
		const detail = buildGoalTaskDetailBlock(view);
		if (detail) lines.push("", detail);
	}
	if (view.verificationContract?.trim()) lines.push(`Verification contract: ${view.verificationContract.trim()}`);
	if (view.status === "paused" || view.status === "blocked") {
		if (view.pauseReason) lines.push(`Blocker: ${view.pauseReason}`);
		if (view.pauseSuggestedAction) lines.push(`Suggested action: ${view.pauseSuggestedAction}`);
	}
	if (view.activePath) lines.push(`Path: ${view.activePath}`);
	if (view.archivedPath) lines.push(`Archive: ${view.archivedPath}`);
	if (otherGoals) lines.push(otherGoals);
	lines.push("");
	lines.push("Lifecycle: call update_goal({status: \"complete\"}) only when every requirement is satisfied — the independent auditor verifies from actual evidence. Call update_goal({status: \"blocked\"}) only after the same blocker recurs on three consecutive goal turns. User commands handle pause/resume/clear/focus.");
	// E1: goal history (last audit verdict + recent lifecycle events).
	if (events) {
		const history = buildGoalHistoryBlock(view, events);
		if (history) lines.push("", history);
	}
	return lines;
}

/** Compact state read; full requirements remain available through detail pages. */
export function compactGoalLines(lines: string[], view: GoalRecord, events?: GoalLedgerEvent[]): string[] {
	lines.push(`Objective: ${truncateText(view.objective, 180)}${view.objective.length > 180 ? " (full: get_goal section=objective)" : ""}`);
	if (view.taskList) {
		const { findCurrentTask, firstPendingTask } = conciseTaskPointers(view);
		if (findCurrentTask) {
			const contract = findCurrentTask.verificationContract ? ` — contract: ${truncateText(findCurrentTask.verificationContract, 240)}` : "";
			lines.push(`Current task: ${findCurrentTask.id} — ${truncateText(findCurrentTask.title, 180)}${contract}`);
		}
		if (firstPendingTask) {
			lines.push(`Next pending: ${firstPendingTask.id} — ${truncateText(firstPendingTask.title, 180)}`);
		}
		lines.push(`Tasks: ${buildTaskSummary(view.taskList)}`);
	} else if (view.currentTaskId) {
		lines.push(`Current task: ${view.currentTaskId}`);
	}
	const budget = modelBudgetLine(view);
	if (budget) lines.push(`Budget: ${budget}`);
	if ((view.status === "paused" || view.status === "blocked") && view.pauseReason) {
		lines.push(`Blocker: ${view.pauseReason}`);
	}
	if (events) {
		const history = buildGoalHistoryBlock(view, events);
		if (history) lines.push(history);
	}
	return lines;
}

export function createdGoalText(created: GoalRecord | null, objective: string, cleanedObjective: string, otherCount: number): string {
	const report = buildGoalCreatedReport({ objective: created?.objective ?? objective, detailedSummary: detailedSummary(created), tokenBudget: created?.tokenBudget });
	const steps = created?.taskList ? 0 : deriveTasksFromObjective(cleanedObjective)?.length ?? 0;
	const bootstrapLine = steps ? `\n\nThe objective contains ${steps} ordered step${steps === 1 ? "" : "s"}; propose them as the task tree with set_goal_tasks if the user wants tracked milestones.` : "";
	const otherLine = otherCount ? `\n${otherCount} other open goal${otherCount === 1 ? "" : "s"} remain in .pi/goals — this goal is now the session focus.` : "";
	return report + bootstrapLine + otherLine;
}
