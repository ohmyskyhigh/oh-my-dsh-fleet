// Subagent dispatch surface: reserved child identity, caller delivery, explicit route, and
// observation anchored on the inbox message id (spawn's first message carries no rpcId).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDshAdapter } from '../src/fleet-dsh-adapter.js';

function host({ parent = { id: 'root-1' }, log } = {}) {
  const calls = [];
  const ctx = {
    agents: { get: id => (parent && parent.id === id ? parent : undefined) },
    get: name => (name === 'subagents' ? {
      startActivation: async spec => { calls.push(spec); return { childId: spec.childId ?? 'generated', messageId: 'm-1', name: spec.name ?? 'agent-1' }; },
    } : undefined),
    sessionQuery: { readSession: async () => log },
  };
  return { adapter: createDshAdapter(ctx), calls };
}

const completedLog = {
  inheritedEventCount: 0,
  events: [
    { seq: 1, time: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, time: 2, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 3, time: 3, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm-1', source: { kind: 'user' } }] } },
    { seq: 4, time: 4, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { seq: 5, time: 5, type: 'user/message', data: { id: 'm-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'do the node' }] } },
    { seq: 6, time: 6, type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'a-1', content: [{ type: 'text', text: 'done' }] } } },
    { seq: 7, time: 7, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ],
};

test('spawnChild reserves the child id and dispatches through the live Main Agent with caller delivery', async () => {
  const { adapter, calls } = host();
  const result = await adapter.spawnChild({ parentSessionId: 'root-1', childId: 'child-9', prompt: 'task', label: 'node-a', agentOptions: { provider: 'p', model: 'm', reasoningEffort: 'high' } });
  assert.equal(result.sessionId, 'child-9');
  assert.equal(result.messageId, 'm-1');
  assert.deepEqual(calls[0].prompt, [{ type: 'text', text: 'task' }]);
  assert.deepEqual(calls.map(c => ({ provider: c.provider, childId: c.childId, label: c.label, delivery: c.delivery, parent: c.parent.id, agentOptions: c.agentOptions })), [
    { provider: 'spawn', childId: 'child-9', label: 'node-a', delivery: 'caller', parent: 'root-1', agentOptions: { provider: 'p', model: 'm', reasoningEffort: 'high' } },
  ]);
});

test('Main Agent recovery requires the reserved root in its original Workspace', async () => {
  const workspace = { sessionIds: ['reserved'] }, archivedSessionIds = [];
  const session = { id: 'reserved' };
  const adapter = createDshAdapter({
    workspaceRegistry: { get: id => id === 'original' ? workspace : undefined, archivedSessionIds },
    sessionQuery: { readSession: async () => ({ session }) },
  });
  const input = { workspaceId: 'original', sessionId: 'reserved' };
  assert.equal(await adapter.recoverMainSession(input), true);
  assert.equal(await adapter.recoverMainSession({ ...input, workspaceId: 'other' }), false);
  session.parentSession = 'other-root';
  assert.equal(await adapter.recoverMainSession(input), false);
  delete session.parentSession;
  archivedSessionIds.push('reserved');
  assert.equal(await adapter.recoverMainSession(input), false);
});

test('child ownership uses the DSH session snapshot header and exact parent', async () => {
  const { adapter } = host({ log: { session: { id: 'child-9', origin: 'subagent', parentSession: 'root-1' }, events: [] } });
  assert.equal(await adapter.childBelongsTo({ sessionId: 'child-9', parentSessionId: 'root-1' }), true);
  assert.equal(await adapter.childBelongsTo({ sessionId: 'child-9', parentSessionId: 'other-root' }), false);
  assert.equal(await adapter.childBelongsTo({ sessionId: 'other-child', parentSessionId: 'root-1' }), false);
});

test('review answers require a matching Host question and a recorded non-skipped choice', async () => {
  const questionId = 'fleet-review-version';
  const argumentsText = JSON.stringify({ questions: [{ id: questionId, options: [{ label: 'Approve' }, { label: 'Return for rework' }] }] });
  const content = answers => [{ type: 'text', text: JSON.stringify({ answers }) }];
  const ask = { type: 'tool/call', data: { name: 'ask_user_question', callId: 'ask-1', arguments: argumentsText } };
  const reply = selected => ({ type: 'tool/result', data: { message: { toolCallId: 'ask-1', content: content([{ id: questionId, selected }]) } } });
  const log = { inheritedEventCount: 0, events: [ask, reply([])] };
  const { adapter } = host({ log });
  const request = { sessionId: 'root-1', questionId };
  assert.equal(await adapter.readHumanReviewAnswer(request), null);
  log.events = [reply(['Approve'])];
  assert.equal(await adapter.readHumanReviewAnswer(request), null);
  log.events = [ask, reply(['Approve'])];
  assert.deepEqual(await adapter.readHumanReviewAnswer(request), { callId: 'ask-1', answer: 'Approve' });
  log.events = [ask, { type: 'user/message', data: { source: { kind: 'user-question-reply', callId: 'ask-1', outcome: 'answered' }, content: content([{ id: questionId, selected: ['Return for rework'] }]) } }];
  assert.deepEqual(await adapter.readHumanReviewAnswer(request), { callId: 'ask-1', answer: 'Return for rework' });
  log.events = [{ type: 'tool/ptc-dispatch', data: { name: 'ask_user_question', callId: 'outer', subCallId: 'ask-ptc', arguments: JSON.parse(argumentsText), content: content([{ id: questionId, selected: ['Approve'] }]) } }];
  assert.deepEqual(await adapter.readHumanReviewAnswer(request), { callId: 'ask-ptc', answer: 'Approve' });
});

test('child steering uses the native subagent continuation API', async () => {
  const calls = [];
  const adapter = createDshAdapter({
    sessionQuery: { readSession: async () => ({ events: [], inheritedEventCount: 0 }) },
    get: name => name === 'subagents' ? { prompt: async (request, signal) => { calls.push({ request, signal }); return { messageId: 'child-message' }; } } : undefined,
    sessionController: { prompt: () => { throw new Error('ordinary prompt must not be used'); } },
  });
  const receipt = await adapter.message({ sessionId: 'child-9', requestId: 'request-9', text: 'continue', subagent: true });
  assert.equal(receipt.messageId, 'child-message');
  assert.deepEqual(calls[0].request, { childSessionId: 'child-9', requestId: 'request-9', content: [{ type: 'text', text: 'continue' }], delivery: 'steer' });
  assert(calls[0].signal instanceof AbortSignal);
});

test('Main Agent progress uses a valid queued Session prompt', async () => {
  let request;
  const adapter = createDshAdapter({ sessionController: { prompt: async value => { request = value; return { accepted: true }; } } });
  await adapter.promptMain({ sessionId: 'main-1', text: 'progress' });
  assert.equal(request.sessionId, 'main-1');
  assert.equal(request.mode, 'queue');
  assert.match(request.requestId, /^fleet-report-/);
  assert.deepEqual(request.content, [{ type: 'text', text: 'progress' }]);
});

test('child interrupt acknowledgement is not reported as a completed stop', async () => {
  const ids = [];
  const adapter = createDshAdapter({ get: name => name === 'subagents' ? { interruptByUser: id => { ids.push(id); return { accepted: true }; } } : undefined });
  assert.deepEqual(await adapter.cancel({ sessionId: 'child-9', subagent: true }), { stopped: false, accepted: true });
  assert.deepEqual(ids, ['child-9']);
});

test('spawnChild refuses to invent a parent when the Main Agent is not live', async () => {
  const { adapter } = host({ parent: null });
  await assert.rejects(adapter.spawnChild({ parentSessionId: 'root-1', prompt: 'task', label: 'node-a' }), error => error.code === 'agent-unavailable');
});

test('inspect observes a spawn child through its inbox message id without an rpcId', async () => {
  const { adapter } = host({ log: completedLog });
  const observed = await adapter.inspect({ sessionId: 'child-9', requestId: 'fleet-attempt-1', messageId: 'm-1', progressAnchor: 'fleet-attempt-1', progressMessageId: 'm-1' });
  assert(observed.progress.some(item => item.status === 'running'));
  assert.equal(observed.status, 'completed');
  assert.equal(observed.output.finalText, 'done');
  // Without the anchor the same log proves nothing about this request.
  const unanchored = await adapter.inspect({ sessionId: 'child-9', requestId: 'fleet-attempt-1' });
  assert.equal(unanchored.status, 'unknown');
});