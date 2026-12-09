import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";

const OracleAdviceSchema = Type.Object({
	diagnosis: Type.String({ maxLength: 2000 }),
	alternatives: Type.Array(
		Type.Object({
			title: Type.String({ maxLength: 200 }),
			rationale: Type.String({ maxLength: 1000 }),
			steps: Type.Array(Type.String({ maxLength: 400 }), { minItems: 1, maxItems: 8 }),
			expectedEvidence: Type.Array(Type.String({ maxLength: 400 }), { maxItems: 8 }),
		}),
		{ minItems: 1, maxItems: 4 },
	),
	recommendedIndex: Type.Integer({ minimum: 0, maximum: 3 }),
	unresolvedQuestions: Type.Array(Type.String({ maxLength: 400 }), { maxItems: 6 }),
	disposition: Type.Union([
		Type.Literal("actionable"),
		Type.Literal("needs_human"),
		Type.Literal("insufficient_context"),
	]),
});

export type OracleAdvice = {
	diagnosis: string;
	alternatives: Array<{ title: string; rationale: string; steps: string[]; expectedEvidence: string[] }>;
	recommendedIndex: number;
	unresolvedQuestions: string[];
	disposition: "actionable" | "needs_human" | "insufficient_context";
};

/** Validate untrusted submitted advice against the bounded schema semantics. */
function validateAdvice(value: unknown): OracleAdvice | { error: string } {
	const raw = value as Record<string, unknown> | null;
	if (!raw || typeof raw !== "object") return { error: "advice must be an object" };
	if (typeof raw.diagnosis !== "string" || !raw.diagnosis.trim()) return { error: "diagnosis required" };
	if (!Array.isArray(raw.alternatives) || raw.alternatives.length < 1 || raw.alternatives.length > 4) {
		return { error: "1-4 alternatives required" };
	}
	for (const alt of raw.alternatives as Array<Record<string, unknown>>) {
		if (typeof alt.title !== "string" || typeof alt.rationale !== "string") return { error: "alternative title/rationale required" };
		if (!Array.isArray(alt.steps) || alt.steps.length < 1 || alt.steps.some((s) => typeof s !== "string")) return { error: "steps must be non-empty strings" };
	}
	if (typeof raw.recommendedIndex !== "number" || raw.recommendedIndex < 0 || raw.recommendedIndex >= (raw.alternatives as unknown[]).length) {
		return { error: "recommendedIndex out of range" };
	}
	if (raw.disposition !== "actionable" && raw.disposition !== "needs_human" && raw.disposition !== "insufficient_context") {
		return { error: "disposition must be actionable|needs_human|insufficient_context" };
	}
	return value as OracleAdvice;
}

export function createOracleSubmitTool(submitted: { settled: boolean; advice?: OracleAdvice }) {
	return defineTool({
		name: "submit_goal_oracle_advice",
		label: "Submit Oracle Advice",
		description: "Submit your structured blocker advice. This is the ONLY way to return a result.",
		promptSnippet: "Submit structured advice via submit_goal_oracle_advice.",
		parameters: OracleAdviceSchema,
		async execute(_toolCallId, params) {
			const validated = validateAdvice(params);
			if ("error" in validated) {
				return { content: [{ type: "text", text: `Invalid advice: ${validated.error}` }], details: {} };
			}
			submitted.advice = validated;
			submitted.settled = true;
			return { content: [{ type: "text", text: "Advice recorded." }], details: {} };
		},
	});
}
