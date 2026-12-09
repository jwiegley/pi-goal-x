import type { GoalRecord } from "./goal-record.ts";

function escapePromptPayload(value: string): string {
	return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function buildBlockerOraclePrompt(args: {
	goal: GoalRecord;
	reason: string;
	attemptedActions: string[];
	recentEvidence: string;
}): string {
	const g = args.goal;
	return [
		"You are a read-only blocker adviser.",
		"Find concrete alternative paths. Do not mutate files.",
		"Do not mark the goal complete or blocked.",
		"Return advice only through submit_goal_oracle_advice.",
		"",
		"<objective>",
		escapePromptPayload(g.objective),
		"</objective>",
		g.verificationContract?.trim() ? `<verification_contract>\n${escapePromptPayload(g.verificationContract.trim())}\n</verification_contract>` : "",
		`<blocker_reason>\n${escapePromptPayload(args.reason)}\n</blocker_reason>`,
		args.attemptedActions.length > 0 ? `<attempted_actions>\n${args.attemptedActions.map((a) => `- ${a}`).join("\n")}\n</attempted_actions>` : "",
		args.recentEvidence.trim() ? `<recent_evidence>\n${escapePromptPayload(args.recentEvidence.slice(0, 2000))}\n</recent_evidence>` : "",
		"",
		"Inspect relevant files with read-only tools before advising when needed.",
	].filter(Boolean).join("\n\n");
}
