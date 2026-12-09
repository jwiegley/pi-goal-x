/**
 * Issue #26 — opt-in read-only Blocker Oracle.
 *
 * A cheap executor can benefit from ONE stronger, read-only consultation
 * before giving up and asking the user. Hard safety properties (plan §64):
 *
 *   - disabled by default; requires an explicit resolvable provider/model;
 *   - invoked only through a valid update_goal({status:"blocked"}) request;
 *   - the nested session gets ONLY read/grep/find/ls + a structured submit
 *     tool — no write/edit/bash, ever;
 *   - one successful consultation per blocker fingerprint (usage, timestamps,
 *     and revision never change the fingerprint);
 *   - actionable advice keeps the goal ACTIVE and arms a follow-up marker;
 *     blocking is only permitted after a meaningful work attempt or when the
 *     Oracle concludes needs_human/insufficient_context;
 *   - every phase is durably recorded in the ledger with bounded payloads.
 */

import type { OracleAdvice } from "./goal-oracle-advice.ts";
export type { OracleAdvice } from "./goal-oracle-advice.ts";
import { createHash } from "node:crypto";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type {OracleRunArgs, OracleRunResult} from "./goal-oracle-session.ts";
import type { ResolvedGoalOracleSettings } from "./settings/schema.ts";
import { safeIdPart, type GoalRecord } from "./goal-record.ts";
import { goalStorageRoot, type GoalStorageContext } from "./storage/goal-root.ts";


// ── blocker fingerprint ─────────────────────────────────────────────────────

function normalizeBlockerReason(reason: string): string {
	return reason.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Stable short hash over task-tree shape + contracts (not usage/timestamps). */
function taskStateFingerprint(goal: GoalRecord): string {
	const lines: string[] = [];
	const walk = (tasks: NonNullable<GoalRecord["taskList"]>["tasks"], depth: number): void => {
		for (const t of tasks) {
			lines.push(`${depth}:${t.id}:${t.status}:${t.verificationContract ?? ""}`);
			if (t.subtasks) walk(t.subtasks, depth + 1);
		}
	};
	if (goal.taskList) walk(goal.taskList.tasks, 0);
	return createHash("sha256").update(lines.join("|")).digest("hex").slice(0, 16);
}

interface BlockerFingerprintInput {
	goalId: string;
	createdAt?: string;
	objectiveHash: string;
	verificationContractHash: string;
	taskStateHash: string;
	currentTaskId?: string;
	normalizedReason: string;
}

/**
 * Distinguishes materially different blockers without changing when usage,
 * elapsed time, or revision counters change.
 */
export function buildBlockerFingerprint(goal: GoalRecord, reason: string, format: "current" | "legacy" = "current"): string {
	const input: BlockerFingerprintInput = {
		goalId: goal.id,
		createdAt: format === "current" ? goal.createdAt : undefined,
		objectiveHash: createHash("sha256").update(goal.objective).digest("hex").slice(0, 16),
		verificationContractHash: createHash("sha256").update(goal.verificationContract ?? "").digest("hex").slice(0, 16),
		taskStateHash: taskStateFingerprint(goal),
		currentTaskId: goal.currentTaskId,
		normalizedReason: normalizeBlockerReason(reason),
	};
	return createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 24);
}

// ── ledger reconstruction ───────────────────────────────────────────────────

export interface OracleConsultState {
	result?: { adviceId: string; disposition: "actionable" | "needs_human" | "insufficient_context"; summary: string };
	failedAttempts: number;
	lastFailure?: { errorCode: "config" | "provider" | "aborted" | "invalid_output"; message: string };
	followupAttempted: boolean;
}

// ── structured advice + isolated session ────────────────────────────────────




/** Resolve the EXPLICIT Oracle model; provider-only or missing config is refused. */
export function resolveOracleModel(
	ctx: ExtensionContext,
	settings: ResolvedGoalOracleSettings,
): { ok: true; model: unknown } | { ok: false; message: string } {
	if (!settings.provider || !settings.model) {
		return {
			ok: false,
			message: "The blocker Oracle is enabled but not fully configured: set both oracle.provider and oracle.model in settings. The executor model is NOT used silently.",
		};
	}
	const found = (ctx.modelRegistry as unknown as { find?: (provider: string, id: string) => unknown })?.find?.(settings.provider, settings.model);
	if (!found) {
		return { ok: false, message: `Configured Oracle model not found: ${settings.provider}/${settings.model}.` };
	}
	return { ok: true, model: found };
}

/**
 * Run ONE isolated read-only Oracle consultation. `createSession` is
 * injectable for tests (same seam as the completion auditor).
 */
export async function runBlockerOracle(args: OracleRunArgs): Promise<OracleRunResult> {
	const model = resolveOracleModel(args.ctx, args.settings);
	if (!model.ok) return { ok: false, errorCode: "config", message: model.message };
	const {consultOracle} = await import("./goal-oracle-session.ts");
	return consultOracle(args, model.model);
}

// ── armed follow-up marker (session-scoped) ────────────────────────────────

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

export function oracleAdviceId(fingerprint: string, advice: OracleAdvice): string {
	return `${fingerprint}-${safeIdPart(advice.alternatives[advice.recommendedIndex]?.title ?? "advice").slice(0, 24)}`;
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

export function renderActionableOracleAdvice(advice: OracleAdvice): string {
	const recommended = advice.alternatives[advice.recommendedIndex]!;
	return [
		`Oracle diagnosis: ${advice.diagnosis}`,
		`Recommended alternative: ${recommended.title} — ${recommended.rationale}`,
		...recommended.steps.map((s, i) => `  ${i + 1}. ${s}`),
		"Try this path before calling update_goal({status:\"blocked\"}) again.",
	].join("\n");
}

export function renderOracleAdviceReminder(armed: ArmedAdvice): string {
	return `${armed.text}\n(The same blocker fingerprint already received Oracle advice; no new consultation will run until you attempt it.)`;
}
