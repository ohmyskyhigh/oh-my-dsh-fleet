import { relative } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { scopeParentOf } from '@deepseek-ai/dsh-scope';
import { createDshAdapter, adapterInject } from './src/fleet-dsh-adapter.js';
import { registerFleetChat } from './src/fleet-chat.js';
import { registerFleetDashboardApi } from './src/fleet-dashboard-api.js';
import { createFleetRuntimeLifecycle } from './src/fleet-runtime-lifecycle.js';
import { decideToolCall, filterMcpSections, inheritedDeniedTools, scopedSkillMask } from './src/fleet-capability-policy.js';

export const name = 'fleet-runtime';
export const inject = [...new Set(['tools', 'commands', 'connection', 'workspaceRegistry', 'profileContext', ...adapterInject])];

/** Shared native Chat/Dashboard lifecycle; Profile-owned Root survives package upgrades. */
export function apply(ctx, config = {}) {
  const lifecycle = createFleetRuntimeLifecycle({ workspaceRegistry: ctx.workspaceRegistry, profileDir: ctx.profileContext?.dir, rootPath: config.rootPath, adapter: createDshAdapter(ctx), maxParallel: config.maxParallel ?? 2, pollMs: config.pollMs ?? 1000, subagentTopology: config.subagentTopology === true, logger: ctx.logger });
  const resolveAgentContext = async agent => {
    const header = agent.session?.header;
    const sessionId = agent.id ?? agent.session?.id ?? header?.id;
    let workspace;
    if (header?.origin === 'subagent') {
      const service = await lifecycle.getService({ readOnly: true });
      const owner = service.childSessionOwner(sessionId, header);
      if (!owner) return null;
      const candidate = ctx.workspaceRegistry.get(owner.workspaceId);
      const registeredPath = service.health.paths.workspacePaths[owner.workspaceId];
      if (registeredPath && candidate?.sessionIds.includes(header.parentSession) && relative(registeredPath, candidate.path) === '') workspace = candidate;
    } else {
      workspace = ctx.workspaceRegistry.list().find(item => item.sessionIds.includes(sessionId));
    }
    return workspace ? { sessionId, workspaceId: workspace.id, workspacePath: workspace.path } : null;
  };
  // Preset tools are inherited too, so derive the mask from the child's composed view.
  if (typeof ctx.on === 'function') ctx.effect(() => ctx.on('agent/created', async ({ agent, signal }) => {
    const service = await lifecycle.getService({ readOnly: true }).catch(() => null);
    const scope = service?.capabilityScope?.(agent.id);
    if (!scope || !agent.ctx?.tools?.restrict || typeof ctx.tools?.definitions !== 'function') return;
    const deny = inheritedDeniedTools(ctx.tools.definitions(agent), scope);
    if (deny.length) agent.ctx.tools.restrict({ deny });
    agent.ctx.on?.('system-prompt/assemble', async (_assembly, context, next) => {
      const presentation = await next();
      return context.scope === agent ? { ...presentation, sections: filterMcpSections(presentation.sections, scope) } : presentation;
    });
    const registry = agent.ctx.get?.('skills');
    if (registry?.registerProvider && registry?.snapshot) {
      const cwd = agent.session?.header?.cwd;
      const { skills } = await registry.snapshot({ cwd, signal, scope: agent });
      registry.registerProvider(() => scopedSkillMask(registry, scopeParentOf(agent), scope.skills, skills));
    }
  }), 'fleet: filter inherited tool declarations');
  // Ticket-scoped admission: an execution Agent reaches only the MCP servers and Skills its frozen
  // plan declares. A planning or ordinary Session has no owner scope and is untouched.
  if (typeof ctx.on === 'function') ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    const sessionId = exec?.agent?.id;
    if (!sessionId) return next();
    const service = await lifecycle.getService({ readOnly: true }).catch(() => null);
    if (!service) return next();
    const scope = service.capabilityScope(sessionId);
    const reason = scope ? decideToolCall({ name: exec.name, args: exec.arguments, scope }) : null;
    return reason ? { kind: 'deny', reason } : next();
  }), 'fleet: ticket-scoped capability admission');
  if (typeof ctx.on === 'function') ctx.effect(() => ctx.on('user-questions/request', async (request, next) => {
    const match = request.questions.map(question => /^fleet-review-([a-f0-9]{32})$/.exec(question.id)).find(Boolean);
    if (!match || !request.agent?.id) return next();
    const service = await lifecycle.getService({ readOnly: true });
    const controller = new AbortController();
    const release = service.watchReviewQuestion(request.agent.id, match[1], controller);
    request.signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
    try {
      controller.signal.throwIfAborted();
      const answer = await next();
      controller.signal.throwIfAborted();
      return answer;
    } catch (error) {
      controller.signal.throwIfAborted();
      throw error;
    } finally { release(); }
  }, { prepend: true }), 'fleet: close obsolete review questions');
  ctx.effect(() => {
    const disposeChat = registerFleetChat(ctx, { getService: lifecycle.getService, resolveAgentContext, defineTool, createUserMessage });
    let disposeDashboard;
    try { disposeDashboard = registerFleetDashboardApi(ctx, { getService: lifecycle.getService }); }
    catch (error) { disposeChat(); lifecycle.stop(); throw error; }
    // Discovery and cold reopening belong to this lifecycle, never GET handlers.
    lifecycle.start();
    return async () => {
      lifecycle.stop();
      try {
        const results = await Promise.allSettled([Promise.resolve().then(disposeChat), Promise.resolve().then(disposeDashboard)]);
        const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
        if (errors.length) throw new AggregateError(errors, 'Fleet runtime registration cleanup failed.');
      } finally { await lifecycle.close(); }
    };
  }, 'fleet: durable runtime, native Chat and authenticated Dashboard');
}
