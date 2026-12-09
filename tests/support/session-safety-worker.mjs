/** Real SDK regression worker; launched without the unit-test SDK adapters. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentSessionRuntime, createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import goalExtension from './eager-goal-extension.ts';
import { createGoal, goalFocusDetails } from '../../extensions/goal-record.ts';
import { writeActiveGoalFile, parseGoalFile } from '../../extensions/storage/goal-files.ts';
import { trustVerifyCommand } from '../../extensions/goal-verify-command.ts';

const mode = process.argv[2];
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-session-sdk-'));
const cwd = path.join(work, 'project');
fs.mkdirSync(cwd);
process.env.PI_GOAL_GLOBAL_SETTINGS_FILE = path.join(work, 'absent-global.json');
const calls = [];
let session;
let core;
let settled = false;
const transcript = [];
const child = mode.startsWith('child-');
const history = mode.startsWith('history-');
const staleReload = mode === 'stale-reload';
const verifyReload = mode === 'verify-reload';
const taskReload = mode === 'task-reload';
const questionnaireReload = mode === 'questionnaire-reload';
const proposalReload = mode === 'proposal-reload';
const draftReload = questionnaireReload || proposalReload;
const dialogReload = taskReload || draftReload;
let selection, releaseSelection;
let auditCalls = 0;
const queuedPaused = mode === 'queued-chat-after-pause';
const queuedOwner = queuedPaused || mode === 'queued-follow-up';
const followUpText = queuedPaused ? 'Answer an ordinary chat question.' : 'Work on the second goal.';
const firstRequest = Promise.withResolvers(), finishFirst = Promise.withResolvers();
const failedSplit = mode === 'failed-split-compact';
const lockedCompaction = mode === 'legacy-compact-locked';
const openCompaction = mode === 'legacy-compact-open';
const legacyCompaction = lockedCompaction || openCompaction;
let legacyText, legacyFile;
const dispatchOwners = [];
const preCompact = mode === 'pre-run-compact' || failedSplit || legacyCompaction;
const compactFailures = [];
const repeatCompact = mode === 'repeat-compact';
const publishedReload = mode === 'published-compact-reload', publishedQuit = mode === 'published-compact-quit';
const publishedRetirement = publishedReload || publishedQuit;
let disposed = false, disposedSessionFile;
const published = Promise.withResolvers(), resumeHook = Promise.withResolvers(), delivered = Promise.withResolvers();
let focusAfterReload;
const autoCompact = mode === 'auto-compact' || preCompact || repeatCompact || publishedRetirement;
let summaryRequestCount = 0;
const compactResponses = [];
const compactOrder = [];
let reloaded = false, reloadRefusedDuringSettlement = false, abortedForReload = false;
const extensionErrors = [];
const api = mode === 'history-responses' ? 'openai-responses' : 'openai-completions';
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const server = http.createServer(async (req, res) => {
	let body = '';
	for await (const chunk of req) body += chunk;
	const payload = JSON.parse(body);
	calls.push(payload);
	if (openCompaction) dispatchOwners.push(JSON.parse(fs.readFileSync(legacyFile, 'utf8')).createdAt);
	if (child) await delay(100);
	if (failedSplit && !payload.tools?.some(tool => tool.function?.name === 'get_goal') && summaryRequestCount === 1) {
		res.writeHead(400, {'content-type': 'application/json'});
		res.end(JSON.stringify({error: {message: 'Fixture: second summary unavailable', type: 'invalid_request_error'}}));
		return;
	}
	res.writeHead(200, { 'content-type': 'text/event-stream' });
	if (api === 'openai-responses') {
		const emit = event => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		const item = { id: 'msg_fixture', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Assignment finished.', annotations: [] }] };
		emit({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } });
		emit({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Assignment finished.' });
		emit({ type: 'response.output_item.done', output_index: 0, item });
		emit({ type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } } });
		res.end();
		return;
	}
	const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'fixture-response', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
	if (queuedOwner) {
		const first = calls.length === 1;
		if (first) {
			firstRequest.resolve();
			await finishFirst.promise;
		}
		send({role: 'assistant', content: first ? 'First goal response.' : 'Second goal response.'});
		send({}, 'stop');
		const prompt_tokens = first ? 10 : 20, completion_tokens = 3;
		res.write(`data: ${JSON.stringify({id: 'fixture-response', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [], usage: {prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens}})}\n\n`);
	} else if (autoCompact) {
		const parent = payload.tools?.some(tool => tool.function?.name === 'get_goal') === true;
		const filler = repeatCompact && parent && payload.messages.at(-1)?.content === 'Record intermediate work.';
		const summary = 'Summary of earlier messages.';
		send({role: 'assistant', content: filler ? 'Intermediate work. '.repeat(40) : parent ? 'Parent response.' : summary});
		send({}, 'stop');
		const prompt_tokens = parent ? (preCompact || filler ? 10 : 195000) : 11 + (repeatCompact ? summaryRequestCount : 0), completion_tokens = parent ? 3 : 6;
		if (!parent) summaryRequestCount++;
		compactResponses.push({kind: parent ? 'parent' : 'summary', tokens: prompt_tokens + completion_tokens});
		res.write(`data: ${JSON.stringify({id: 'fixture-response', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [], usage: {prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens}})}\n\n`);
	} else if (dialogReload && calls.length === 1) {
		const [name, args] = taskReload ? ['set_goal_tasks', {tasks: [{id: 'pending', title: 'Unconfirmed task'}]}]
			: questionnaireReload ? ['goal_questionnaire', {questions: [{question: 'Which draft choice?', options: ['First', 'Second'], allow_custom: false}]}]
			: ['propose_goal_draft', {objective: 'Unconfirmed replacement objective.'}];
		send({role: 'assistant', tool_calls: [{index: 0, id: 'dialog', type: 'function', function: {name, arguments: JSON.stringify(args)}}]});
		send({}, 'tool_calls');
	} else if (!child && !history && calls.length === 1) {
		send({ role: 'assistant', tool_calls: [
			{ index: 0, id: 'call_info', type: 'function', function: { name: 'get_goal', arguments: '{}' } },
			{ index: 1, id: 'call_complete', type: 'function', function: { name: 'update_goal', arguments: '{"status":"complete"}' } },
		] });
		send({}, 'tool_calls');
	} else {
		send({ role: 'assistant', content: 'Assignment finished.' });
		send({}, 'stop');
	}
	if (staleReload || ((verifyReload || dialogReload) && calls.length === 1)) {
		res.write(`data: ${JSON.stringify({id: 'fixture-response', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [], usage: {prompt_tokens: 10, completion_tokens: 3, total_tokens: 13}})}\n\n`);
	}
	res.end('data: [DONE]\n\n');
});

function snapshot(dir) {
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir, { recursive: true }).sort().filter(name => fs.statSync(path.join(dir, name)).isFile()).map(name => [name, fs.readFileSync(path.join(dir, name)).toString('base64')]);
}

function assertPaired(payload) {
	if (payload.messages) {
		let pending = new Set();
		for (const message of payload.messages) {
			if (message.role === 'tool') {
				assert.ok(pending.delete(message.tool_call_id), `unpaired/duplicate tool result ${message.tool_call_id}`);
				assert.notEqual(message.content, 'No result provided');
			} else {
				assert.equal(pending.size, 0, 'non-tool message interrupts pending results');
				pending = new Set(message.tool_calls?.map(call => call.id) ?? []);
			}
		}
		assert.equal(pending.size, 0);
	} else {
		const ids = payload.input.filter(item => item.type === 'function_call').map(item => item.call_id);
		const outputs = payload.input.filter(item => item.type === 'function_call_output');
		assert.equal(outputs.length, ids.length);
		assert.equal(new Set(outputs.map(item => item.call_id)).size, outputs.length);
		assert.ok(outputs.every(item => ids.includes(item.call_id) && item.output !== 'No result provided'));
	}
	assert.ok(!JSON.stringify(payload).includes('AUDIT DISPLAY ONLY'));
}

try {
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	let manager = SessionManager.create(cwd, path.join(work, 'sessions'));
	let goal, other;
	if (!history) {
		goal = createGoal({ objective: 'Finish the delegated assignment with tested evidence.', autoContinue: child, sisyphus: false });
		if (mode === 'skip') goal.skipAuditor = true;
		if (verifyReload) {
			process.env.PI_CODING_AGENT_DIR = path.join(work, 'private-agent');
			goal.verificationContract = 'Verify command: `node verify.cjs && echo verified`';
			fs.writeFileSync(path.join(cwd, 'verify.cjs'), "const fs = require('node:fs'); fs.writeFileSync('ready.tmp', String(process.pid)); fs.renameSync('ready.tmp', 'ready'); setTimeout(() => process.exit(2), 10000);");
			trustVerifyCommand(cwd, goal.verificationContract);
		}
		goal = writeActiveGoalFile({ cwd }, goal);
		if (legacyCompaction) {
			legacyFile = path.join(cwd, goal.activePath);
			legacyText = JSON.stringify({...goal, createdAt: undefined});
			fs.writeFileSync(legacyFile, legacyText);
		}
		if (mode !== 'child-fresh') manager.appendCustomEntry('pi-goal-focus', goalFocusDetails(goal.id, 'created'));
	}
	if (draftReload) manager.appendCustomEntry('pi-goal-draft', {version: 1, mode: 'tweak', seed: 'Test draft reload.', targetGoalId: goal.id, startedAt: goal.createdAt, auditorEnabled: true});
	if (history || (child && mode !== 'child-fresh')) {
		manager.appendMessage({ role: 'user', content: [{ type: 'text', text: 'Inherited assignment context' }], timestamp: 1 });
		manager.appendMessage({ role: 'assistant', provider: 'fixture', api, model: 'fixture', content: [
			{ type: 'toolCall', id: 'call_info', name: 'get_goal', arguments: {} },
			{ type: 'toolCall', id: 'call_complete', name: 'update_goal', arguments: { status: 'complete' } },
		], usage, stopReason: 'toolUse', timestamp: 2 });
		manager.appendCustomMessageEntry('pi-goal-audit-event', 'AUDIT DISPLAY ONLY', true, { phase: 'started' });
		for (const [id, name] of [['call_info', 'get_goal'], ['call_complete', 'update_goal']]) manager.appendMessage({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text: `actual result ${id}` }], isError: false, timestamp: 3 });
		manager.appendCustomMessageEntry('other-extension', 'UNRELATED DISPLAY PRESERVED', true, {});
		if (child) manager.appendCustomMessageEntry('pi-goal-event', `<pi_goal_continuation goal_id="${goal.id}" kind="checkpoint" v="2"/>`, false, { version: 2, kind: 'checkpoint', goalId: goal.id });
		if (mode === 'child-fork' || mode === 'child-nested') {
			const fork = manager.createBranchedSession(manager.getLeafId());
			assert.ok(fork);
			manager = SessionManager.open(fork);
		} else if (mode === 'child-resume') manager = SessionManager.open(manager.getSessionFile());
	}
	if (autoCompact) {
		other = writeActiveGoalFile({cwd}, createGoal({objective: 'Separate goal selected during compaction.', autoContinue: false, sisyphus: false}));
		for (let i = 0; i < 3; i++) {
			manager.appendMessage({role: 'user', content: [{type: 'text', text: 'Earlier work ' + i}], timestamp: i * 2 + 1});
			const priorUsage = preCompact && i === 2 ? {...usage, input: 195000, totalTokens: 195000} : usage;
			manager.appendMessage({role: 'assistant', provider: 'fixture', api, model: 'fixture', content: [{type: 'text', text: 'Prior response. '.repeat(20)}], usage: priorUsage, stopReason: 'stop', timestamp: i * 2 + 2});
		}
	}
	if (queuedOwner) other = writeActiveGoalFile({cwd}, createGoal({objective: 'Account for the queued request separately.', autoContinue: false, sisyphus: false}));
	const beforeFiles = snapshot(path.join(cwd, '.pi'));
	const beforeEntries = manager.getEntries().filter(e => e.type === 'custom' && e.customType?.startsWith('pi-goal'));
	const runtime = await ModelRuntime.create({ authPath: path.join(work, 'auth.json'), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
	runtime.registerProvider('fixture', { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api, apiKey: 'fixture-only', models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 512 }] });
	const loader = new DefaultResourceLoader({ cwd, agentDir: work, noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true, extensionFactories: [pi => {
		// Reload from an earlier handler after Pi has captured the settlement
		// context. The remaining old handlers receive a genuinely stale ctx.
		if (staleReload) pi.on('agent_settled', async () => {
			if (reloaded) return;
			reloaded = true;
			try { await session.reload(); }
			catch (error) {
				assert.match(String(error), /Wait for the current response to finish before reloading/);
				reloadRefusedDuringSettlement = true;
			}
		});
		if (publishedRetirement) pi.on('session_compact', async event => {
			published.resolve(event.compactionEntry.id);
			await resumeHook.promise;
		});
		goalExtension(pi, { runCompletionAuditor: async () => {
			auditCalls++;
			assert.equal(transcript.length, 0, 'audit messages must wait for the completion tool result');
			if (mode === 'explicit-interrupt') core.view.abortAudit();
			if (mode === 'explicit-interrupt' || mode === 'auditor-abort') {
				return { approved: false, disapproved: false, output: '', error: 'Auditor aborted.' };
			}
			return { approved: mode === 'approve', disapproved: mode === 'reject', output: mode === 'approve' ? 'Evidence verified\n<approved/>' : 'More evidence needed\n<disapproved/>', ...(mode === 'error' ? { error: 'Fixture auditor error' } : {}) };
		} });
		core = pi._goalCore;
		if (publishedRetirement) pi.on('session_compact', event => { delivered.resolve(event.compactionEntry.id); });
		if (failedSplit) pi.on('session_compact_failed', event => { compactFailures.push(event.reason); });
		if (autoCompact) pi.on('turn_start', () => { compactOrder.push('turn'); });
		if (autoCompact) pi.on('session_before_compact', (event, ctx) => {
			compactOrder.push('compact');
			assert.equal(event.reason, 'threshold');
			if (!lockedCompaction) core.focus.setFocus(other.id, ctx, 'selected');
		});
		pi.on('agent_settled', () => { settled = true; });
	}] });
	await loader.reload();
	const compaction = autoCompact ? {enabled: true, reserveTokens: 16384, keepRecentTokens: 16} : {enabled: false};
	({ session } = await createAgentSession({ cwd, agentDir: work, modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), thinkingLevel: 'off', resourceLoader: loader, sessionManager: manager, settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction }) }));
	session.subscribe(event => {
		if (event.type === 'message_end' && event.message.role === 'custom' && event.message.customType === 'pi-goal-audit-event') {
			assert.equal(session.isIdle, true, 'audit transcript is emitted only while idle');
			transcript.push(event.message);
		}
	});
	await session.bindExtensions(dialogReload ? {mode: 'rpc', uiContext: {...session.extensionRunner.uiContext, custom: undefined,
		select(title, choices, options) {
			selection = {title, choices, signal: options?.signal};
			return new Promise(resolve => {
				releaseSelection = resolve;
				selection.signal?.addEventListener('abort', () => resolve(undefined), {once: true});
			});
		},
	}} : {});
	const originalRunner = session.extensionRunner;
	originalRunner.onError(error => extensionErrors.push(error));
	// Long user messages place the retained boundary at the start of each test turn.
	const repeatedPrompt = 'Continue this accounting test from the previous step. '.repeat(4);
	const pending = legacyCompaction ? (async () => {
		const file = path.join(cwd, goal.activePath);
		assert.equal(core.state.goal?.id, goal.id);
		assert.equal(fs.readFileSync(file, 'utf8'), legacyText);
		if (openCompaction) {
			const shown = core.state.goal.createdAt;
			assert.ok(shown);
			await session._runAutoCompaction('threshold', false);
			assert.deepEqual(dispatchOwners, [shown, shown], 'each summary request saw the displayed identity on disk');
			assert.deepEqual(compactResponses, [{kind: 'summary', tokens: 17}, {kind: 'summary', tokens: 17}]);
			const entries = manager.getEntries().filter(e => e.type === 'compaction');
			assert.equal(entries.length, 1);
			assert.deepEqual([entries[0].usage.input, entries[0].usage.output], [22, 12]);
			assert.equal(core.state.focusedGoalId, other.id);
			await session.reload();
			const disk = parseGoalFile(file);
			assert.equal(disk.id, goal.id);
			assert.equal(disk.createdAt, shown);
			assert.equal(disk.usage.tokensUsed, 34, 'one saved summary billed to its original owner');
			assert.equal(parseGoalFile(path.join(cwd, other.activePath)).usage.tokensUsed, 0);
			return;
		}
		const {acquireGoalLock} = await import('../../extensions/storage/goal-lock.ts');
		const lock = acquireGoalLock({cwd}, goal.id);
		try {
			// Drive the SDK threshold path without passing through ordinary prompt admission.
			await session._runAutoCompaction('threshold', false);
			assert.equal(calls.length, 0, 'locked legacy goal must not dispatch a summary request');
			assert.equal(fs.readFileSync(file, 'utf8'), legacyText);
			assert.equal(manager.getEntries().some(entry => entry.type === 'compaction'), false);
		} finally { lock.release(); }
	})() : session.prompt(child ? 'Complete only this delegated assignment.' : repeatCompact ? repeatedPrompt : 'Complete the goal.');
	if (queuedOwner) {
		await firstRequest.promise;
		try {
			assert.equal(core.state.focusedGoalId, goal.id);
			if (queuedPaused) {
				assert.equal(core.pauseActiveGoal(core.sessionOwner.ctx), true);
				assert.equal(parseGoalFile(path.join(cwd, goal.activePath)).status, 'paused');
			} else {
				core.focus.setFocus(other.id, core.sessionOwner.ctx, 'selected');
				assert.equal(core.state.focusedGoalId, other.id);
			}
			await session.prompt(followUpText, {streamingBehavior: 'followUp'});
		} finally { finishFirst.resolve(); }
	}
	if (dialogReload) {
		for (let i = 0; !selection && i < 300; i++) await delay(10);
		assert.match(selection?.title ?? '', taskReload ? /Unconfirmed task/ : questionnaireReload ? /Which draft choice/ : /Completion auditor/);
		assert.equal(selection.signal?.aborted, false);
		try { await session.reload(); }
		catch (error) {
			assert.match(String(error), /Wait for the current response to finish before reloading/);
			assert.equal(session.extensionRunner, originalRunner, 'refusal must not replace the runner');
			abortedForReload = true;
			await session.abort();
			await pending;
			await session.reload();
		}
		assert.notEqual(session.extensionRunner, originalRunner);
		assert.equal(selection.signal.aborted, true, 'retirement must cancel the outstanding selection without a host answer');
	}
	if (verifyReload) {
		const ready = path.join(cwd, 'ready');
		for (let i = 0; !fs.existsSync(ready) && i < 300; i++) await delay(10);
		assert.ok(fs.existsSync(ready), 'SDK tool started trusted verifier');
		const pid = Number(fs.readFileSync(ready, 'utf8'));
		assert.ok(Number.isSafeInteger(pid) && pid > 1, 'ready must identify the verifier child');
		const start = performance.now();
		try { await session.reload(); }
		catch (error) {
			assert.match(String(error), /Wait for the current response to finish before reloading/);
			assert.equal(session.extensionRunner, originalRunner);
			abortedForReload = true;
			await session.abort();
			await pending;
			await session.reload();
		}
		assert.ok(performance.now() - start < 5000, 'retirement settled before verifier fallback exit');
		assert.notEqual(session.extensionRunner, originalRunner);
		assert.throws(() => process.kill(pid, 0), {code: 'ESRCH'}, 'verifier gone when reload returns');
		assert.equal(parseGoalFile(path.join(cwd, goal.activePath)).usage.tokensUsed, 13);
	}
	if (publishedRetirement) {
		try {
			const id = await published.promise;
			const entry = manager.getEntry(id);
			assert.equal(entry?.type, 'compaction', 'SDK already published this receipt');
			assert.deepEqual([entry.usage.input, entry.usage.output], [11, 6]);
			assert.equal(core.state.focusedGoalId, other.id);
			if (publishedQuit) {
				disposedSessionFile = manager.getSessionFile();
				assert.ok(disposedSessionFile, 'quit fixture must have a durable session file');
				const host = new AgentSessionRuntime(session, {cwd, agentDir: work, modelRuntime: runtime}, () => { throw new Error('unexpected session replacement'); });
				let quitDone = false;
				const disposing = host.dispose().then(() => {quitDone = true;});
				if (typeof runtime.settleCredentialWrites === 'function') {
					// Pi 1.8 waits for a running hook before emitting shutdown.
					await delay(20);
					assert.equal(quitDone, false, 'quit must wait for the in-flight hook');
					resumeHook.resolve();
				}
				// Pi 1.4 still must retire before that hook is released.
				await disposing;
				disposed = true;
				assert.equal(core.sessionOwner, null, 'quit retired goal owner');
			} else {
				try { await session.reload(); }
				catch (error) {
					assert.match(String(error), /Wait for (the current response|compaction) to finish before reloading/);
					assert.equal(session.extensionRunner, originalRunner);
					resumeHook.resolve();
					await pending;
					await session.reload();
				}
			}
			if (publishedReload) assert.notEqual(session.extensionRunner, originalRunner);
			focusAfterReload = core.state.focusedGoalId;
			assert.equal(parseGoalFile(path.join(cwd, goal.activePath)).usage.tokensUsed, 195020, 'published receipt must be billed before retirement');
			assert.equal(parseGoalFile(path.join(cwd, other.activePath)).usage.tokensUsed, 0);
		} finally { resumeHook.resolve(); }
	}
	await pending;
	if (!legacyCompaction && !verifyReload && !dialogReload && !publishedRetirement) assert.ok(settled);
	if (queuedOwner) {
		assert.deepEqual(extensionErrors, []);
		assert.equal(calls.length, 2);
		const hasFollowUp = request => request.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes(followUpText));
		assert.deepEqual(calls.map(hasFollowUp), [false, true], 'queued user text first appears in second provider request');
		await session.reload();
		assert.deepEqual([goal, other].map(g => parseGoalFile(path.join(cwd, g.activePath)).usage.tokensUsed), [13, queuedPaused ? 0 : 23],
			'charge each user request to its own goal');
	} else if (legacyCompaction) {
		assert.deepEqual(extensionErrors, []);
	} else if (repeatCompact) {
		await session.prompt('Record intermediate work.');
		await session.prompt(repeatedPrompt);
		assert.deepEqual(extensionErrors, []);
		assert.deepEqual(compactOrder, ['turn', 'compact', 'turn', 'turn', 'compact']);
		const entries = manager.getBranch().filter(e => e.type === 'compaction');
		assert.equal(entries.length, 2);
		assert.notEqual(entries[0].id, entries[1].id);
		assert.equal(entries[0].summary, entries[1].summary);
		assert.deepEqual(entries.map(e => [e.usage?.input, e.usage?.output]), [[11, 6], [12, 6]]);
		await session.reload();
		assert.deepEqual(compactResponses.map(r => r.kind), ['parent', 'summary', 'parent', 'parent', 'summary']);
		const total = responses => responses.reduce((n, r) => n + r.tokens, 0);
		const details = JSON.stringify(compactResponses);
		assert.equal(parseGoalFile(path.join(cwd, goal.activePath)).usage.tokensUsed, total(compactResponses.slice(0, 2)), 'first goal: ' + details);
		assert.equal(parseGoalFile(path.join(cwd, other.activePath)).usage.tokensUsed, total(compactResponses.slice(2)), 'second goal: ' + details);
	} else if (failedSplit) {
		assert.deepEqual(compactFailures, ['threshold'], 'SDK delivered a failed automatic compaction');
		assert.deepEqual(compactResponses.filter(r => r.kind === 'summary'), [{kind: 'summary', tokens: 17}]);
		assert.equal(manager.getEntries().filter(e => e.type === 'compaction').length, 0, 'no published receipt');
		await session.reload();
		const counted = parseGoalFile(path.join(cwd, goal.activePath)).usage.tokensUsed;
		assert.ok(counted === 0 || counted === 17, 'unpublished usage may be missing, never estimated or counted twice');
		assert.equal(parseGoalFile(path.join(cwd, other.activePath)).usage.tokensUsed,
			compactResponses.filter(r => r.kind === 'parent').reduce((sum, r) => sum + r.tokens, 0), 'summary usage must not move with focus');
	} else if (autoCompact) {
		assert.deepEqual(extensionErrors, []);
		const roles = calls.map(call => call.tools?.some(tool => tool.function?.name === 'get_goal') ? 'parent' : 'summary');
		assert.deepEqual(roles, preCompact ? ['summary', 'summary', 'parent'] : ['parent', 'summary']);
		const summaryCalls = roles.filter(role => role === 'summary').length;
		const persistedManager = disposed ? SessionManager.open(disposedSessionFile) : manager;
		const summaries = persistedManager.getEntries().filter(e => e.type === 'compaction');
		assert.deepEqual(summaries.map(e => [e.usage?.input, e.usage?.output]), [[11 * summaryCalls, 6 * summaryCalls]]);
		if (publishedRetirement) {
			assert.equal(await delivered.promise, summaries[0].id, 'outgoing compact callback finished before final accounting checks');
			assert.equal(core.state.focusedGoalId, focusAfterReload, 'late callback must not change replacement focus');
		} else assert.equal(core.state.focusedGoalId, other.id);
		if (!publishedRetirement) await session.reload();
		assert.deepEqual(compactOrder, preCompact ? ['compact', 'turn'] : ['turn', 'compact']);
		assert.equal(parseGoalFile(path.join(cwd, goal.activePath)).usage.tokensUsed, (preCompact ? 0 : 195003) + 17 * summaryCalls, 'summary belongs to goal focused before compaction');
		assert.equal(parseGoalFile(path.join(cwd, other.activePath)).usage.tokensUsed, preCompact ? 13 : 0, 'parent belongs to goal focused at turn start');
	} else if (dialogReload || verifyReload) {
		if (dialogReload) assert.equal(parseGoalFile(path.join(cwd, goal.activePath)).taskList, undefined);
		if (draftReload) {
			assert.equal(parseGoalFile(path.join(cwd, goal.activePath)).objective, goal.objective);
			assert.deepEqual(manager.getEntries().filter(e => e.type === 'custom' && e.customType === 'pi-goal-draft'), beforeEntries.filter(e => e.customType === 'pi-goal-draft'));
		}
		assert.equal(auditCalls, 0);
		assert.deepEqual(extensionErrors, []);
		const disk = parseGoalFile(path.join(cwd, goal.activePath));
		assert.equal(disk.status, abortedForReload ? 'paused' : 'active', 'an explicit abort pauses; reload alone does not');
		assert.equal(disk.usage.tokensUsed, 13);
	} else if (staleReload) {
		if (reloadRefusedDuringSettlement) await session.reload();
		assert.equal(reloaded, true);
		assert.notEqual(session.extensionRunner, originalRunner);
		assert.throws(() => originalRunner.createContext().sessionManager, /This extension ctx is stale/);
		assert.deepEqual(extensionErrors, [], 'stale audit settlement must not become an extension error');
		assert.equal(core.state.goal?.status, 'active', 'the rejected audit leaves the goal open, and the replacement session picks it up again');
		const original = parseGoalFile(path.join(cwd, goal.activePath));
		assert.equal(original.status, 'active', 'an unapproved audit cannot archive the goal');
		assert.equal(original.usage.tokensUsed, 26, 'both provider reports survive reload exactly once');
		assert.equal(core.state.goal.id, goal.id, 'restored focus must retain the original identity');
		assert.equal(transcript.length, 0, 'old audit messages cannot enter the replacement session');
		const before = calls.length;
		await session.prompt('Report the resulting state after reload.');
		assert.equal(calls.length, before + 1, 'replacement context remains usable');
	} else if (child) {
		assert.equal(core, undefined);
		assert.equal(calls.length, 1, 'one assignment must produce exactly one request');
		assert.ok(!session.getActiveToolNames().some(name => ['create_goal', 'get_goal', 'update_goal', 'set_goal_tasks', 'update_goal_task'].includes(name)));
		assert.ok(!JSON.stringify(calls).includes('pi_goal_continuation'));
		assert.ok(!JSON.stringify(calls).includes('PI GOAL UNFOCUSED'));
		assert.equal(session.messages.at(-1).content[0].text, 'Assignment finished.');
		assert.deepEqual(snapshot(path.join(cwd, '.pi')), beforeFiles, 'parent goal files/ledger/settings must be byte-identical');
		assert.deepEqual(manager.getEntries().filter(e => e.type === 'custom' && e.customType?.startsWith('pi-goal')), beforeEntries, 'child must not append focus/state entries');
	} else if (history) {
		assert.equal(calls.length, 1);
		assert.ok(JSON.stringify(calls[0]).includes('UNRELATED DISPLAY PRESERVED'));
		assert.equal(session.messages.at(-1).content[0].text, 'Assignment finished.');
	} else {
		const before = calls.length;
		await delay(100);
		assert.equal(calls.length, before, 'audit transcript must not trigger an extra model request');
		const entries = manager.getBranch();
		const resultIndex = entries.findIndex(e => e.type === 'message' && e.message.role === 'toolResult' && e.message.toolCallId === 'call_complete');
		const auditIndex = entries.findIndex(e => e.type === 'custom_message' && e.customType === 'pi-goal-audit-event');
		assert.ok(resultIndex >= 0 && auditIndex > resultIndex, 'audit display entries follow the actual completion result');
		const phases = transcript.map(m => m.details.phase);
		assert.deepEqual(phases, mode === 'skip' ? ['skipped'] : mode === 'explicit-interrupt' ? ['started'] : ['started', mode === 'approve' ? 'approved' : 'rejected']);
		if (mode === 'explicit-interrupt' || mode === 'auditor-abort') {
			assert.equal(core.state.goal?.status, 'active', 'neither interruption nor child failure authorizes completion');
		}
		await session.prompt('Report the resulting state.');
		assert.equal(calls.length, before + 1);
	}
	for (const payload of calls) assertPaired(payload);
	console.log(JSON.stringify({ mode, passed: true, requests: calls.length, auditMessages: transcript.length }));
} finally {
	releaseSelection?.(undefined);
	if (session && !disposed) { await session.abort(); session.dispose(); }
	core?.view.stopAuditAnimation();
	core?.view.clearAuditResult();
	core?.clearContinuationState();
	server.closeAllConnections();
	await new Promise(resolve => server.close(resolve));
	fs.rmSync(work, { recursive: true, force: true });
}
