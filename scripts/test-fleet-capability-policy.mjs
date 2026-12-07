// Ticket-scoped capability admission: only declared MCP servers and Skills are reachable from an
// execution Agent; unrelated tools and planning Sessions stay untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideToolCall, capabilityScopeOf, filterMcpSections, inheritedDeniedTools, scopedSkillMask } from '../src/fleet-capability-policy.js';

const scope = capabilityScopeOf([
  { kind: 'plugin', id: 'posthog', purpose: 'product analytics' },
  { kind: 'skill', id: 'office-xlsx', purpose: 'spreadsheet work' },
]);

test('declared MCP servers pass while everything undeclared is denied', () => {
  assert.equal(decideToolCall({ name: 'mcp__posthog__exec', scope }), null);
  assert.equal(decideToolCall({ name: 'mcp__posthog__query', scope }), null);
  const denied = decideToolCall({ name: 'mcp__stripe__stripe_api_read', scope });
  assert.match(denied, /stripe/);
  assert.match(denied, /Declared: posthog/);
});

test('MCP resources and prompt sections are scoped to declared server identities', () => {
  const one = capabilityScopeOf([{ kind: 'tool', id: 'mcp__posthog__op_ab4321' }]);
  assert.equal(decideToolCall({ name: 'mcp__posthog__op_ab4321', scope: one }), null);
  assert.match(decideToolCall({ name: 'mcp__posthog__team__op', scope }), /not declared/);
  assert.equal(decideToolCall({ name: 'read_mcp_resource', args: { server: 'posthog' }, scope }), null);
  for (const server of ['stripe', 'Posthog']) assert.match(decideToolCall({ name: 'list_mcp_resources', args: { server }, scope }), /requires a declared server/);
  assert.match(decideToolCall({ name: 'list_mcp_resource_templates', args: { server: 'posthog' }, scope: one }), /requires a declared server/);
  const sections = ['identity', 'mcp:posthog', 'mcp:stripe', 'mcp-resource-servers'].map(name => ({ name, text: name }));
  const filtered = filterMcpSections(sections, scope);
  assert.deepEqual(filtered.map(s => s.name), ['identity', 'mcp:posthog', 'mcp-resource-servers']);
  assert.match(filtered.at(-1).text, /posthog/);
  assert.deepEqual(filterMcpSections(sections, one), sections.slice(0, 1));
  assert.deepEqual(inheritedDeniedTools([{ name: 'read_mcp_resource' }], one), ['read_mcp_resource']);
});

test('Skills are limited to declared ids, including an explicit empty list', () => {
  assert.equal(decideToolCall({ name: 'skill', args: { name: 'office-xlsx' }, scope }), null);
  assert.match(decideToolCall({ name: 'skill', args: { name: 'guizang-ppt-skill' }, scope }), /not declared/);
  assert.match(decideToolCall({ name: 'skill', args: { name: 'office-xlsx' }, scope: capabilityScopeOf([]) }), /No Skill/);
});

test('tools outside capabilities are never touched, and a Session without a scope stays open', () => {
  for (const name of ['bash', 'read', 'write', 'edit', 'fleet_submit', 'web_fetch']) {
    assert.equal(decideToolCall({ name, scope }), null);
  }
  assert.equal(decideToolCall({ name: 'mcp__stripe__x', scope: null }), null);
  assert.match(decideToolCall({ name: 'mcp__stripe__x', scope: capabilityScopeOf([]) }), /not declared/);
  const one = capabilityScopeOf([{ kind: 'tool', id: 'mcp__stripe__stripe_api_read' }]);
  assert.equal(decideToolCall({ name: 'mcp__stripe__stripe_api_read', scope: one }), null);
  assert.match(decideToolCall({ name: 'mcp__stripe__stripe_api_write', scope: one }), /not declared/);
});

test('declaration filtering masks disallowed MCP tools and an empty skill catalog', () => {
  const definitions = ['mcp__stripe__read', 'mcp__posthog__exec', 'skill', 'read'].map(name => ({ name }));
  assert.deepEqual(inheritedDeniedTools(definitions, capabilityScopeOf([])), ['mcp__stripe__read', 'mcp__posthog__exec', 'skill']);
  assert.deepEqual(inheritedDeniedTools(definitions, scope), ['mcp__stripe__read']);
});

test('the scoped Skill provider shadows undeclared inherited and local entries in both invocation lanes', async () => {
  const parent = {}, signal = new AbortController().signal;
  const registry = { async snapshot(options) {
    assert.deepEqual(options, { cwd: '/workspace', signal, scope: parent });
    return { complete: false, skills: [{ name: 'allowed' }, { name: 'inherited' }] };
  } };
  const mask = scopedSkillMask(registry, parent, ['allowed'], [{ name: 'local' }, { name: 'inherited' }]);
  const { candidates, complete } = await mask.list({ cwd: '/workspace', signal });
  assert.equal(complete, false);
  assert.deepEqual(candidates.map(skill => skill.name), ['inherited', 'local']);
  assert(candidates.every(skill => !skill.invocation.modelInvocable && !skill.invocation.userInvocable));
  assert.equal(await mask.get(candidates[0]), undefined);
});

test('capability scopes flatten plan entries and ignore malformed ones', () => {
  assert.deepEqual(capabilityScopeOf([{ kind: 'plugin', id: 'AIsa' }, { kind: 'tool', id: 'bash' }, { kind: 'tool', id: 'mcp__stripe__stripe_api_read' }, null, { kind: 'skill', id: 'office' }]), { mcpServers: ['AIsa'], mcpTools: ['mcp__stripe__stripe_api_read'], skills: ['office'] });
  assert.deepEqual(capabilityScopeOf(undefined), { mcpServers: [], mcpTools: [], skills: [] });
});