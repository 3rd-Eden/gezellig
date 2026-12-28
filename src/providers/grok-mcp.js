// Grok starts this stdio MCP server. Only a Gezellig turn has a live bridge.
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

const endpoint = /^(\d{1,5})\/([0-9a-f-]{36})$/.exec(process.env.GEZELLIG_BRIDGE || '');
const server = new Server({ name: 'gezellig', version: '1' }, { capabilities: { tools: {} } });

async function relay({ method, params }, { signal }) {
  if (!endpoint) {
    if (method === 'tools/list') return { tools: [] };
    throw new Error('The Gezellig tool session is unavailable.');
  }
  const response = await fetch('http://127.0.0.1:' + endpoint[1] + '/' + method, {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: 'Bearer ' + endpoint[2], 'content-type': 'application/json' },
    body: JSON.stringify(params ?? {}),
    signal
  });
  if (!response.ok) throw new Error('The Gezellig tool session is unavailable.');

  return response.json();
}

server.setRequestHandler('tools/list', relay);
server.setRequestHandler('tools/call', relay);
await server.connect(new StdioServerTransport());
