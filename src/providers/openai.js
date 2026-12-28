import { randomUUID } from 'node:crypto';
import * as z from 'zod/mini';
import { GatewayError } from '../errors.js';
import { agentTurns } from './agent.js';
import { accountCatalog } from './interface.js';

const models = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'];
const baseURL = 'https://api.openai.com/v1';
// Prices per million tokens become nanodollars per token after multiplying by 1000.
const unitsPerDollar = 1_000_000_000;
const minimumOutput = 16;
// All four listed models document a 128,000-token output limit.
const maximumOutput = 128_000;
const expirySchema = z.union([
  z.iso.date(),
  ...[0, 1, 2, 3].map(precision => z.iso.datetime({ offset: true, precision }))
]);
const spendRejections = new Set([
  'insufficient_quota',
  'billing_hard_limit_reached',
  'billing_not_active',
  'credit_balance_exhausted',
  'api_key_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_spend_limit_exceeded',
  'organization_usage_limit_exceeded'
]);
const setup = 'Run gezellig openai budget on a terminal with a dedicated project key.';
const help = {
  description: [
    'Platform API requests can incur charges. Use a dedicated project key.',
    'Confirm the initial USD amount and exact expiry in Platform Billing. The limit is a local estimate.',
    'Automatic fallback requires a confirmed Codex cap on a compatible non-Codex client. Codex clients cannot use this benefit.',
    'Use a terminal for guided setup. For pipes, supply the amount, expiry and --stdin.'
  ],
  examples: [
    'gezellig openai after-codex',
    'gezellig openai budget',
    'gezellig openai budget <usd> <expiry> --stdin',
    'gezellig openai after-codex off'
  ],
  flags: { '--stdin': ['Read the dedicated project key from stdin.'] }
};

/** Create a Platform provider with a separately stored, locally limited allowance. */
export function createOpenAI({ store, fetch: fetchImpl = globalThis.fetch, ...options } = {}) {
  let snapshot;
  let expires = 0;
  let snapshotId;
  const lifetime = new AbortController();
  const turns = agentTurns(
    platformTurn.bind(null, store, fetchImpl),
    { ...options, scratchDir: false, limitOutput: false }
  );

  async function afterCodex() {
    const record = await store?.get('openai');

    return authorized(record) ? (record.grant.afterCodex ?? null) : null;
  }

  async function status({ signal } = {}) {
    const record = await store?.get('openai');
    const grant = record?.grant;
    const credit = grant
      ? {
          limitUsd: grant.limit / unitsPerDollar,
          remainingUsd: Math.max(0, grant.limit - grant.spent - grant.held) / unitsPerDollar,
          heldUsd: grant.held / unitsPerDollar,
          expiresAt: grant.expiresAt,
          source: 'local-estimate'
        }
      : null;
    const account = {
      configured: Boolean(record?.apiKey && grant),
      available: false,
      models: [],
      credit,
      afterCodex: authorized(record) ? (grant.afterCodex ?? null) : null,
      detail: 'Local estimate only. Confirm credits in OpenAI Platform Billing.'
    };
    if (!account.configured) return { ...account, detail: setup };
    if (!authorized(record))
      return {
        ...account,
        detail: 'Local OpenAI allowance expired, exhausted or disabled. Check Platform Billing.'
      };
    if (!snapshot || expires <= Date.now() || snapshotId !== grant.id) {
      snapshotId = grant.id;
      expires = Date.now() + 15000;
      snapshot = (async function checkModels() {
        try {
          const client = await platformClient(record.apiKey, fetchImpl);
          const found = new Set();
          const lookup = AbortSignal.any([
            lifetime.signal,
            AbortSignal.timeout(5000),
            ...(signal ? [signal] : [])
          ]);
          for await (const item of client.models.list({ signal: lookup, timeout: 5000 })) found.add(item.id);
          const listed = [];
          for (const id of models) {
            if (found.has(id)) listed.push({ id, default: id === models[0] });
          }

          return listed;
        } catch {
          expires = Date.now() + 3000;

          return null;
        }
      })();
    }
    const listed = await snapshot;
    if (!listed) return { ...account, catalogError: true, detail: 'Could not check OpenAI Platform model access. Check the project key and run gezellig doctor.' };

    return { ...account, models: listed, available: listed.length > 0 };
  }

  return {
    name: 'openai',
    label: 'OpenAI Platform',
    billing: 'platform',
    acceptsKey: true,
    setup,
    help,
    command: commandOpenAI,
    afterCodex,
    status,
    pendingRun: turns.pendingRun,
    async infer(request, meta) {
      const record = await store?.get('openai');
      permitted(record, request.model, request.automatic);
      const scope = meta?.scope ?? {};
      const parked = turns.pendingRun(request);
      if ((scope.grantId && scope.grantId !== record.grant.id) ||
          (parked?.scope?.grantId && parked.scope.grantId !== record.grant.id)) {
        throw new GatewayError('OpenAI allowance changed. Start a new conversation.', {
          status: 409, code: 'platform_grant_changed'
        });
      }
      scope.grantId = record.grant.id;
      if (!models.includes(request.model))
        throw new GatewayError('Unknown OpenAI Platform model. Run gezellig models.', {
          status: 404,
          code: 'model_not_found'
        });
      const account = await status({ signal: meta?.signal });
      if (account.catalogError) {
        throw new GatewayError(account.detail, { status: 503, type: 'api_error', code: 'quota_unknown' });
      }
      if (!account.models.some(item => item.id === request.model)) {
        throw new GatewayError('OpenAI project key does not list this model. Run gezellig models.', {
          status: 404,
          code: 'model_not_found'
        });
      }

      return turns.infer(request, { ...meta, scope });
    },
    ...accountCatalog('openai', status),
    async dispose() {
      lifetime.abort();
      await turns.dispose();
    }
  };
}

function authorized(record, allowHeld = false) {
  const grant = record?.grant;

  return Boolean(
    record?.apiKey &&
      grant &&
      !grant.disabled &&
      Number.isSafeInteger(grant.limit) &&
      Number.isSafeInteger(grant.spent) &&
      Number.isSafeInteger(grant.held) &&
      grant.limit > 0 &&
      grant.spent >= 0 &&
      grant.held >= 0 &&
      typeof grant.id === 'string' &&
      (allowHeld ? grant.limit >= grant.spent + grant.held : grant.limit > grant.spent + grant.held) &&
      Date.parse(grant.expiresAt) > Date.now()
  );
}

async function commandOpenAI({ store, positionals, key, readKey, io, stdout, interactive, writeOut, writeErr }) {
  if (interactive && positionals.length === 2 && ['budget', 'after-codex'].includes(positionals[1])) {
    const { group, text, password, confirm, isCancel } = await import('@clack/prompts');
    const streams = { input: io.stdin ?? process.stdin, output: stdout };
    const current = await store.get('openai');
    const active = current?.grant && Date.parse(current.grant.expiresAt) > Date.now();
    writeOut(
      'Platform API requests can incur charges. Use a dedicated project key. Confirm the initial USD amount and exact expiry in Platform Billing. This is a local estimate.'
    );
    if (positionals[1] === 'after-codex') {
      writeOut('Automatic fallback applies only after a confirmed Codex cap on compatible non-Codex clients. Codex clients cannot use this benefit.');
    }
    if (active) {
      writeOut('For the same key, the limit is the total ceiling for the current allowance. Existing usage remains counted; it is not new credit.');
    }
    const answers = await group({
      amount: () => text({
        ...streams,
        message: active ? 'Total USD ceiling' : 'Confirmed initial USD amount',
        validate: function validateAmount(value) {
          return Number.isFinite(budgetCents(value))
            ? undefined : 'Enter a positive USD amount to cents.';
        }
      }),
      expiry: ({ results }) => isCancel(results.amount) ? undefined : text({
        ...streams,
        message: 'Confirmed expiry (YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss[.SSS]Z or with ±HH:mm)',
        validate: value => Date.parse(parseExpiry(value)) > Date.now()
          ? undefined : 'Enter a future ISO timestamp with timezone.'
      }),
      approved: function confirmAllowance({ results }) {
        if (!results.expiry || isCancel(results.expiry)) return undefined;

        const model = 'openai/' + models[0];
        const target = positionals[1] === 'after-codex' ? 'Model: ' + model + ' · ' : '';
        writeOut(target + 'Total limit: $' + (budgetCents(results.amount) / 100).toFixed(2) + ' · Expiry: ' + parseExpiry(results.expiry));

        return confirm({
          ...streams,
          message: 'Allow Platform API charges within this local estimate?',
          initialValue: false
        });
      },
      key: ({ results }) => results.approved !== true ? undefined : password({
        ...streams,
        message: 'Dedicated OpenAI project key',
        validate: value => validKey(value) ? undefined : 'Enter a dedicated project key.'
      })
    });
    if (!answers.key || isCancel(answers.key)) {
      writeErr('Setup canceled. The previous allowance is unchanged.');

      return 1;
    }
    key = answers.key;
    positionals = [...positionals, answers.amount, answers.expiry];
  }
  const [, action, amount, expiry, model, ...extra] = positionals;
  const usage =
    'Use gezellig openai budget <usd> <expiry> [--stdin], after-codex <usd> <expiry> [openai/model] [--stdin], after-codex off, or key --stdin.';
  if (action === 'key') {
    if (positionals.length === 2 && readKey) key = await readKey();
    if (positionals.length !== 2 || !validKey(key)) {
      writeErr('Use gezellig openai key --stdin with a dedicated project key without whitespace.');

      return 1;
    }
    await store.lock('openai', async lease => {
      const current = await lease.get();
      if (current?.apiKey !== key.trim()) await lease.set({ apiKey: key.trim() });
    });
    writeOut('Saved the OpenAI project key. Configure a fresh budget to enable spending.');

    return 0;
  }
  if (action === 'after-codex' && amount === 'off' && positionals.length === 3 && key == null && !readKey) {
    await store.lock('openai', async lease => {
      const record = await lease.get();
      if (record?.grant) {
        record.grant.afterCodex = null;
        await lease.set(record);
      }
    });
    writeOut('Disabled the OpenAI fallback. The direct budget is unchanged.');

    return 0;
  }
  if (
    !['budget', 'after-codex'].includes(action) ||
    extra.length ||
    (action === 'budget' && positionals.length !== 4) ||
    (action === 'after-codex' && ![4, 5].includes(positionals.length))
  ) {
    writeErr(usage);

    return 1;
  }
  const cents = budgetCents(amount);
  if (!Number.isFinite(cents)) {
    writeErr('Enter a positive USD amount with at most two decimal places, such as 12.50.');

    return 1;
  }
  const expiresAt = parseExpiry(expiry);
  if (!expiresAt || Date.parse(expiresAt) <= Date.now()) {
    writeErr('Enter a future expiry as YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss[.SSS]Z, with Z or ±HH:mm for timestamps.');

    return 1;
  }
  const selected = model ?? 'openai/' + models[0];
  if (action === 'after-codex' && !models.some(id => selected === 'openai/' + id)) {
    writeErr('Choose a listed OpenAI model: ' + models.map(id => 'openai/' + id).join(', ') + '.');

    return 1;
  }
  if (readKey) key = await readKey();
  if ((readKey && key == null) || (key != null && !validKey(key))) {
    writeErr('Provide a dedicated project key without whitespace through --stdin.');

    return 1;
  }
  const saved = await store.lock('openai', async lease => {
    const record = await lease.get();
    const apiKey = key == null ? record?.apiKey : key.trim();
    if (!apiKey) return false;
    const sameKey = record?.apiKey === apiKey;
    const old = sameKey ? record?.grant : null;
    // The same key and expiry represent the same cycle, even when the limit changes.
    const grant =
      old && Date.parse(old.expiresAt) > Date.now()
        ? { ...old, limit: cents * 10_000_000, expiresAt, disabled: false }
        : { id: randomUUID(), limit: cents * 10_000_000, spent: 0, held: 0, expiresAt, afterCodex: null };
    grant.afterCodex = action === 'after-codex' ? selected : null;
    await lease.set({ apiKey, grant });

    return true;
  });
  if (!saved) {
    writeErr('A dedicated project key is required. Add --stdin to the budget or after-codex command.');

    return 1;
  }
  writeOut('Saved the local OpenAI allowance estimate. Confirm credits and expiry in Platform Billing.');
  if (action === 'after-codex')
    writeOut('After a confirmed Codex cap, gezellig/auto may use ' + selected + ' (Platform API billing).');

  return 0;
}

function budgetCents(value) {
  if (!/^\d+(?:\.\d{1,2})?$/.test(value ?? '')) return NaN;

  const cents = Math.round(Number(value) * 100);

  return cents > 0 && Number.isSafeInteger(cents * 10_000_000) ? cents : NaN;
}

function validKey(key) {
  return typeof key === 'string' && key.trim().length > 0 && !/\s/.test(key.trim());
}

function parseExpiry(value) {
  if (typeof value !== 'string') return null;
  if (!expirySchema.safeParse(value).success) return null;

  const time = Date.parse(value);

  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

async function platformClient(apiKey, fetchImpl) {
  const { default: OpenAI } = await import('openai');

  return new OpenAI({
    apiKey,
    adminAPIKey: null,
    organization: null,
    project: null,
    webhookSecret: null,
    baseURL,
    maxRetries: 0,
    logLevel: 'off',
    fetch: async (url, init) => {
      const target = new URL(url);
      if (target.origin !== 'https://api.openai.com' || !target.pathname.startsWith('/v1/')) {
        throw new Error('Invalid Platform endpoint.');
      }
      // Only the SDK's request body and explicitly chosen credential cross this boundary.
      return fetchImpl(url, {
        method: init.method,
        body: init.body,
        signal: init.signal,
        redirect: 'error',
        headers: {
          authorization: 'Bearer ' + apiKey,
          'content-type': 'application/json',
          accept: new Headers(init.headers).get('accept') || 'application/json'
        }
      });
    }
  });
}

/** A local allowance or opt-in check stopped the request before generation. */
export class PlatformPreflightError extends GatewayError {}

function budgetError(ErrorType = PlatformPreflightError) {
  return new ErrorType(
    'OpenAI local allowance is unavailable or insufficient. Check gezellig usage and Platform Billing.',
    {
      status: 429,
      type: 'rate_limit_error',
      code: 'platform_budget_exhausted'
    }
  );
}

function permitted(record, model, automatic, { allowHeld = false, enabled } = {}) {
  if (Array.isArray(enabled) && !enabled.includes('openai')) {
    throw new PlatformPreflightError('OpenAI is disabled. Run gezellig enable openai.', {
      status: 503,
      code: 'provider_not_configured'
    });
  }
  if (!authorized(record, allowHeld)) throw budgetError();
  if (automatic && record.grant.afterCodex !== 'openai/' + model) {
    throw new PlatformPreflightError('OpenAI automatic fallback is no longer enabled.', {
      status: 503,
      type: 'api_error',
      code: 'fallback_disabled'
    });
  }
}

async function updateGrant(store, record, update) {
  await store.lock('openai', async lease => {
    const current = await lease.get();
    if (current?.grant?.id === record.grant.id && current.apiKey === record.apiKey) {
      update(current.grant);
      await lease.set(current);
    }
  });
}

function providerFailure(error) {
  if (error?.status === 401 || error?.status === 403) {
    return new GatewayError('OpenAI Platform key was rejected. Check the dedicated project key.', {
      status: 401,
      type: 'authentication_error'
    });
  }
  if (error?.status === 402 || spendRejections.has(error?.code)) {
    return budgetError(GatewayError);
  }
  if (error?.status === 429)
    return new GatewayError('OpenAI Platform rate limit reached. Try again later.', {
      status: 429,
      type: 'rate_limit_error',
      code: 'platform_rate_limit'
    });

  return new GatewayError('OpenAI Platform request failed. Check gezellig doctor and Platform Billing.', {
    status: 502,
    type: 'api_error',
    code: 'platform_failed'
  });
}

function ratesFor(model, input, openaiPricing) {
  const price = openaiPricing[model];
  if (!price)
    throw new GatewayError('Unknown OpenAI Platform model.', { status: 404, code: 'model_not_found' });
  const long = input > price.longContextThreshold;
  const rate = value => Math.round(value * 1000);

  return long
    ? {
        input: rate(price.longContextInputPer1MTokens),
        read: rate(price.longContextCacheReadPer1MTokens),
        write: rate(price.longContextCacheWritePer1MTokens),
        output: rate(price.longContextOutputPer1MTokens)
      }
    : {
        input: rate(price.inputPer1MTokens),
        read: rate(price.cacheReadPer1MTokens),
        write: rate(price.cacheWritePer1MTokens),
        output: rate(price.outputPer1MTokens)
      };
}

function inputItems(messages) {
  const items = [];
  for (const message of messages) {
    if (
      !['system', 'user', 'assistant', 'tool'].includes(message.role) ||
      typeof message.content !== 'string'
    ) {
      throw new GatewayError('OpenAI Platform requires text messages and function tools.');
    }
    if (message.role === 'tool') {
      if (typeof message.toolCallId !== 'string' || !message.toolCallId)
        throw new GatewayError('Tool result requires a call ID.');
      items.push({ type: 'function_call_output', call_id: message.toolCallId, output: message.content });
      continue;
    }
    if (message.content) items.push({ type: 'message', role: message.role, content: message.content });
    for (const call of message.toolCalls ?? []) {
      if (
        message.role !== 'assistant' ||
        !call.id ||
        !call.name ||
        !call.arguments ||
        typeof call.arguments !== 'object' ||
        Array.isArray(call.arguments)
      ) {
        throw new GatewayError('Invalid assistant function call.');
      }
      items.push({
        type: 'function_call',
        call_id: call.id,
        name: call.name,
        arguments: JSON.stringify(call.arguments)
      });
    }
  }

  return items;
}

async function platformTurn(store, fetchImpl, {
  model,
  messages,
  tools,
  toolChoice,
  automatic,
  turn,
  signal,
  scope
}) {
  const { openaiPricing } = await import('ai-sdk-cost-calculator/pricing/openai');
  const input = inputItems(messages);
  const definitions = tools.map(tool => {
    if (!tool.name || !tool.parameters || typeof tool.parameters !== 'object')
      throw new GatewayError('Invalid function tool.');

    return {
      type: 'function',
      name: tool.name,
      description: tool.description || '',
      parameters: tool.parameters,
      strict: false
    };
  });
  let choice =
    toolChoice?.mode === 'function'
      ? { type: 'function', name: toolChoice.name }
      : toolChoice?.mode || 'auto';
  for (;;) {
    const limit = Math.min(turn.cap ?? maximumOutput, maximumOutput);
    if (!Number.isSafeInteger(limit) || limit < minimumOutput)
      throw new GatewayError('max_output_tokens must be at least 16.');
    signal.throwIfAborted();
    const record = await store?.get('openai');
    const enabled = await store?.get('enabled');
    permitted(record, model, automatic, { enabled });
    if (record.grant.id !== scope?.grantId) {
      throw new GatewayError('OpenAI allowance changed. Start a new conversation.', {
        status: 409, code: 'platform_grant_changed'
      });
    }
    const client = await platformClient(record.apiKey, fetchImpl);
    const request = {
      model,
      input,
      ...(definitions.length ? { tools: definitions, tool_choice: choice, parallel_tool_calls: true } : {})
    };
    let count;
    try {
      count = (await client.responses.inputTokens.count(request, { signal })).input_tokens;
    } catch (error) {
      const failure = providerFailure(error);
      if (failure.code === 'platform_budget_exhausted') {
        await updateGrant(store, record, grant => { grant.disabled = true; });
      }
      throw failure;
    }
    if (!Number.isSafeInteger(count) || count < 0) throw providerFailure();
    const rates = ratesFor(model, count, openaiPricing);
    // Every input token may be written to the default 30-minute cache.
    const inputCost = count * Math.max(rates.input, rates.read, rates.write);
    const reservation = await store.lock('openai', async function reserve(lease) {
      const current = await lease.get();
      permitted(current, model, automatic);
      if (current.apiKey !== record.apiKey || current.grant.id !== record.grant.id)
        throw budgetError(GatewayError);
      const available = current.grant.limit - current.grant.spent - current.grant.held;
      const output = Math.min(limit, Math.floor((available - inputCost) / rates.output));
      if (output < minimumOutput) throw budgetError();
      const held = inputCost + output * rates.output;
      if (!Number.isSafeInteger(held)) throw budgetError();
      current.grant.held += held;
      await lease.set(current);

      return { id: current.grant.id, held, output };
    });

    let completed;
    let dispatched = false;
    let stream;
    try {
      const current = await store.get('openai');
      const enabled = await store.get('enabled');
      permitted(current, model, automatic, { allowHeld: true, enabled });
      if (current.grant.id !== reservation.id || current.apiKey !== record.apiKey)
        throw budgetError(GatewayError);
      dispatched = true;
      stream = await client.responses.create(
        {
          ...request,
          store: false,
          service_tier: 'default',
          stream: true,
          include: ['reasoning.encrypted_content'],
          max_output_tokens: reservation.output
        },
        { signal }
      );
      for await (const event of stream) {
        if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta')
          turn.write(event.delta);
        else if (event.type === 'response.completed' || event.type === 'response.incomplete')
          completed = event.response;
        else if (event.type === 'response.failed' || event.type === 'error')
          throw event.response?.error ?? event;
      }
    } catch (error) {
      const failure = dispatched ? providerFailure(error) : error;
      const disable = dispatched && failure.code === 'platform_budget_exhausted';
      const release = !stream && (!dispatched || [400, 401, 402, 403, 404, 422, 429].includes(error?.status));
      if (disable || release) {
        await updateGrant(store, record, function recordRefusal(grant) {
          if (disable) grant.disabled = true;
          if (release) grant.held -= reservation.held;
        });
      }
      throw failure;
    }
    const usage = completed?.usage;
    const detail = usage?.input_tokens_details;
    const used = usage?.input_tokens;
    const output = usage?.output_tokens;
    const cached = detail?.cached_tokens ?? 0;
    const written = detail?.cache_write_tokens ?? used - cached;
    let actual;
    if (
      completed &&
      [used, output, cached, written].every(n => Number.isSafeInteger(n) && n >= 0) &&
      cached + written <= used
    ) {
      const actualRates = ratesFor(model, used, openaiPricing);
      actual =
        (used - cached - written) * actualRates.input +
        cached * actualRates.read +
        written * actualRates.write +
        output * actualRates.output;
    }
    if (!Number.isSafeInteger(actual)) {
      throw new GatewayError('OpenAI usage was not confirmed. The local reservation remains held.', {
        status: 502,
        type: 'api_error',
        code: 'usage_unknown'
      });
    }
    await updateGrant(store, record, grant => {
      grant.held -= reservation.held;
      grant.spent += actual;
      if (actual > reservation.held) grant.disabled = true;
    });
    turn.tokens(usage);
    if (completed.status === 'incomplete') turn.truncated = true;
    if (completed.status === 'incomplete') return;
    const calls = (completed.output ?? []).filter(item => item.type === 'function_call');
    if (!calls.length) return;
    choice = 'auto';
    input.push(...(completed.output ?? []));
    const results = await Promise.all(
      calls.map(async call => {
        if (!definitions.some(tool => tool.name === call.name) || !call.call_id)
          throw new GatewayError('OpenAI requested an unavailable tool.', { status: 502 });
        let args;
        try {
          args = JSON.parse(call.arguments);
        } catch {
          throw new GatewayError('OpenAI returned invalid tool arguments.', { status: 502 });
        }
        if (!args || typeof args !== 'object' || Array.isArray(args))
          throw new GatewayError('OpenAI returned invalid tool arguments.', { status: 502 });
        const result = await turn.call(call.name, args, call.call_id);

        return {
          type: 'function_call_output',
          call_id: call.call_id,
          output: result.isError ? 'Tool error: ' + result.content : result.content
        };
      })
    );
    input.push(...results);
  }
}
