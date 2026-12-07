// Ticket-scoped capability admission (P-80): a Node only reaches the MCP servers and Skills its
// frozen plan declares. Everything outside capabilities (file, shell, Fleet tools) is untouched.

const resourceTools = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']);

const mcpServer = name => {
  if (typeof name !== 'string' || !name.startsWith('mcp__')) return null;
  const rest = name.slice('mcp__'.length);
  const split = rest.indexOf('__');
  return split === -1 ? null : rest.slice(0, split);
};

/** Flatten one Node's or Gate's declared capabilities into the two admission sets.
 * A plan declares `plugin` for an MCP server, `tool` for one MCP tool, and `skill` for a Skill. */
export function capabilityScopeOf(capabilities) {
  const mcpServers = [], mcpTools = [], skills = [];
  for (const item of Array.isArray(capabilities) ? capabilities : []) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) continue;
    if (item.kind === 'plugin') mcpServers.push(id);
    if (item.kind === 'tool' && id.startsWith('mcp__')) mcpTools.push(id);
    if (item.kind === 'skill') skills.push(id);
  }
  return { mcpServers, mcpTools, skills };
}

export function scopedSkillMask(registry, parentScope, allowedSkills, localSkills = []) {
  const name = 'fleet-skill-mask';
  const allowed = new Set(allowedSkills);
  return {
    name,
    async list(options) {
      const { skills, complete } = await registry.snapshot({ ...options, scope: parentScope });
      const excluded = new Set([...skills, ...localSkills].map(skill => skill.name).filter(skillName => !allowed.has(skillName)));
      return { complete, candidates: [...excluded].map(skillName => ({
        name: skillName,
        description: 'Unavailable in this Fleet execution.',
        invocation: { modelInvocable: false, userInvocable: false },
        source: 'runtime', provider: name, rank: -Number.MAX_VALUE, locator: null,
      })) };
    },
    async get() { return undefined; },
  };
}

export function inheritedDeniedTools(definitions, scope) {
  return definitions.filter(({ name }) => {
    if (name === 'skill' || name === 'skill_load') return scope.skills.length === 0;
    if (resourceTools.has(name)) return scope.mcpServers.length === 0;
    return decideToolCall({ name, scope }) !== null;
  }).map(tool => tool.name);
}

export function filterMcpSections(sections, scope) {
  return sections.flatMap(section => {
    if (section.name.startsWith('mcp:') && !scope.mcpServers.includes(section.name.slice(4))) return [];
    if (section.name !== 'mcp-resource-servers') return [section];
    if (!scope.mcpServers.length) return [];
    const text = `## MCP resource servers\n\nUse list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource for declared servers ${JSON.stringify(scope.mcpServers)}.`;
    return [{ ...section, text }];
  });
}

export function decideToolCall({ name, args, scope }) {
  if (!scope) return null;
  const allowedSkills = new Set(scope.skills);
  if (resourceTools.has(name)) {
    if (scope.mcpServers.includes(args?.server)) return null;
    return `MCP resource access requires a declared server. Declared: ${scope.mcpServers.join(', ') || '(none)'}.`;
  }
  const server = mcpServer(name);
  if (server !== null) {
    const toolSuffix = name.slice(`mcp__${server}__`.length);
    // Public names for server names containing a delimiter are ambiguous. Require the exact ID.
    if (scope.mcpTools.includes(name) || (!toolSuffix.includes('__') && scope.mcpServers.includes(server))) return null;
    return `MCP tool "${name}" is not declared for this Node. Declared: ${[...scope.mcpServers, ...scope.mcpTools].join(', ') || '(none)'}. Say what is missing and continue without it.`;
  }
  if (name === 'skill' || name === 'skill_load') {
    const requested = typeof args?.name === 'string' ? args.name.trim() : '';
    if (allowedSkills.size === 0) return 'No Skill is declared for this Node; do not load one. Continue with the tools you have.';
    if (!allowedSkills.has(requested)) return `Skill "${requested}" is not declared for this Node. Declared: ${[...allowedSkills].join(', ')}.`;
  }
  return null;
}