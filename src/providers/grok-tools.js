import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Fastify from 'fastify';
import { GatewayError } from '../errors.js';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('./grok-mcp.js', import.meta.url));

/**
 * Let Grok manage authentication. Keep the original home for managed
 * settings and external sign-in methods, which support text requests only.
 */
export async function grokAuthPath(env) {
  if (env.GROK_CONFIG || env.GROK_CONFIG_PATH || env.GROK_AUTH || env.GROK_AUTH_PROVIDER_COMMAND) return;
  const home = env.GROK_HOME || join(env.HOME || homedir(), '.grok');
  const auth = resolve(env.GROK_AUTH_PATH || join(home, 'auth.json'));
  const file = await stat(auth).catch(function unavailable() {});
  if (!file?.isFile()) return;
  for (const name of ['managed_config.toml', 'requirements.toml']) {
    const result = await stat(join(home, name)).catch(function missing(error) {
      return error;
    });
    if (result.code !== 'ENOENT') return;
  }

  return auth;
}

/** Give one Grok invocation its own settings and, if requested, one stdio server. */
export async function grokEnvironment({ env, cwd, auth, tools, signal }) {
  if (!auth) return env;
  const home = join(cwd, 'grok-home');
  const settings = { ...env, GROK_HOME: home, GROK_AUTH_PATH: auth };
  await mkdir(home, { mode: 0o700 });
  if (!tools.length) return settings;

  const config = [
    '[mcp_servers.gezellig]',
    'command = ' + JSON.stringify(process.execPath),
    'args = [' + JSON.stringify(script) + ']',
    'enabled = true',
    '[mcp_servers.gezellig.env]',
    'GEZELLIG_BRIDGE = "${GEZELLIG_BRIDGE:-idle}"',
    ''
  ].join('\n');
  await writeFile(join(home, 'config.toml'), config, { flag: 'wx', mode: 0o600 });
  const { stdout } = await exec('grok', ['mcp', 'list', '--json'], {
    env: settings,
    cwd,
    signal,
    timeout: 10000
  });
  const active = JSON.parse(stdout).filter(server => server.enabled);
  if (
    active.length !== 1 ||
    active[0].name !== 'gezellig' ||
    active[0].command !== process.execPath ||
    active[0].args?.length !== 1 ||
    active[0].args[0] !== script
  ) {
    throw new GatewayError('Grok could not isolate the editor tools.', { code: 'tools_unsupported' });
  }

  return settings;
}

/** Relay only the current editor's tool definitions and results to one Grok process. */
export async function openGrokTools(tools, turn) {
  const token = randomUUID();
  const server = Fastify({ logger: false, bodyLimit: 25 * 1024 * 1024 });
  server.addHook('onRequest', async function authorize(request, reply) {
    if (request.headers.origin || request.headers.authorization !== 'Bearer ' + token) {
      return reply.code(403).send();
    }
  });
  server.post('/tools/list', async () => ({
    tools: tools.map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters
    }))
  }));
  server.post('/tools/call', async function call(request, reply) {
    const tool = tools.find(item => item.name === request.body?.name);
    if (!tool) return reply.code(404).send();
    const result = await turn.call(tool.name, request.body.arguments ?? {});

    return { content: [{ type: 'text', text: result.content }], isError: Boolean(result.isError) };
  });
  await server.listen({ host: '127.0.0.1', port: 0 });

  return {
    address: server.server.address().port + '/' + token,
    async close() {
      server.server.closeAllConnections();
      await server.close();
    }
  };
}
