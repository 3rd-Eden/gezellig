// The isolated app server accepts standalone functions only. Send common
// tools directly. For a large connector catalog, send the names once and
// let Codex request a schema before asking the client to execute the tool.
const directLimit = 32;

/** Build a per-turn Codex catalog. Only the editor can run a supplied tool. */
export function codexTools(tools = [], namespaces, turn) {
  const definitions = [];
  const handlers = new Map();
  const connectors = new Map();
  const groups = new Map();
  const loaded = new Set();

  for (const [index, tool] of tools.entries()) {
    const scope = namespaces?.get(tool.name);
    const group = scope?.namespace ?? scope;
    if (tools.length > directLimit && group) {
      connectors.set(tool.name, tool);
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(tool.name);
      continue;
    }

    // Codex reserves some of the names that clients use for tools.
    const name = ('client_' + index + '_' + tool.name.replace(/[^A-Za-z0-9_-]/g, '_')).slice(0, 64);
    definitions.push({
      type: 'function',
      name,
      description: tool.description || tool.name,
      inputSchema: tool.parameters
    });
    handlers.set(name, (args, id) => turn.call(tool.name, args, id));
  }

  if (connectors.size) {
    const index = Array.from(groups, ([group, names]) => group + ': ' + names.join(', ')).join('\n');
    const name = { type: 'string', description: 'Exact tool name from the list, without the group label.' };
    definitions.push(
      {
        type: 'function',
        name: 'editor_tool_schema',
        description:
          'Get the description and input schema of an editor tool. Available tools by group:\n' + index,
        inputSchema: { type: 'object', properties: { name }, required: ['name'], additionalProperties: false }
      },
      {
        type: 'function',
        name: 'editor_tool_call',
        description: 'Ask the editor to run a tool. First read its schema with editor_tool_schema.',
        inputSchema: {
          type: 'object',
          properties: { name, arguments: { type: 'object', additionalProperties: true } },
          required: ['name', 'arguments'],
          additionalProperties: false
        }
      }
    );
    handlers.set('editor_tool_schema', async function lookup(args) {
      const tool = connectors.get(args?.name);
      if (!tool) return { isError: true, content: 'Use an exact tool name from the list.' };
      loaded.add(tool.name);

      return { content: JSON.stringify(tool) };
    });
    handlers.set('editor_tool_call', async function request(args, id) {
      if (!loaded.has(args?.name))
        return { isError: true, content: 'Call editor_tool_schema for this tool first.' };
      if (!args.arguments || typeof args.arguments !== 'object' || Array.isArray(args.arguments)) {
        return { isError: true, content: 'Send the tool arguments as an object.' };
      }

      return turn.call(args.name, args.arguments, id);
    });
  }

  return { definitions, handlers };
}
