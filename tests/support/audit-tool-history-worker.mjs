// Real AgentLoop generates the diagnostic; only the session shell and provider are fixtures.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { runGoalCompletionAuditor } from "../../extensions/goal-auditor.ts";

const cwd = mkdtempSync(path.join(tmpdir(), "goal-tool-history-"));
try {
	const model = {id: "fixture", provider: "fixture", api: "openai-responses"};
	const goal = {id: "one", objective: "Check fixture", status: "active", createdAt: "2026-01-01T00:00:00Z", usage: {tokensUsed: 0, activeSeconds: 0}};
	let executions = 0, finalized = 0, disposals = 0;
	const requests = [];
	const declaration = {name: "read", description: "Read fixture", parameters: {type: "object", properties: {}}};
	const tool = {...declaration, label: "Read", execute: async () => { executions++; return {content: [{type: "text", text: "read"}], details: {}}; }};
	const prompt = "Check fixture.";
	const agent = new Agent({
		initialState: {tools: [tool], model, thinkingLevel: "off", messages: [{
			role: "system", content: "", sections: {instructions: prompt}, toolsAdded: [declaration], timestamp: 1,
		}]},
		transformContext: async messages => messages,
		afterToolCall: async () => { finalized++; },
		streamFn: async (_model, context) => {
			requests.push(structuredClone(context));
			assert.ok(requests.length <= 2);
			const first = requests.length === 1;
			const content = first ? ["one", "two"].map(id => ({type: "toolCall", id, name: "read", arguments: {}}))
				: [{type: "text", text: "<approved/>"}];
			const message = {role: "assistant", api: model.api, provider: model.provider, model: model.id, content,
				stopReason: first ? "length" : "stop", timestamp: Date.now(), usage: {input: 7, output: 3}};
			return {result: async () => message, async *[Symbol.asyncIterator]() { yield {type: "done", message}; }};
		},
	});
	const session = {agent, model, thinkingLevel: "off", systemPrompt: prompt, getActiveToolNames: () => ["read"],
		bindExtensions: async () => {}, subscribe: cb => agent.subscribe(cb), dispose() { disposals++; },
		prompt: text => agent.prompt({role: "user", content: [{type: "text", text}], timestamp: Date.now()}),
	};
	const result = await runGoalCompletionAuditor({ctx: {cwd, model}, goal, detailedSummary: "fixture",
		settings: {auditorProjectResources: true}, createSession: async () => ({session})});
	assert.equal(result.approved, true, result.error ?? result.output);
	assert.equal(disposals, 1);
	assert.equal(requests.length, 2);
	assert.equal(executions, 0);
	assert.equal(finalized, 0);
	const errors = requests[1].messages.filter(m => m.role === "toolResult");
	assert.deepEqual(errors.map(m => [m.toolCallId, m.toolName, m.isError]), [["one", "read", true], ["two", "read", true]]);
	for (const error of errors) assert.match(error.content[0].text, /output token limit/);
	assert.equal(result.tokens, 20);
} finally { rmSync(cwd, {recursive: true, force: true}); }
