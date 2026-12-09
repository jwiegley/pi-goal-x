// Exercise the prepared-system guard with installed SDK text/declaration helpers.
// Session and stream are fixtures: no network or tool execution.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runGoalCompletionAuditor } from "../../extensions/goal-auditor.ts";

const cwd = mkdtempSync(path.join(tmpdir(), "goal-system-controls-"));
const model = {id: "fixture", provider: "fixture", api: "openai-responses"};
const goal = {id: "one", objective: "Check fixture", status: "active", createdAt: "2026-01-01T00:00:00Z", usage: {tokensUsed: 0, activeSeconds: 0}};
try {
	for (const variant of ["unchanged", "text", "description", "schema", "missing", "duplicate"]) {
		let prompts = 0, transforms = 0, dispatches = 0, disposals = 0;
		const tool = {name: "read", description: "Read fixture", parameters: {type: "object", properties: {file: {type: "string"}}}};
		const agent = {
			state: {tools: [tool]},
			transformContext: async messages => { transforms++; return messages; },
			streamFunction: async () => {
				dispatches++;
				const message = {role: "assistant", content: [{type: "text", text: "<approved/>"}], stopReason: "stop", usage: {input: 7, output: 3}};
				return {result: async () => message, async *[Symbol.asyncIterator]() { yield {type: "done", message}; }};
			},
		};
		const session = {
			agent, model, thinkingLevel: "off", systemPrompt: "Check fixture.", getActiveToolNames: () => ["read"],
			bindExtensions: async () => {}, subscribe: () => () => {}, dispose() { disposals++; },
			async prompt(text) {
				prompts++;
				const system = {role: "system", content: "", sections: {instructions: "Check fixture."}, timestamp: 1, toolsAdded: [structuredClone(tool)]};
				if (variant === "text") system.sections.instructions += " ";
				if (variant === "description") system.toolsAdded[0].description += " ";
				if (variant === "schema") system.toolsAdded[0].parameters.properties.file.type = "number";
				const heads = variant === "missing" ? [] : variant === "duplicate" ? [system, structuredClone(system)] : [system];
				const messages = await agent.transformContext([...heads, {role: "user", content: [{type: "text", text}]}]);
				await (await agent.streamFunction(model, {messages}, {})).result();
			},
		};
		const result = await runGoalCompletionAuditor({ctx: {cwd, model}, goal, detailedSummary: "test",
			settings: {auditorProjectResources: true}, createSession: async () => ({session})});
		const valid = variant === "unchanged";
		assert.equal(prompts, 1, variant);
		assert.equal(disposals, 1, variant);
		assert.equal(result.approved, valid, variant + ": " + (result.error ?? ""));
		assert.equal(transforms, Number(valid), variant);
		assert.equal(dispatches, Number(valid), variant);
		assert.equal(result.tokens, valid ? 10 : 0, variant);
		if (!valid) assert.match(result.error ?? "", /context could not be verified/, variant);
	}
} finally { rmSync(cwd, {recursive: true, force: true}); }
