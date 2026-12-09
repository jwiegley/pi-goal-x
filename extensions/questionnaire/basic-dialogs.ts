import type { openQuestion } from "./basic-open.ts";
import type { GoalQuestionnaireAnswer, GoalQuestionnaireQuestion } from "./types.ts";

type NativeQuestion = ReturnType<typeof openQuestion>;

/** Interpret the first host reply and collect remaining answers in order. */
export async function collectAnswers(questions: GoalQuestionnaireQuestion[], open: (question: GoalQuestionnaireQuestion) => NativeQuestion, first: NativeQuestion, firstReply: string, signal?: AbortSignal): Promise<GoalQuestionnaireAnswer[] | undefined> {
	const answers: GoalQuestionnaireAnswer[] = [];
	for (const [index, question] of questions.entries()) {
		if (signal?.aborted) return undefined;
		const dialog = index === 0 ? first : open(question);
		const reply = index === 0 ? firstReply : await dialog.response;
		if (signal?.aborted || reply === undefined) return undefined;
		const freeText = dialog.labels.length === 0;
		const wasCustom = freeText || (question.allowCustom !== false && reply === dialog.custom);
		let answer: string | undefined;
		if (wasCustom) {
			answer = freeText ? reply.trim() : "";
			while (answer === "" && !signal?.aborted) answer = (await dialog.input())?.trim();
			if (signal?.aborted || answer === undefined) return undefined;
		} else {
			answer = question.options[dialog.labels.indexOf(reply)];
			if (answer === undefined) throw new Error("The host returned an unknown questionnaire choice");
		}
		answers.push({ id: question.id, question: question.question, answer, wasCustom });
	}
	return answers;
}
