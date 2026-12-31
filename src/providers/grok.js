import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { launch, subscriptionChild, subscriptionEnvironment } from '../launch.js';
import { GatewayError } from '../errors.js';
import { grokAuthPath, grokEnvironment, openGrokTools } from './grok-tools.js';
import { checkAllowance, subscription } from './subscription.js';

const exec = promisify(execFile);
const catalog = fileURLToPath(new URL('./grok-models.js', import.meta.url));
const setup = 'Install Grok Build and run gezellig grok login.';
export const standardModels = new Set(['grok-4.7', 'grok-4.6', 'grok-4.5', 'composer-2.5']);

/** Use the first-party models shared by Grok Build and Cursor personal plans. */
export function createGrok(options = {}) {
  const env = {
    ...subscriptionEnvironment(options.env ?? process.env, /^(GROK_(BUILD_API|API|CLI_CHAT_PROXY|CODE_XAI_API|MODELS_|XAI_API|WS_)|XAI_|GITHUB_TOKEN|GH_TOKEN)/),
    GROK_CLAUDE_MCPS_ENABLED: '0',
    GROK_CURSOR_MCPS_ENABLED: '0',
    GROK_MANAGED_MCPS_ENABLED: '0',
    GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED: '0',
    GROK_WORKFLOWS: '0',
    GROK_BACKEND_SEARCH: '0',
    GROK_CURSOR_HOOKS_ENABLED: '0',
    GROK_CLAUDE_HOOKS_ENABLED: '0'
  };


  async function inspect(signal, environment = env) {
    const settings = { signal, env: environment, cwd: tmpdir() };
    let snapshot, list, auth;
    for (let attempt = 0; attempt < 2; attempt++) {
      let usage;
      try {
        [usage, list, auth] = await Promise.all([
          exec('grok', ['usage', '--json'], settings),
          attempt ? list : exec(process.execPath, [catalog], settings),
          attempt ? auth : grokAuthPath(env)
        ]);
      } catch (error) {
        if (signal.aborted && signal.reason?.name !== 'TimeoutError') signal.throwIfAborted();
        if (error.code === 'ENOENT') {
          throw new GatewayError(`Could not check Grok Build. ${setup}`, { status: 503, type: 'api_error' });
        }
        throw new GatewayError('Could not verify the Grok allowance. Run grok usage --json.', {
          status: 503, type: 'api_error', code: 'quota_unknown'
        });
      }
      snapshot = JSON.parse(usage.stdout);
      // The local service can return an incomplete report during startup.
      // Retry only the account read. Never retry a model turn here.
      if (!snapshot.partialFailure || signal.aborted) break;
    }
    const { plan, status, period, partialFailure, usedPercent, resetsAt, payAsYouGo } = snapshot;
    const verified =
      ['Plus', 'Premium', 'Super', 'Ultra'].includes(plan) &&
      period === 'weekly' &&
      status === 'ok' &&
      !partialFailure &&
      Number.isFinite(usedPercent) &&
      usedPercent >= 0 &&
      usedPercent <= 100;

    return {
      configured: status === 'ok',
      plan: verified ? plan : undefined,
      // The Plus plan fixes first-party models at standard speed. The CLI has no Fast override.
      standardSpeed: plan === 'Plus',
      tools: Boolean(auth),
      models: JSON.parse(list.stdout).filter(item => standardModels.has(item.id)),
      detail: verified
        ? `${plan}, shared Cursor and Grok allowance`
        : 'Check grok usage --json for plan coverage.',
      windows: verified ? [{ period, remaining: 100 - usedPercent, resetsAt, minutes: 10080 }] : [],
      overage: payAsYouGo?.mode,
      available: verified ? usedPercent < 100 : null
    };
  }

  async function run({ turn, model, tools, system, prompt, cwd, signal }) {
    const auth = await grokAuthPath(env);
    if (tools.length && !auth) {
      throw new GatewayError('This Grok configuration accepts text only.', { code: 'tools_unsupported' });
    }
    const environment = await grokEnvironment({ env, auth, cwd, tools, signal }).catch(
      function isolationFailed(error) {
        if (error instanceof GatewayError) throw error;
        signal.throwIfAborted();
        throw new GatewayError('Could not prepare an isolated Grok session. Check grok mcp list.', {
          status: 503,
          code: tools.length ? 'tools_unsupported' : 'provider_not_configured'
        });
      }
    );
    let account;
    try {
      account = await inspect(AbortSignal.any([signal, AbortSignal.timeout(30000)]), environment);
    } catch {
      signal.throwIfAborted();
      throw new GatewayError('Could not verify the Grok allowance. Run grok usage --json.', {
        status: 503,
        type: 'api_error',
        code: 'quota_unknown'
      });
    }
    signal.throwIfAborted();
    checkAllowance('Grok', account, model, options.policy);
    const bridge = tools.length ? await openGrokTools(tools, turn) : null;
    const permissions = bridge
      ? ['--disallowed-tools', 'read_file', '--allow', 'MCPTool(gezellig__*)']
      : ['--disallowed-tools', 'read_file,search_tool,use_tool'];
    let process;
    try {
      process = subscriptionChild(
        'grok',
        [
          '-p',
          '--verbatim',
          '--no-auto-update',
          '--model',
          model,
          '--max-turns',
          bridge ? '40' : '1',
          '--no-memory',
          '--no-subagents',
          '--disable-web-search',
          '--permission-mode',
          'dontAsk',
          '--tools',
          'read_file',
          ...permissions,
          '--output-format',
          'streaming-messages-json',
          '--include-partial-messages'
        ],
        {
          env: bridge ? { ...environment, GEZELLIG_BRIDGE: bridge.address } : environment,
          cwd
        },
        signal
      );
      const { child, lines } = process;
      signal.throwIfAborted();
      const guidance = bridge
        ? 'Use only tools from the gezellig MCP server. Find them with search_tool and call them with use_tool. ' +
          'They run in the client workspace. Use paths relative to that workspace or an absolute path given by the client. ' +
          'Never use the working directory of this Grok process as the client directory. Available names: ' +
          tools.map(item => 'gezellig__' + item.name).join(', ') +
          '.\n'
        : '';
      child.stdin.end(`Instructions:\n${guidance}${system}\n\nConversation:\n${prompt}\n`);
      let ready = false;
      for await (const line of lines) {
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          break;
        }
        if (!frame || typeof frame !== 'object') break;
        if (frame.type === 'system' && frame.subtype === 'init') {
          const expected = bridge ? ['search_tool', 'use_tool'] : [];
          const valid =
            frame.tools?.length === expected.length && expected.every(name => frame.tools.includes(name));
          const servers = frame.mcp_servers ?? [];
          const isolated = bridge
            ? servers.length === 1 && servers[0].name === 'gezellig'
            : servers.length === 0;
          if (frame.model !== model || !valid || !isolated) {
            throw new GatewayError(
              'Grok could not confirm the model and tool restrictions. Check grok mcp list.',
              { status: 503 }
            );
          }
          ready = true;
        }
        if (frame.type === 'stream_event' && frame.event?.delta?.type === 'text_delta' && ready) {
          turn.write(frame.event.delta.text);
        }
        if (frame.type === 'result') {
          if (!ready || frame.is_error || frame.subtype !== 'success') break;
          if (!turn.text) turn.write(frame.result);
          turn.tokens(frame.usage);

          return;
        }
      }
      signal.throwIfAborted();
      throw new GatewayError('Grok Build could not complete the request. Check grok usage --json.', {
        status: 502
      });
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      try {
        await process?.close();
      } finally {
        await bridge?.close();
      }
    }
  }

  const provider = subscription(
    {
      name: 'grok',
      label: 'Grok Build',
      setup,
      statusTimeout: 30000,
      inspect,
      run,
      supportsTools: async () => (await provider.status()).tools,
      login: () => launch('grok', ['login'], env)
    },
    options
  );

  return { ...provider, allowanceAliases: ['cursor'] };
}
