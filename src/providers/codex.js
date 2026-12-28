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
      run: request => codex({ ...request, env })
    },
    options
  );
}

// The Codex app-server stdio protocol uses one JSON object per line.
// https://developers.openai.com/codex/app-server/
async function codex({ env, cwd, signal, model, tools, namespaces, system, prompt, turn }) {
  const { child, lines, stop, close } = subscriptionChild(
    process.execPath,
    [codexCli(), 'app-server', '--listen', 'stdio://', '-c', 'model_provider="openai"'],
    { env, cwd },
    signal
  );
  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  const request = (method, params = {}) => send({ id: method, method, params });
  const models = [];
  const deltas = new Set();
  let threadId;
  let plan;

  try {
    signal.throwIfAborted();
    const { definitions, handlers } = codexTools(tools, namespaces, turn);
    request('initialize', {
      clientInfo: { name: 'gezellig', version: '1' },
      capabilities: { experimentalApi: true }
    });
    for await (const line of lines) {
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        throw failure(null, 'response');
      }
      if (!frame || typeof frame !== 'object') throw failure(null, 'response');
      const { id, method, params, result, error } = frame;
      if (error && id !== 'account/rateLimits/read') throw failure(error, id);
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
        request('account/read', { refreshToken: false });
      } else if (id === 'account/read') {
        if (result.account?.type !== 'chatgpt') return signedOut(setup, turn);
        plan = result.account.planType;
        request('model/list', { modelProvider: 'openai' });
      } else if (id === 'model/list') {
        for (const item of result.data) {
          if (!item.hidden && item.model)
            models.push({ id: item.model, name: item.displayName, default: item.isDefault });
        }
        if (result.nextCursor) request('model/list', { modelProvider: 'openai', cursor: result.nextCursor });
        else request('account/rateLimits/read');
      } else if (id === 'account/rateLimits/read') {
        const limits = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
        const windows = [limits?.primary, limits?.secondary]
          .filter(w => Number.isFinite(w?.usedPercent))
          .map(w => ({
            remaining: 100 - w.usedPercent,
            minutes: w.windowDurationMins,
            resetsAt: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : null
          }));
        const blocked = limits?.spendControlReached || windows.some(w => w.remaining <= 0);
        // A quota alias is a separate bucket; its normalModelSlug is display
        // metadata, not permission to spend for that normal model.
        const buckets = Object.entries(result?.rateLimitsByLimitId ?? {});
        if (!buckets.length && result?.rateLimits?.limitId) {
          buckets.push([result.rateLimits.limitId, result.rateLimits]);
        }
        const aliases = new Set(buckets.filter(([id]) => id !== 'codex').map(([id]) => id));
        const capped = result?.ordinaryUsageAllowed === false ? buckets.filter(([, bucket]) =>
          bucket.spendControlReached === false &&
          (bucket.rateLimitReachedType == null || bucket.rateLimitReachedType === 'rate_limit_reached') &&
          [bucket.primary, bucket.secondary].some(window =>
            window?.usedPercent >= 100 && Number.isFinite(window.resetsAt) && window.resetsAt * 1000 > Date.now()
          )
        ) : [];
        const cappedModels = models.filter(item => capped.some(([id]) =>
          id === 'codex' ? !aliases.has(item.id) : id === item.id
        )).map(item => item.id);
        const capResets = capped.flatMap(([, bucket]) => [bucket.primary, bucket.secondary])
          .filter(window => window?.usedPercent >= 100 && window.resetsAt * 1000 > Date.now())
          .map(window => window.resetsAt * 1000);
        const account = {
          configured: true,
          detail: 'ChatGPT ' + plan,
          models,
          windows,
          cappedModels,
          cappedUntil: capResets.length ? Math.min(...capResets) : null,
          available: blocked ? false : (result?.ordinaryUsageAllowed ?? null)
        };
        if (!turn) return account;
        checkAllowance('Codex', account, model);
        request('thread/start', {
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
        request('turn/start', { threadId, input: [{ type: 'text', text: prompt }], serviceTier: null });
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
        } else if (method === 'turn/completed') {
          if (params.turn.status !== 'completed') throw failure(params.turn.error, 'turn');

          return;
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

function failure(error, operation) {
  const reason = error?.codexErrorInfo ?? error?.data?.codexErrorInfo;
  if (reason === 'usageLimitExceeded') {
    return new GatewayError('Codex reached its usage limit. Check gezellig usage.', {
      status: 429,
      type: 'rate_limit_error',
      code: 'codex_usage_limit'
    });
  }
  if (reason === 'unauthorized') {
    return new GatewayError(setup, { status: 401, type: 'authentication_error' });
  }

  return new GatewayError(`Codex could not complete ${operation}. Check the model and run gezellig doctor.`, {
    status: 502,
    type: 'api_error',
    code: 'codex_failed'
  });
}
