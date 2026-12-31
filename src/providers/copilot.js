import { tmpdir } from 'node:os';
import { INFER_TIMEOUT_MS } from '../constants.js';
import { launch, subscriptionEnvironment } from '../launch.js';
import { GatewayError } from '../errors.js';
import { checkAllowance, signedOut, subscription } from './subscription.js';

const setup = 'Install the Copilot CLI and run gezellig copilot login.';

/** Use the signed-in Copilot account and its premium interaction allowance. */
export function createCopilot(options = {}) {
  const env = subscriptionEnvironment(options.env ?? process.env, /^(GITHUB_TOKEN|GH_TOKEN|GITHUB_COPILOT_)/);

  async function connect({ signal, cwd = tmpdir(), model, tools, system, prompt, turn }) {
    const { CopilotClient, RuntimeConnection } = await import('@microsoft/copilot-sdk');
    const client = new CopilotClient({
      mode: 'coding-agent',
      github: { useLoggedInUser: true },
      runtime: RuntimeConnection.forSpawnedStdio({ env, workingDirectory: cwd })
    });
    const stop = () => client.forceStop().catch(function alreadyStopped() {});
    signal.addEventListener('abort', stop, { once: true });
    try {
      signal.throwIfAborted();
      await client.start();
      const auth = await client.getAuthStatus();
      if (!auth.isAuthenticated || auth.authType !== 'user') return signedOut(setup, turn);
      const [catalog, { quotaSnapshots }] = await Promise.all([
        client.listModels(),
        client.rpc.account.getQuota({})
      ]);
      const quota = quotaSnapshots?.premium_interactions;
      const models = catalog.flatMap(function includedModel(item) {
        if (
          item.provider?.kind !== 'copilot' ||
          (item.policy && item.policy.state !== 'enabled') ||
          /fast|^(auto|default|router|fusion)(?:$|[-_.])/i.test(item.id) ||
          !(quota?.tokenBasedBilling === true
            ? item.billing?.tokenPrices?.batchSize > 0
            : Number.isFinite(item.billing?.multiplier) && item.billing.multiplier >= 0)
        ) return [];

        // The SDK exposes a picker category and context limit even when it omits the summary.
        const category = {
          lightweight: 'Quick edits and simple tasks',
          versatile: 'Everyday coding and analysis',
          powerful: 'Complex coding and reasoning'
        }[item.modelPickerCategory];
        const context = item.capabilities?.limits?.max_context_window_tokens;
        const limits = context > 0 ? context.toLocaleString('en-US') + ' tokens of model context' : '';
        const description = item.description || [category, limits].filter(Boolean).join(' · ');

        return [{ id: item.id, name: item.name, description }];
      });
      const { remainingPercentage, entitlementRequests, usedRequests } = quota ?? {};
      const known =
        quota?.isUnlimitedEntitlement === false &&
        Number.isFinite(entitlementRequests) &&
        entitlementRequests > 0 &&
        Number.isFinite(usedRequests) &&
        usedRequests >= 0 &&
        Number.isFinite(remainingPercentage) &&
        remainingPercentage >= 0 &&
        remainingPercentage <= 100;
      const remaining = known
        ? Math.max(0, Math.min(remainingPercentage, 100 * (1 - usedRequests / entitlementRequests)))
        : null;
      const account = {
        configured: true,
        models,
        detail: 'Copilot premium interactions',
        windows: known ? [{ period: 'monthly', remaining, resetsAt: quota.resetDate }] : [],
        overage: quota?.overageAllowedWithExhaustedQuota,
        available: known ? quota.hasQuota !== false && remaining > 0 : null
      };
      if (!turn) return account;
      checkAllowance('Copilot', account, model, options.policy);
      const session = await client.createSession({
        model,
        workingDirectory: cwd,
        enableConfigDiscovery: false,
        state: { infiniteSessions: { enabled: false }, memory: { enabled: false } },
        systemMessage: { mode: 'replace', content: system },
        events: { streaming: true, includeSubAgentStreamingEvents: false },
        tools: {
          availableTools: tools.map(tool => 'custom:' + tool.name),
          excludedTools: ['builtin:*', 'mcp:*'],
          definitions: tools.map(tool => ({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            overridesBuiltInTool: true,
            skipPermission: true,
            async handler(args, context) {
              context.signal?.throwIfAborted();
              const result = await turn.call(tool.name, args, context.toolCallId);

              return { textResultForLlm: result.content, resultType: result.isError ? 'failure' : 'success' };
            }
          }))
        }
      });
      session.on('assistant.message_delta', event => turn.write(event.data.deltaContent));
      session.on('assistant.usage', event => turn.tokens(event.data));
      const response = await session.sendAndWait({ prompt }, INFER_TIMEOUT_MS);
      if (!turn.text) turn.write(response?.data.content);
      if (!turn.text) throw new GatewayError('Copilot returned no text.', { status: 502 });
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError('Could not reach Copilot. Check copilot login and run gezellig doctor.', {
        status: 503,
        type: 'api_error'
      });
    } finally {
      signal.removeEventListener('abort', stop);
      await stop();
    }
  }

  return subscription(
    {
      name: 'copilot',
      label: 'GitHub Copilot',
      setup,
      login: () => launch('copilot', ['login'], env),
      inspect: signal => connect({ signal }),
      run: connect
    },
    options
  );
}
