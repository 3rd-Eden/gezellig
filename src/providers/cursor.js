import { join } from 'node:path';
import { agentTurns } from './agent.js';
import { asGatewayError, GatewayError } from '../errors.js';
import { standardModels } from './grok.js';

/** Use a Cursor SDK key to list models and run isolated agents. */
export function createCursor({
  sdk: injectedSdk,
  store,
  env = process.env,
  parkTimeoutMs,
  scratchDir
} = {}) {

  async function activeSdk() {
    if (typeof injectedSdk === 'function') return injectedSdk();
    if (injectedSdk?.Agent && injectedSdk?.Cursor) return injectedSdk;
    throw new GatewayError('Cursor SDK is unavailable.', { status: 502, type: 'api_error' });
  }

  async function configured() {
    try {
      await resolveCursorKey(store, env);
    } catch (error) {
      if (error instanceof GatewayError && error.statusCode === 401) return false;
      throw error;
    }

    return typeof injectedSdk === 'function' || Boolean(injectedSdk?.Agent && injectedSdk?.Cursor?.models?.list);
  }

  async function list(catalog) {
    const items = Array.isArray(catalog) ? catalog : [];
    const apiKey = await resolveCursorKey(store, env);
    const client = await activeSdk();
    let models;
    try {
      models = await client.Cursor.models.list({ apiKey });
    } catch (error) {
      throw asGatewayError(error, apiKey);
    }
    for (const model of models) {
      if (!model?.id) continue;
      items.push({
        id: `cursor/${model.id}`,
        object: 'model',
        owned_by: 'cursor',
        display_name: model.displayName || model.id,
        description: model.description
      });
    }

    return items;
  }

  async function run({ model, system, prompt, tools, turn, cwd, signal }) {
    const apiKey = await resolveCursorKey(store, env);
    const sdk = await activeSdk();
    const local = { cwd, settingSources: [], loadParentRules: false };
    if (sdk.JsonlLocalAgentStore) local.store = new sdk.JsonlLocalAgentStore(join(cwd, '.cursor-store'));
    if (tools.length) {
      local.customTools = Object.fromEntries(tools.map(tool => [tool.name, {
        description: tool.description || '',
        inputSchema: tool.parameters ?? { type: 'object', properties: {} },
        async execute(args, context) {
          context?.signal?.throwIfAborted();
          const result = await turn.call(tool.name, args, context?.toolCallId);
          if (!result.isError) return result.content ?? '';

          return { content: [{ type: 'text', text: result.content }], isError: true };
        }
      }]));
    }
    let agent;
    let task;
    const cancel = () => task?.cancel().catch(function alreadyFinished() {});
    try {
      const selection = { id: model };
      if (standardModels.has(model)) selection.params = [{ id: 'fast', value: 'false' }];
      // The SDK exposes local callbacks through its MCP tool group.
      agent = await sdk.Agent.create({
        apiKey, model: selection, systemPrompt: system, local,
        tools: tools.length ? ['mcp'] : [], mcpServers: {}
      });
      signal.throwIfAborted();
      signal.addEventListener('abort', cancel, { once: true });
      task = await agent.send(prompt, {
        onDelta({ update }) {
          if (!turn.output || !update) return;
          if (update.type === 'text-delta') turn.write(update.text);
          if (update.type === 'thinking-delta' && update.text) turn.output.enqueue({ type: 'reasoning', text: update.text });
          if (update.type === 'token-delta') turn.count += Number(update.tokens) || 0;
          if (update.type === 'model-call-completed' || update.type === 'turn-ended') {
            turn.count = Math.max(turn.count, Number(update.usage?.outputTokens) || 0);
            if (update.type === 'turn-ended') turn.tokens(update.usage);
          }
        }
      });
      if (signal.aborted) cancel();
      const result = await task.wait();
      if (['error', 'cancelled'].includes(result?.status)) throw new Error(result.error?.message || 'Cursor run failed.');
      turn.tokens(result?.usage);
    } catch (error) {
      throw asGatewayError(error, apiKey);
    } finally {
      signal.removeEventListener('abort', cancel);
      await agent?.[Symbol.asyncDispose]?.();
    }
  }

  return {
    name: 'cursor',
    label: 'Cursor',
    summary: 'Save a Cursor API key.',
    setup: 'Run gezellig cursor key --stdin with a Cursor API key.',
    billing: 'Cursor SDK key',
    legacy: Boolean(env.CURSOR_API_KEY),
    async login() {
      const client = await activeSdk();
      const { apiKey, apiKeyExpiresAtMs } = await client.Cursor.auth.login({ store: null, apiKeyName: 'Gezellig' });
      await store.set('cursor', { apiKey, expiresAt: apiKeyExpiresAtMs });
    },
    acceptsKey: true,
    configured,
    list,
    ...agentTurns(run, { parkTimeoutMs, scratchDir })
  };
}

/** Resolve an explicit environment key or a stored Cursor key that has not expired. */
export async function resolveCursorKey(store, env) {
  const fromEnv = typeof env?.CURSOR_API_KEY === 'string' ? env.CURSOR_API_KEY.trim() : '';
  if (fromEnv) return fromEnv;
  let record;
  try {
    record = await store?.get?.('cursor');
  } catch {
    throw new GatewayError('Could not read the Cursor API key.', { status: 502, type: 'api_error' });
  }
  if (record?.expiresAt && record.expiresAt <= Date.now()) {
    throw new GatewayError('Cursor key expired. Run gezellig cursor login.', { status: 401 });
  }
  if (record && typeof record === 'object' && !Array.isArray(record) && typeof record.apiKey === 'string') {
    const apiKey = record.apiKey.trim();
    if (apiKey) return apiKey;
  }
  throw new GatewayError('Cursor API key is not configured. Run gezellig cursor key.', {
    status: 401,
    type: 'authentication_error',
    code: 'cursor_api_key'
  });
}
