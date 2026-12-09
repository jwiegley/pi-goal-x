import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GoalQuestionnaireQuestion, GoalQuestionnaireResult } from "./types.ts";
import { t } from "../i18n/index.ts";

export function openQuestion(ctx: ExtensionContext, q: GoalQuestionnaireQuestion, auditorEnabled?: boolean, signal?: AbortSignal) {
	let prompt = q.context ? `${q.question}\n\n${q.context}` : q.question;
	if (auditorEnabled !== undefined) prompt += `\n\n${auditorEnabled ? t("Auditor for this goal: enabled (independent approval required).") : t("Auditor for this goal: disabled (completion skips the audit).")}`;
	const input = () => ctx.ui.input(prompt, t("Write your answer"), { signal });
	const labels = q.options.map((s, i) => `${i + 1}. ${s}${q.recommended === i ? ` ${t("(Recommended)")}` : ""}`);
	const custom = `${labels.length + 1}. ${t("Write your own answer...")}`;
	const choices = q.allowCustom === false ? labels : [...labels, custom];
	return { labels, custom, input, response: labels.length ? ctx.ui.select(prompt, choices, { signal }) : input() };
}

/** Open the first native surface before yielding; load answer processing only once it returns. */
export async function runQuestionnaireWithBasicDialogs(ctx: ExtensionContext, questions: GoalQuestionnaireQuestion[], toggle?: {defaultEnabled: boolean}, signal?: AbortSignal): Promise<GoalQuestionnaireResult> {
	let auditorEnabled = toggle?.defaultEnabled;
	const cancelled = (): GoalQuestionnaireResult => ({ questions, answers: [], cancelled: true, auditorEnabled });
	if (((toggle || questions.some(q => q.options.length)) && typeof ctx.ui.select !== "function") ||
		(questions.some(q => !q.options.length || q.allowCustom !== false) && typeof ctx.ui.input !== "function")) {
		return { questions: [], answers: [], cancelled: true, unavailable: true, ...(toggle ? { auditorEnabled } : {}) };
	}
	if (signal?.aborted) return cancelled();
	if (toggle) {
		const enabled = t("Enabled — require independent approval"), disabled = t("Disabled — skip the completion audit");
		const choices = auditorEnabled ? [enabled, disabled] : [disabled, enabled];
		const picked = await ctx.ui.select(auditorEnabled ? t("Completion auditor (currently enabled)") : t("Completion auditor (currently disabled)"), choices, { signal });
		if (picked === undefined || signal?.aborted) return cancelled();
		if (!choices.includes(picked)) throw new Error("The host returned an unknown auditor choice");
		auditorEnabled = picked === enabled;
	}
	const open = (q: GoalQuestionnaireQuestion) => openQuestion(ctx, q, auditorEnabled, signal);
	if (!questions.length) return { questions, answers: [], cancelled: false, auditorEnabled };
	const first = open(questions[0]!);
	const picked = await first.response;
	if (picked === undefined || signal?.aborted) return cancelled();
	const { collectAnswers } = await import("./basic-dialogs.ts");
	const answers = await collectAnswers(questions, open, first, picked, signal);
	return answers && !signal?.aborted ? { questions, answers, cancelled: false, auditorEnabled } : cancelled();
}
