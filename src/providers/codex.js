import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { launch, subscriptionChild, subscriptionEnvironment } from '../launch.js';
import { GatewayError } from '../errors.js';
import { codexTools } from './codex-tools.js';
import { checkAllowance, signedOut, subscription } from './subscription.js';

const setup = 'Run gezellig codex login and sign in with ChatGPT.';
/** Resolve the bundled Codex executable when it is needed. */
export const codexCli = () => fileURLToPath(import.meta.resolve('@openai/codex/bin/codex.js'));

/** Use the bundled app server for both discovery and isolated ChatGPT turns. */
export function createCodex(options = {}) {
  const env = subscriptionEnvironment(options.env ?? process.env, /^CODEX_(API|BASE|THREAD)/);

  return subscription(
    {
      name: 'codex',
      label: 'Codex',
      setup,
      login: () => launch(process.execPath, [codexCli(), 'login'], env),
      inspect: signal => codex({ signal, env, cwd: tmpdir() }),
      run: request => codex({ ...request, env, policy: options.policy })
    },
    options
  );
}

// The Codex app-server stdio protocol uses one JSON object per line.
// https://developers.openai.com/codex/app-server/
async function codex({ env, cwd, signal, model, tools, namespaces, system, prompt, turn, policy }) {
  const { child, lines, stop, close } = subscriptionChild(
    process.execPath,
    [codexCli(), 'app-server', '--listen', 'stdio://', '-c', 'model_provider="openai"'],
    { env, cwd },
    signal
  );
  // Use the method as the request ID. Pass notifications and tool replies through unchanged.
  function send(message, params = {}) {
    const frame = typeof message === 'string' ? { id: message, method: message, params } : message;
    child.stdin.write(JSON.stringify(frame) + '\n');
  }
  const models = [];
  const deltas = new Set();
  let threadId;
  let plan;

  try {
    signal.throwIfAborted();
    const { definitions, handlers } = codexTools(tools, namespaces, turn);
    send('initialize', {
      clientInfo: { name: 'gezellig', version: '1' },
      capabilities: { experimentalApi: true }
    });
    for await (const line of lines) {
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        frame = null;
      }
      const { id, method, params, result, error } = frame ?? {};
      const invalid = !frame || typeof frame !== 'object';
      const requestFailed = error && id !== 'account/rateLimits/read';
      const turnEnded = id == null && method === 'turn/completed' && threadId && params?.threadId === threadId;
      if (invalid || requestFailed || (turnEnded && params.turn?.status !== 'completed')) {
        const cause = error ?? params?.turn?.error;
        const reason = cause?.codexErrorInfo ?? cause?.data?.codexErrorInfo;
        if (reason === 'usageLimitExceeded') {
          throw new GatewayError('Codex reached its usage limit. Check gezellig usage.', {
            status: 429,
            type: 'rate_limit_error',
            code: 'codex_usage_limit'
          });
        }
        if (reason === 'unauthorized') {
          throw new GatewayError(setup, { status: 401, type: 'authentication_error' });
        }
        const operation = invalid ? 'response' : turnEnded ? 'turn' : id;
        throw new GatewayError(`Codex could not complete ${operation}. Check the model and run gezellig doctor.`, {
          status: 502,
          type: 'api_error',
          code: 'codex_failed'
        });
      }
      if (turnEnded) return;
      if (method && id != null) {
        if (method !== 'item/tool/call' || params.threadId !== threadId || !handlers.has(params.tool)) {
          send({ id, error: { code: -32601, message: 'Tool not available.' } });
          continue;
        }
        // Keep reading. A single model response can request several tools.
        handlers
          .get(params.tool)(params.arguments, params.callId)
          .then(function answer(output) {
            if (!signal.aborted)
              send({
                id,
                result: {
                  success: !output.isError,
                  contentItems: [{ type: 'inputText', text: output.content }]
                }
              });
          })
          .catch(stop);
        continue;
      }

      if (id === 'initialize') {
        send({ method: 'initialized' });
        send('account/read', { refreshToken: false });
      } else if (id === 'account/read') {
        if (result.account?.type !== 'chatgpt') return signedOut(setup, turn);
        plan = result.account.planType;
        send('model/list', { modelProvider: 'openai' });
      } else if (id === 'model/list') {
        for (const item of result.data) {
          if (!item.hidden && item.model)
            models.push({ id: item.model, name: item.displayName, description: item.description, default: item.isDefault });
        }
        if (result.nextCursor) send('model/list', { modelProvider: 'openai', cursor: result.nextCursor });
        else send('account/rateLimits/read');
      } else if (id === 'account/rateLimits/read') {
        const limits = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
        const buckets = Object.entries(result?.rateLimitsByLimitId ?? {});
        if (!buckets.length && result?.rateLimits?.limitId) {
          buckets.push([result.rateLimits.limitId, result.rateLimits]);
        }

        // A quota alias has its own bucket even when the main Codex quota is exhausted.
        const quotas = new Map([['codex', limits]]);
        const capped = new Set();
        const now = Date.now();
        let cappedUntil = null;
        for (const [id, bucket] of buckets) {
          if (id !== 'codex' && models.some(model => model.id === id)) quotas.set(id, bucket);
          if (result?.ordinaryUsageAllowed !== false || bucket.spendControlReached !== false) continue;
          if (bucket.rateLimitReachedType != null && bucket.rateLimitReachedType !== 'rate_limit_reached') continue;
          for (const window of [bucket.primary, bucket.secondary]) {
            const exhausted = window?.usedPercent >= 100;
            if (!exhausted || !Number.isFinite(window.resetsAt)) continue;
            const reset = window.resetsAt * 1000;
            if (reset <= now) continue;
            capped.add(id);
            if (cappedUntil === null || reset < cappedUntil) cappedUntil = reset;
          }
        }
        const cappedModels = [];
        for (const { id } of models) {
          const bucket = quotas.has(id) ? id : 'codex';
          if (capped.has(bucket)) cappedModels.push(id);
        }

        const periods = Object.create(null);
        for (const [id, quota] of quotas) {
          periods[id] = [];
          for (const window of [quota?.primary, quota?.secondary]) {
            if (!Number.isFinite(window?.usedPercent)) continue;
            periods[id].push({
              remaining: 100 - window.usedPercent,
              minutes: window.windowDurationMins,
              resetsAt: window.resetsAt ? new Date(window.resetsAt * 1000).toISOString() : null
            });
          }
        }
        const { codex: windows, ...modelWindows } = periods;
        const blocked = limits?.spendControlReached || windows.some(w => w.remaining <= 0);
        const account = {
          configured: true,
          detail: 'ChatGPT ' + plan,
          models,
          windows,
          modelWindows: quotas.size > 1 ? modelWindows : undefined,
          cappedModels,
          cappedUntil,
          available: blocked ? false : (result?.ordinaryUsageAllowed ?? null)
        };
        if (!turn) return account;
        checkAllowance('Codex', account, model, policy);
        send('thread/start', {
          cwd,
          model,
          modelProvider: 'openai',
          allowProviderModelFallback: false,
          approvalPolicy: 'never',
          sandbox: 'read-only',
          ephemeral: true,
          serviceTier: null,
          environments: [],
          isolatedDynamicTools: true,
          baseInstructions: system,
          developerInstructions: 'Use only the supplied tools. The client executes each tool.',
          dynamicTools: definitions
        });
      } else if (id === 'thread/start') {
        if (
          !result.isolatedDynamicTools ||
          result.modelProvider !== 'openai' ||
          result.model !== model ||
          result.sandbox?.type !== 'readOnly' ||
          ![null, 'default'].includes(result.serviceTier)
        ) {
          throw new GatewayError('Codex did not confirm an isolated, standard-speed turn.', { status: 503 });
        }
        threadId = result.thread.id;
        send('turn/start', { threadId, input: [{ type: 'text', text: prompt }], serviceTier: null });
      } else if (threadId && params?.threadId === threadId) {
        if (method === 'item/agentMessage/delta') {
          deltas.add(params.itemId);
          turn.write(params.delta);
        } else if (
          method === 'item/completed' &&
          params.item.type === 'agentMessage' &&
          !deltas.has(params.item.id)
        ) {
          turn.write(params.item.text);
        } else if (method === 'thread/tokenUsage/updated') {
          turn.tokens(params.tokenUsage?.last);
        }
      }
    }
    signal.throwIfAborted();
    throw new GatewayError(
      'Codex closed the connection. Check the bundled Codex installation and run gezellig doctor.',
      {
        status: 502,
        type: 'api_error'
      }
    );
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    await close();
  }
}
