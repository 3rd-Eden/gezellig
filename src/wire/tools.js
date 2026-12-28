/** Read a client tool as the provider’s function definition. */
export function toolDefinition(tool, dialect) {
  if (dialect === 'messages') {
    if (!tool?.name) return null;

    return {
      name: tool.name,
      description: tool.description || '',
      parameters: tool.input_schema || { type: 'object', properties: {} }
    };
  }

  if (dialect === 'responses') {
    if (tool?.type === 'custom' && tool.name) {
      return {
        name: tool.name,
        description: [tool.description, 'Send the complete raw text as input.', tool.format?.definition].filter(Boolean).join('\n'),
        parameters: {
          type: 'object', properties: { input: { type: 'string' } },
          required: ['input'], additionalProperties: false
        }
      };
    }
    if (tool?.type && tool.type !== 'function') return null;
    const name = tool?.name || tool?.function?.name;
    if (!name) return null;

    return {
      name,
      description: tool.description || tool.function?.description || '',
      parameters: tool.parameters || tool.function?.parameters || { type: 'object', properties: {} }
    };
  }

  const fn = tool?.type === 'function' || tool?.function ? tool.function || tool : tool;
  if (!fn?.name) return null;

  return {
    name: fn.name,
    description: fn.description || '',
    parameters: fn.parameters || { type: 'object', properties: {} }
  };
}

/** Read the members of a client namespace. */
export function toolMembers(tool) {
  if (Array.isArray(tool?.tools)) return tool.tools;
  if (Array.isArray(tool?.functions)) return tool.functions;

  return [];
}
