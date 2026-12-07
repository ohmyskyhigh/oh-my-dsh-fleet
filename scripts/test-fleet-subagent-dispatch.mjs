// Service dispatch through DSH Sub Agents: one Main Agent per frozen configuration,
// reserved child identity attached before startActivation, and completion settled by message id.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import path from 'node:path';
import { FleetService } from '../src/fleet-service.js';
import { normalizePlan } from '../src/fleet-model.js';

const plan = () => normalizePlan({
  goal: 'Ship report',
  deliverables: [],
  agents: { writer: { profile: { instructions: 'write' } } },
  nodes: [{ id: 'a', agentId: 'writer', dependsOn: [], task: { prompt: 'A' } }, { id: 'b', agentId: 'writer', dependsOn: ['a'], task: { prompt: 'B' } }, { id: 'rev', agentId: 'writer', dependsOn: [], task: { prompt: 'R' } }],
  gates: [{ id: 'g', from: ['b'], to: [], reviewer: { kind: 'agent', nodeId: 'rev' }, rework: { maxRounds: 0 }, modelSelection: { provider: 'gate', model: 'reviewer' } }],
});

async function fixture(t, { maxParallel = 2 } = {}) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-subagent-dispatch-'));
  const wsDir = path.join(temp, 'w');
  await fs.mkdir(wsDir, { recursive: true });
  const calls = { create: [], createScopes: [], spawn: [], submit: [], inspect: [], cancel: [], report: [], ensure: [], recover: [] };
  function finishWork(sessionId, child) {
    child.status = 'running';
    void service.submitEvidence({ sessionId, payload: { handoffText: 'Goal: run the node. Work: ran it. Result: done. Checks: complete. Takeover: use this handoff.', ...(state.handoff ? { handoff: state.handoff } : {}), ...(state.artifacts ? { artifacts: state.artifacts } : {}) } })
      .then(() => { child.status = 'completed'; }, error => { child.status = 'failed'; child.error = error.message; });
  }
  const children = new Map();
  const state = { reviewPass: false };
  const adapter = {
    async create(r) { calls.create.push(structuredClone(r)); calls.createScopes.push(service.capabilityScope(r.sessionId)); return { sessionId: r.sessionId }; },
    async spawnChild(r) {
      calls.spawn.push(structuredClone(r));
      const child = { status: 'completed', review: r.label.startsWith('审核') };
      children.set(r.childId, child);
      if (!child.review) { if (state.holdChild) child.status = 'running'; else finishWork(r.childId, child); }
      return { sessionId: r.childId, messageId: `m-${r.childId}` };
    },
    async childBelongsTo({ sessionId, parentSessionId }) { return calls.spawn.some(r => r.childId === sessionId && r.parentSessionId === parentSessionId); },
    async submit(r) {
      calls.submit.push(structuredClone(r));
      const child = children.get(r.sessionId);
      assert.equal(r.subagent, true);
      assert(child);
      if (!child.review) finishWork(r.sessionId, child);
      return { messageId: `m-${r.requestId}` };
    },
    async inspect(r) {
      calls.inspect.push(structuredClone(r));
      const child = children.get(r.sessionId);
      if (!child) return { status: 'running' };
      const text = child.review ? JSON.stringify({ decision: state.reviewPass ? 'passed' : 'returned', evidence: 'checked the boundary' }) : 'done';
      if (child.review) state.onReviewInspect?.();
      return { status: child.status, output: { text, finalText: text } };
    },
    async cancel(r) { calls.cancel.push(structuredClone(r)); if (state.cancelStuck) return { stopped: false, accepted: true }; children.set(r.sessionId, { status: 'stopped' }); return { stopped: true }; },
    async message() { return { messageId: 'x' }; },
    async recover(r) { calls.recover.push(structuredClone(r)); },
    async ensureSession(r) { calls.ensure.push(structuredClone(r)); return { sessionId: r.sessionId, resolved: true }; },
    async readHumanReviewAnswer(r) { return state.reviewAnswer?.questionId === r.questionId ? state.reviewAnswer : null; },
    async promptMain(r) { calls.report.push(structuredClone(r)); if (state.failReviewReport && r.text.includes('waiting for human review')) { state.failReviewReport = false; throw new Error('injected report failure'); } return { messageId: 'r' }; },
    defaultSelection() { return state.defaultRoute ?? { provider: 'host', model: 'default', reasoningEffort: 'medium' }; },
    async modelCatalog() { return { groups: [{ id: 'host', models: [{ id: 'default', reasoning: { efforts: [{ id: 'medium' }] } }] }, { id: 'gate', models: [{ id: 'reviewer', reasoning: { efforts: [{ id: 'medium' }] } }] }] }; },
  };
  const service = await FleetService.open({ rootPath: path.join(temp, 'root'), workspacePaths: { w: wsDir }, adapter, autoStart: false, subagentTopology: true, maxParallel });
  t.after(async () => { await service.close(); const target = path.resolve(temp); assert.equal(path.dirname(target), path.resolve(os.tmpdir())); assert(path.basename(target).startsWith('fleet-subagent-dispatch-')); await fs.rm(target, { recursive: true, force: true }); });
  return { service, calls, children, state, wsDir };
}

test('nodes run as Sub Agents under one Main Agent, with reserved ids and frozen routes', async t => {
  const { service, calls } = await fixture(t);
  await service.saveDraftTicket('w', { id: 't', sessionId: 'origin', plan: plan() });
  await service.human('w', 'human', 'start', ['t']);
  await service.tick();
  for (let i = 0; i < 6; i++) await service.tick();

  // One Main Agent created once and shared by every Sub Agent, including the Gate reviewer.
  assert.equal(calls.create.length, 1);
  assert.match(calls.create[0].title, /执行$/);
  const main = calls.create[0].sessionId;
  assert.deepEqual(new Set(calls.spawn.map(c => c.parentSessionId)), new Set([main]));
  assert.equal(new Set(calls.spawn.map(c => c.childId)).size, calls.spawn.length, 'each dispatch reserves its own child id');
  // Routes are explicit: host default frozen for work Nodes, the Gate override for review,
  // never inherited from the Main Agent.
  assert.deepEqual(calls.spawn.find(c => c.label.startsWith('审核')).agentOptions, { provider: 'gate', model: 'reviewer' });
  assert.deepEqual(calls.spawn.find(c => c.label.startsWith('writer（a）')).agentOptions, { provider: 'host', model: 'default', reasoningEffort: 'medium' });

  const ticket = await service.read('w', 't');
  for (const [nodeId, node] of Object.entries(ticket.execution.nodes)) {
    const attempt = node.attempts.at(-1);
    if (attempt) {
      assert(calls.spawn.some(c => c.childId === attempt.sessionId), `${nodeId} keeps a reserved child identity`);
      assert.equal(attempt.dispatch.requestId, `fleet-${attempt.id}`);
      assert.equal(attempt.dispatch.detail.initialMessageId, `m-${attempt.sessionId}`);
    }
  }
  const child = ticket.execution.nodes.a.attempts.at(-1).sessionId;
  const childHeader = { id: child, origin: 'subagent', parentSession: main };
  assert.equal(service.childSessionOwner(child, childHeader)?.nodeId, 'a');
  assert.equal(service.childSessionOwner(child, { ...childHeader, parentSession: 'other-main' }), null);
  assert.equal(service.childSessionOwner(child, { ...childHeader, id: 'other-child' }), null);
  assert.equal(service.childSessionOwner(child, { ...childHeader, origin: 'ordinary' }), null);
  const reviewer = ticket.execution.gates.g.dispatch.sessionId;
  assert.equal(service.childSessionOwner(reviewer, { ...childHeader, id: reviewer })?.gateId, 'g');
  assert.equal(ticket.execution.mainSession.sessionId, main);
  assert.equal(ticket.execution.mainSession.configRevision, ticket.execution.currentConfigRevision);
  assert.deepEqual(calls.inspect.map(i => i.messageId), calls.spawn.map(c => `m-${c.childId}`), 'settlement is anchored on the inbox message id');
});

test('a returned Gate reuses the worker and reviewer children by default', async t => {
  const { service, calls, state } = await fixture(t);
  await service.saveDraftTicket('w', { id: 't', sessionId: 'origin', plan: normalizePlan({
    goal: 'Ship report', deliverables: [], agents: { writer: { profile: { instructions: 'write' } } },
    nodes: [{ id: 'b', agentId: 'writer', dependsOn: [], task: { prompt: 'B' } }, { id: 'rev', agentId: 'writer', dependsOn: [], task: { prompt: 'R' } }],
    gates: [{ id: 'g', from: ['b'], to: [], reviewer: { kind: 'agent', nodeId: 'rev' }, rework: { maxRounds: 2 } }],
  }) });
  await service.human('w', 'human', 'start', ['t']);
  for (let i = 0; i < 20; i++) {
    await service.tick();
    if ((await service.read('w', 't')).execution.gates.g.cycle >= 1) { state.reviewPass = true; break; }
  }

  const afterReturn = await service.read('w', 't');
  assert(afterReturn.execution.gates.g.cycle >= 1, 'the returned Gate advanced its cycle');
  assert.equal(afterReturn.execution.nodes.b.attempts.length, 2, 'the Node reworked as a new Attempt');
  assert.equal(afterReturn.execution.nodes.b.attempts[0].sessionId, afterReturn.execution.nodes.b.attempts[1].sessionId);

  state.reviewPass = true;
  for (let i = 0; i < 30 && (await service.read('w', 't')).status === 'running'; i++) await service.tick();
  const final = await service.read('w', 't');
  assert.equal(final.status, 'delivered');
  const gate = final.execution.gates.g;
  assert.equal(gate.dispatch.sessionId, gate.history[0].dispatch.sessionId);
  assert.deepEqual(calls.submit.map(r => r.sessionId), [final.execution.nodes.b.attempts[0].sessionId, gate.dispatch.sessionId]);
});

test('rework does not reuse a child when the host model route changes', async t => {
  const { service, calls, state } = await fixture(t);
  await service.saveDraftTicket('w', { id: 't', sessionId: 'origin', plan: normalizePlan({
    goal: 'Verify route isolation', deliverables: [], agents: { writer: { profile: {} } },
    nodes: ['work', 'reviewer'].map(id => ({ id, agentId: 'writer', dependsOn: [], task: { prompt: id } })),
    gates: [{ id: 'quality', from: ['work'], to: [], reviewer: { kind: 'agent', nodeId: 'reviewer' }, rework: { maxRounds: 1 } }],
  }) });
  state.onReviewInspect = () => { state.defaultRoute = { provider: 'host', model: 'new', reasoningEffort: 'high' }; state.reviewPass = true; state.onReviewInspect = undefined; };
  await service.human('w', 'human', 'start', ['t']);
  for (let i = 0; i < 20; i++) await service.tick();
  const ticket = await service.read('w', 't');
  const attempts = ticket.execution.nodes.work.attempts;
  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[0].sessionId, attempts[1].sessionId);
  assert.deepEqual(attempts[1].dispatch.detail.modelSelection, state.defaultRoute);
  const gate = ticket.execution.gates.quality;
  assert.notEqual(gate.history[0].dispatch.sessionId, gate.dispatch.sessionId);
  assert.deepEqual(gate.dispatch.detail.modelSelection, state.defaultRoute);
});

test('stopping a Ticket cancels its Sub Agents and settles as stopped', async t => {
  const { service, calls } = await fixture(t);
  await service.saveDraftTicket('w', { id: 't', sessionId: 'origin', plan: plan() });
  await service.human('w', 'human', 'start', ['t']);
  await service.tick();
  await service.human('w', 'human', 'stop', ['t']);
  for (let i = 0; i < 6 && (await service.read('w', 't')).status !== 'stopped'; i++) await service.tick();

  assert.equal((await service.read('w', 't')).status, 'stopped');
  assert(calls.cancel.length > 0, 'in-flight Sub Agents were cancelled');
  const ticket = await service.read('w', 't');
  for (const node of Object.values(ticket.execution.nodes)) for (const attempt of node.attempts) {
    if (attempt.status === 'running') throw new Error('no Attempt may remain running after stop');
  }
});

test('the Main Agent receives a progress brief derived from persisted state', async t => {
  const { service, calls } = await fixture(t);
  await service.saveDraftTicket('w', { id: 't', sessionId: 'origin', plan: plan() });
  await service.human('w', 'human', 'start', ['t']);
  for (let i = 0; i < 6; i++) await service.tick();

  assert(calls.report.length > 0, 'a brief was sent to the Main Agent');
  assert.deepEqual(new Set(calls.report.map(r => r.sessionId)), new Set([calls.create[0].sessionId]), 'briefs address the Main Agent, never a child');
  const text = calls.report.map(r => r.text).join('\n');
  assert.match(text, /node a: (running|completed)/);
  assert.match(text, /report this to the user/i);
});

test('cold Sub Agents reattach through the Main Agent instead of resolving the child directly', async t => {
  const { service, calls } = await fixture(t);
  await service.saveDraftTicket('w', { id: 't', sessionId: 'origin', plan: plan() });
  await service.human('w', 'human', 'start', ['t']);
  for (let i = 0; i < 4; i++) await service.tick();

  assert.deepEqual(new Set(calls.ensure.map(r => r.sessionId)), new Set([calls.create[0].sessionId]), 'only the Main Agent is resolved');
  const childIds = new Set(calls.spawn.map(c => c.childId));
  assert.equal(calls.recover.filter(r => childIds.has(r.sessionId)).length, 0, 'a child is never resolved through the ordinary Session path');
});

test('a stop-requested node in another Workspace does not hold a parallel slot', async t => {
  const { service, calls, state, wsDir } = await fixture(t, { maxParallel: 2 });
  const otherDir = path.join(path.dirname(wsDir), 'other');
  await fs.mkdir(otherDir, { recursive: true });
  await service.registerWorkspace('other', otherDir);
  const single = id => normalizePlan({
    goal: `Plan ${id}`, deliverables: [], agents: { writer: { profile: {} } },
    nodes: ['a', 'b'].map(nodeId => ({ id: nodeId, agentId: 'writer', dependsOn: [], task: { prompt: nodeId } })), gates: [],
  });
  state.holdChild = true;
  await service.saveDraftTicket('other', { id: 'stuck', sessionId: 'origin', plan: single('stuck') });
  await service.human('other', 'human', 'start', ['stuck']);
  await service.tick();
  state.cancelStuck = true;
  await service.human('other', 'human', 'stop', ['stuck']);
  for (let i = 0; i < 3; i++) await service.tick();
  const stuck = await service.read('other', 'stuck');
  assert.equal(stuck.status, 'stop-requested');
  assert.equal(stuck.execution.nodes.a.status, 'running');
  state.holdChild = false;

  await service.saveDraftTicket('w', { id: 't', sessionId: 'origin', plan: single('t') });
  await service.human('w', 'human', 'start', ['t']);
  await service.tick();
  assert.equal(calls.spawn.filter(item => item.workspaceId === 'w').length, 2, 'both Nodes start in one tick');
});

test('the Main Agent relays a human decision, and only from its own Chat', async t => {
  const { service, calls, state, wsDir } = await fixture(t);
  const otherDir = path.join(path.dirname(wsDir), 'other');
  await fs.mkdir(otherDir, { recursive: true });
  await service.registerWorkspace('other', otherDir);
  await service.saveDraftTicket('other', { id: 'o', sessionId: 'origin', plan: normalizePlan({
    goal: 'Unrelated ticket', deliverables: [], agents: { writer: { profile: {} } },
    nodes: [{ id: 'x', agentId: 'writer', dependsOn: [], task: { prompt: 'X' } }], gates: [],
  }) });
  await fs.writeFile(path.join(wsDir, 'review.txt'), 'reviewable artifact');
  state.artifacts = [{ path: 'review.txt', mediaType: 'text/plain' }];
  state.failReviewReport = true;
  await service.saveDraftTicket('w', { id: 't', sessionId: 'origin', plan: normalizePlan({
    goal: 'Ship report', deliverables: [], agents: { writer: { profile: { instructions: 'write' } } },
    nodes: [{ id: 'a', agentId: 'writer', dependsOn: [], task: { prompt: 'A' } }],
    gates: [{ id: 'sign', from: ['a'], to: [], reviewer: { kind: 'human' } }],
  }) });
  await service.human('w', 'human', 'start', ['t']);
  for (let i = 0; i < 10; i++) {
    await service.tick();
    if (calls.report.filter(r => r.text.includes('fleet_gate_decision')).length >= 2) break;
  }
  assert.equal(calls.report.filter(r => r.text.includes('fleet_gate_decision')).length, 2, 'failed review notification is retried');
  const brief = calls.report.map(r => r.text).join('\n');
  assert(brief.includes('fleet_gate_decision'), 'the brief tells the Main Agent to ask and record');
  assert(brief.includes('Ticket t'), 'the Main Agent receives the exact Ticket identifier');
  const reviewToken = /reviewToken ([0-9a-f]{32})/.exec(brief)?.[1];
  assert(reviewToken, 'the brief pins the reviewed version with a token');

  const child = calls.spawn[0].childId;
  await assert.rejects(service.relayGateDecision({ sessionId: child, ticketId: 't', gateId: 'sign', decision: 'passed', userAnswer: 'ok' }), error => error.code === 'session-scope');

  await assert.rejects(service.relayGateDecision({ sessionId: calls.create[0].sessionId, ticketId: 't', gateId: 'sign', decision: 'passed', userAnswer: 'stale answer', reviewToken: 'deadbeefcafe' }), error => error.code === 'stale-review');
  const relay = { sessionId: calls.create[0].sessionId, ticketId: 't', gateId: 'sign', decision: 'passed', userAnswer: 'Approve', reviewToken };
  await assert.rejects(service.relayGateDecision(relay), error => error.code === 'answer-unverified');
  state.reviewAnswer = { questionId: `fleet-review-${reviewToken}`, callId: 'human-call', answer: 'Return for rework' };
  await assert.rejects(service.relayGateDecision(relay), error => error.code === 'answer-unverified');
  state.reviewAnswer.answer = 'Approve';
  const gate = await service.relayGateDecision(relay);
  assert.equal(gate.status, 'passed');
  const review = gate.reviews.at(-1);
  assert.equal(review.actor.kind, 'human');
  assert.equal(review.evidence.userAnswer, 'Approve');
  assert.equal(review.evidence.questionCallId, 'human-call');
  assert.equal(review.evidence.relayedBy, calls.create[0].sessionId);
  await assert.rejects(service.relayGateDecision({ sessionId: calls.create[0].sessionId, ticketId: 't', gateId: 'sign', decision: 'returned', userAnswer: 'again', reviewToken }), error => error.code === 'not-reviewable');
});

test('human review is requested when a Gate has completed and skipped source branches', async t => {
  const { service, calls, state } = await fixture(t);
  state.handoff = { run: false };
  await service.saveDraftTicket('w', { id: 't', sessionId: 'origin', plan: normalizePlan({
    goal: 'Review the selected work', deliverables: [], agents: { writer: { profile: { instructions: 'write' } } },
    nodes: ['route', 'branch', 'baseline'].map(id => ({ id, agentId: 'writer', dependsOn: [], task: { prompt: id } })),
    logicGates: [{ id: 'choose', from: 'route', routes: [{ id: 'selected', to: ['branch'], condition: { path: ['run'], operator: 'eq', value: true } }] }],
    gates: [
      { id: 'human', from: ['baseline', 'branch'], to: [], reviewer: { kind: 'human' } },
      { id: 'other', from: ['baseline', 'branch'], to: [], reviewer: { kind: 'human' } },
    ],
  }) });
  await service.human('w', 'human', 'start', ['t']);
  for (let i = 0; i < 16 && !calls.report.some(r => r.text.includes('gate human: waiting for human review')); i++) await service.tick();
  const ticket = await service.read('w', 't');
  assert.equal(ticket.execution.nodes.branch.status, 'skipped');
  assert.equal(ticket.execution.nodes.baseline.status, 'completed');
  assert.equal(ticket.execution.gates.human.status, 'pending');
  const brief = calls.report.find(r => r.text.includes('gate human: waiting for human review'));
  assert(brief);
  const token = /gate human: waiting for human review \(reviewToken ([0-9a-f]{32})\)/.exec(brief.text)[1];
  const otherToken = /gate other: waiting for human review \(reviewToken ([0-9a-f]{32})\)/.exec(brief.text)[1];
  const current = new AbortController(), other = new AbortController(), stale = new AbortController();
  const release = service.watchReviewQuestion(brief.sessionId, token, current);
  const releaseOther = service.watchReviewQuestion(brief.sessionId, otherToken, other);
  service.watchReviewQuestion(brief.sessionId, '0'.repeat(32), stale);
  assert.equal(stale.signal.aborted, true);
  assert.equal(current.signal.aborted, false);
  await service.human('w', 'dsh-dashboard', 'reviewGate', ['t', 'human', 'returned', 'test return']);
  assert.equal(current.signal.aborted, true);
  assert.match(current.signal.reason.message, /displayed version/);
  assert.equal(other.signal.aborted, false, 'the other pending review stays open');
  releaseOther();
  release();
});

test('capability scope comes from the frozen plan, per Node and per Gate', async t => {
  const { service, calls } = await fixture(t);
  await service.saveDraftTicket('w', { id: 't', sessionId: 'origin', plan: normalizePlan({
    goal: 'Ship report', deliverables: [], agents: { writer: { profile: { instructions: 'write' } } },
    nodes: [
      { id: 'b', agentId: 'writer', dependsOn: [], task: { prompt: 'B', plannedCapabilities: [{ kind: 'plugin', id: 'posthog', purpose: 'analytics' }, { kind: 'skill', id: 'office-xlsx', purpose: 'sheets' }] } },
      { id: 'rev', agentId: 'writer', dependsOn: [], task: { prompt: 'R', plannedCapabilities: [{ kind: 'plugin', id: 'stripe', purpose: 'billing' }] } },
    ],
    gates: [{ id: 'g', from: ['b'], to: [], reviewer: { kind: 'agent', nodeId: 'rev' }, rework: { maxRounds: 0 } }],
  }) });
  await service.human('w', 'human', 'start', ['t']);
  for (let i = 0; i < 10; i++) {
    await service.tick();
    if (calls.spawn.some(c => c.label.startsWith('审核'))) break;
  }

  const workChild = calls.spawn.find(c => c.label.includes('（b）'));
  assert.deepEqual(service.capabilityScope(workChild.childId), { mcpServers: ['posthog'], mcpTools: [], skills: ['office-xlsx'] });
  const reviewChild = calls.spawn.find(c => c.label.startsWith('审核'));
  assert.deepEqual(service.capabilityScope(reviewChild.childId), { mcpServers: ['stripe'], mcpTools: [], skills: [] });
  const mainScope = { mcpServers: ['posthog', 'stripe'], mcpTools: [], skills: ['office-xlsx'] };
  assert.deepEqual(calls.createScopes[0], mainScope, 'the Main Agent scope is available during creation');
  assert.deepEqual(service.capabilityScope(calls.create[0].sessionId), mainScope, 'the Main Agent gets the union of the frozen Ticket capabilities');
});

test('independent Nodes run concurrently as separate Sub Agents', async t => {
  const { service, calls } = await fixture(t, { maxParallel: 3 });
  await service.saveDraftTicket('w', { id: 't', sessionId: 'origin', plan: normalizePlan({
    goal: 'Three parallel parts', deliverables: [], agents: { writer: { profile: { instructions: 'write' } } },
    nodes: ['a', 'b', 'c'].map(id => ({ id, agentId: 'writer', dependsOn: [], task: { prompt: id } })), gates: [],
  }) });
  await service.human('w', 'human', 'start', ['t']);
  await service.tick();

  assert.equal(calls.spawn.length, 3, 'the whole parallel batch starts in one tick');
  const ticket = await service.read('w', 't');
  assert.deepEqual(Object.values(ticket.execution.nodes).map(n => n.attempts.length), [1, 1, 1]);
  assert.equal(new Set(calls.spawn.map(c => c.childId)).size, 3, 'each concurrent Node has its own child');

  for (let i = 0; i < 6; i++) await service.tick();
  assert.equal((await service.read('w', 't')).status, 'delivered');
});