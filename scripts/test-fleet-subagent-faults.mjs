// Sub Agent fault injection: dispatch failures stay recoverable, a child that submits before
// startActivation returns still binds to its reserved identity, and a cold Main Agent never
// fabricates terminal state.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import path from 'node:path';
import { FleetService } from '../src/fleet-service.js';
import { normalizePlan } from '../src/fleet-model.js';

const plan = () => normalizePlan({
  goal: 'Ship report', deliverables: [], agents: { writer: { profile: { instructions: 'write' } } },
  nodes: [{ id: 'a', agentId: 'writer', dependsOn: [], task: { prompt: 'A' } }], gates: [],
});

async function fixture(t, { onSpawn, onCreate, recoverMainSession, defaultRoute = { provider: 'host', model: 'default' } } = {}) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-subagent-faults-'));
  const wsDir = path.join(temp, 'w');
  await fs.mkdir(wsDir, { recursive: true });
  const calls = { create: [], spawn: [], ensure: [], inspect: [] };
  const children = new Map();
  const adapter = {
    async create(r) { calls.create.push(structuredClone(r)); if (onCreate) await onCreate(r); return { sessionId: r.sessionId }; },
    recoverMainSession,
    async spawnChild(r) {
      calls.spawn.push(structuredClone(r));
      const override = onSpawn ? await onSpawn(r, { service }) : undefined;
      if (override) return override;
      children.set(r.childId, { status: 'completed', output: { text: 'done', finalText: 'done' } });
      return { sessionId: r.childId, messageId: `m-${r.childId}` };
    },
    async submit() { return { messageId: 'legacy' }; },
    async inspect(r) { calls.inspect.push(structuredClone(r)); return structuredClone(children.get(r.sessionId) ?? { status: 'unknown' }); },
    async cancel() { return { stopped: true }; },
    async message() { return { messageId: 'x' }; },
    async recover() {},
    async ensureSession(r) { calls.ensure.push(structuredClone(r)); return { sessionId: r.sessionId, resolved: true }; },
    defaultSelection() { return defaultRoute; },
    async modelCatalog() { return { groups: [{ id: 'host', models: [{ id: 'default' }] }] }; },
  };
  const service = await FleetService.open({ rootPath: path.join(temp, 'root'), workspacePaths: { w: wsDir }, adapter, autoStart: false, subagentTopology: true });
  t.after(async () => { await service.close(); const target = path.resolve(temp); assert.equal(path.dirname(target), path.resolve(os.tmpdir())); assert(path.basename(target).startsWith('fleet-subagent-faults-')); await fs.rm(target, { recursive: true, force: true }); });
  return { service, calls, children };
}

const started = async (f) => {
  await f.service.saveDraftTicket('w', { id: 't', sessionId: 'origin', plan: plan() });
  await f.service.human('w', 'human', 'start', ['t']);
};

test('a submit that lands before startActivation returns binds to the reserved child', async t => {
  let pending;
  const f = await fixture(t, {
    // The child calls fleet_submit while the dispatch call is still in flight. It must not block
    // the dispatch: the call queues behind the running tick and lands on the reserved identity.
    onSpawn: (r, { service }) => { pending = service.submitEvidence({ sessionId: r.childId, payload: { handoffText: 'Goal, work, result, checks and handover recorded.', artifacts: [] } }); },
  });
  await started(f);
  await f.service.tick();
  await pending;
  for (let i = 0; i < 6; i++) await f.service.tick();

  const ticket = await f.service.read('w', 't');
  const attempt = ticket.execution.nodes.a.attempts.at(-1);
  assert.equal(attempt.sessionId, f.calls.spawn[0].childId, 'the submission bound to the reserved identity');
  assert.equal(attempt.status, 'completed', 'durable evidence settled the Attempt');
  assert.equal(ticket.status, 'delivered');
});

test('a successful model turn without a handoff cannot deliver the Ticket', async t => {
  const f = await fixture(t);
  await started(f);
  for (let i = 0; i < 4; i++) await f.service.tick();
  const ticket = await f.service.read('w', 't');
  const attempt = ticket.execution.nodes.a.attempts[0];
  assert.equal(attempt.status, 'interrupted');
  assert.match(attempt.error, /required handoff file/);
  assert.notEqual(ticket.status, 'delivered');
});

test('a failed dispatch stays uncertain and never spawns twice', async t => {
  let fail = true, submission;
  const f = await fixture(t, {
    onSpawn: (r, { service }) => {
      if (fail) { fail = false; throw new Error('startActivation refused'); }
      submission = service.submitEvidence({ sessionId: r.childId, payload: { handoffText: 'Goal, work, result, checks and handover recorded.' } });
    },
  });
  await started(f);
  await f.service.tick();
  for (let i = 0; i < 4; i++) await f.service.tick();

  assert.equal(f.calls.spawn.length, 1, 'no blind resubmission after a failed dispatch');
  let ticket = await f.service.read('w', 't');
  assert.equal(ticket.execution.nodes.a.attempts.length, 1);
  assert.equal(ticket.execution.nodes.a.attempts[0].status, 'running', 'a lost response does not prove the child failed to start');
  assert.equal(ticket.execution.nodes.a.attempts[0].dispatch.phase, 'uncertain');
  assert.ok(['running', 'stop-requested'].includes(ticket.status), 'the Ticket stays open for an explicit retry');
  assert.ok(f.calls.spawn[0].childId, 'the reserved identity is durable');

  await f.service.human('w', 'human', 'stop', ['t']);
  for (let i = 0; i < 4; i++) await f.service.tick();
  await f.service.human('w', 'human', 'retryNode', ['t', 'a', 'user asked to retry the dispatch']);
  await f.service.tick();
  await submission;
  for (let i = 0; i < 6; i++) await f.service.tick();
  ticket = await f.service.read('w', 't');
  assert.equal(f.calls.spawn.length, 2, 'the explicit retry dispatches a fresh Sub Agent');
  assert.equal(ticket.status, 'delivered');
});

test('missing host model route never starts a child that could inherit the Main Agent model', async t => {
  const f = await fixture(t, { defaultRoute: null });
  await started(f);
  for (let i = 0; i < 4; i++) await f.service.tick();
  const attempt = (await f.service.read('w', 't')).execution.nodes.a.attempts[0];
  assert.equal(f.calls.spawn.length, 0);
  assert.equal(attempt.dispatch.phase, 'uncertain');
  assert.match(attempt.dispatch.detail.error, /No explicit model route/);
});

test('a mismatched child identity remains uncertain without another spawn', async t => {
  const f = await fixture(t, { onSpawn: async () => ({ sessionId: 'unexpected-child', messageId: 'accepted' }) });
  await started(f);
  for (let i = 0; i < 5; i++) await f.service.tick();
  const attempt = (await f.service.read('w', 't')).execution.nodes.a.attempts[0];
  assert.equal(f.calls.spawn.length, 1);
  assert.equal(attempt.sessionId, f.calls.spawn[0].childId);
  assert.equal(attempt.dispatch.phase, 'uncertain');
  assert.match(attempt.dispatch.detail.error, /unexpected child identity/);
  assert.deepEqual(attempt.dispatch.detail.modelSelection, { provider: 'host', model: 'default' });
});

test('a lost Main Agent creation response cannot trigger another creation', async t => {
  const f = await fixture(t, { onCreate: async () => { throw new Error('response lost after create'); } });
  await started(f);
  for (let i = 0; i < 5; i++) await f.service.tick();
  const ticket = await f.service.read('w', 't');
  assert.equal(f.calls.create.length, 1);
  assert.equal(ticket.execution.mainSessionIntent.sessionId, f.calls.create[0].sessionId);
  assert.equal(ticket.execution.nodes.a.attempts[0].status, 'interrupted');
  assert.equal(f.calls.spawn.length, 0);
});

test('a lost creation response is recovered from the registered Main Agent identity', async t => {
  let registered, submission;
  const f = await fixture(t, {
    onCreate: async ({ sessionId }) => { registered = sessionId; throw new Error('response lost after registration'); },
    recoverMainSession: async ({ workspaceId, sessionId }) => workspaceId === 'w' && sessionId === registered,
    onSpawn: (r, { service }) => { submission = service.submitEvidence({ sessionId: r.childId, payload: { handoffText: 'Goal, work, result, checks and handover recorded.' } }); },
  });
  await started(f);
  await f.service.tick();
  await submission;
  for (let i = 0; i < 4; i++) await f.service.tick();
  const ticket = await f.service.read('w', 't');
  assert.equal(f.calls.create.length, 1);
  assert.equal(ticket.execution.mainSession.sessionId, registered);
  assert.equal(ticket.execution.mainSessionIntent, undefined);
  assert.equal(f.calls.spawn[0].parentSessionId, registered);
  assert.equal(ticket.status, 'delivered');
});

test('a cold Main Agent leaves the Attempt pending instead of inventing a failure', async t => {
  const f = await fixture(t);
  f.children.set = () => {}; // children never become live in this scenario
  f.service.capabilityScope = () => null;
  await started(f);
  await f.service.tick();
  const originalEnsure = f.calls.ensure.length;
  for (let i = 0; i < 4; i++) await f.service.tick();

  assert(f.calls.ensure.length > originalEnsure, 'the Main Agent is reattached before inspection');
  const ticket = await f.service.read('w', 't');
  const attempt = ticket.execution.nodes.a.attempts.at(-1);
  assert.equal(attempt.status, 'running', 'no terminal state without evidence');
  assert.equal(ticket.status, 'running');
});