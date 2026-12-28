import diagnostics from 'diagnostics';
import { asGatewayError, GatewayError } from '../errors.js';
import {
  DEFAULT_PEPPER_BASE_URL,
  PEPPER_BASE_URL_ENV,
  RETAIL_BOTS
} from './retail/bots.js';

const log = diagnostics('gezellig:retail');

/** Route prefixed text requests to configured OpenAI-compatible relays. */
export function createRetail({
  env = process.env,
  fetch: fetchImpl = globalThis.fetch
} = {}) {
  async function configured() {
    return retailStatus(env).configuredCount > 0;
  }

  async function list(catalog) {
    const items = Array.isArray(catalog) ? catalog : [];
    for (const bot of RETAIL_BOTS) {
      if (!resolveBaseUrl(bot, env)) continue;
      items.push({
        id: `retail/${bot.model}`,
        object: 'model',
        owned_by: bot.owned,
        display_name: bot.name
      });
    }

    return items;
  }

  async function infer(request, meta = {}) {
    const model = typeof request?.model === 'string' ? request.model.trim() : '';
    const bot = RETAIL_BOTS.find(bot => bot.model === model);
    if (!bot) {
      throw new GatewayError(`Unknown retail model: ${model}`, {
        status: 404,
        type: 'invalid_request_error',
        code: 'model_not_found'
      });
    }

    return relayInfer({
      bot,
      env,
      fetch: fetchImpl,
      messages: request?.messages,
      signal: meta?.signal
    });
  }

  return {
    name: 'retail',
    label: 'Retail',
    billing: 'local relay',
    supportsTools: false,
    legacy: retailStatus(env).bots.some(bot => Boolean(env[bot.env])),
    setup: 'Start an authorized relay or configure its base URL.',
    summary: 'OpenAI-compatible retail bot adapters (Pepper sidecar + env relays).',
    configured,
    list,
    infer
  };
}

/** List the configured relays and the variables for missing endpoints. */
export function retailStatus(env = process.env) {
  const bots = [];
  let configuredCount = 0;
  for (const bot of RETAIL_BOTS) {
    const baseUrl = resolveBaseUrl(bot, env);
    const ready = Boolean(baseUrl);
    if (ready) configuredCount += 1;
    bots.push({
      model: bot.model,
      name: bot.name,
      configured: ready,
      env: bot.env ?? (bot.pepper ? PEPPER_BASE_URL_ENV : null),
      baseUrl: baseUrl || null
    });
  }

  return { configuredCount, total: RETAIL_BOTS.length, bots };
}

function resolveBaseUrl(bot, env) {
  if (bot.pepper) {
    if (env && Object.hasOwn(env, PEPPER_BASE_URL_ENV)) {
      return text(env[PEPPER_BASE_URL_ENV]);
    }

    return DEFAULT_PEPPER_BASE_URL;
  }
  if (!bot.env) return '';

  return text(env?.[bot.env]);
}

async function relayInfer({ bot, env, fetch, messages, signal }) {
  const baseUrl = resolveBaseUrl(bot, env);
  if (!baseUrl) {
    const found = bot.surfaces?.length
      ? ` Public surfaces found: ${bot.surfaces.join(', ')}.`
      : '';
    const note = bot.note ? ` ${bot.note}` : '';
    throw new GatewayError(
      `${bot.name} needs ${bot.env} pointing at an authorized OpenAI-compatible /v1 endpoint before it can run.${found}${note}`,
      { status: 503, type: 'api_error', code: 'provider_not_configured' }
    );
  }

  const openaiMessages = toOpenAIMessages(messages);
  if (openaiMessages.length === 0) {
    throw new GatewayError('messages is required.', { status: 400, type: 'invalid_request_error' });
  }

  const base = baseUrl.trim().replace(/\/+$/, '');
  const url = `${base.endsWith('/v1') ? base : `${base}/v1`}/chat/completions`;
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  const apiKey = bot.key ? text(env?.[bot.key]) : '';
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  log('relay model=%s', bot.model);

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify({
        model: bot.model,
        messages: openaiMessages,
        stream: false
      }),
      signal
    });
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    if (error?.name === 'AbortError') {
      throw new GatewayError('Request aborted.', { status: 499, type: 'api_error' });
    }
    throw asGatewayError(error, apiKey);
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new GatewayError(`${bot.name} returned unreadable JSON.`, { status: 502, type: 'api_error' });
  }

  if (!response.ok) {
    const message = text(data?.error?.message) || `${bot.name} returned HTTP ${response.status}`;
    throw new GatewayError(apiKey ? message.replaceAll(apiKey, '[redacted]') : message, {
      status: response.status >= 400 && response.status <= 599 ? response.status : 502,
      type: 'api_error'
    });
  }

  const content = text(data?.choices?.[0]?.message?.content)
    || text(data?.choices?.[0]?.text);
  if (!content) {
    throw new GatewayError(`${bot.name} returned no completion text`, { status: 502, type: 'api_error' });
  }

  return (async function* () {
    yield { type: 'text', text: content };
    yield { type: 'done', finish_reason: 'stop' };
  })();
}

function toOpenAIMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const mapped = [];
  for (const message of list) {
    if (!message || typeof message !== 'object') continue;
    const role = message.role;
    if (role !== 'system' && role !== 'user' && role !== 'assistant') continue;
    let content = typeof message.content === 'string' ? message.content : '';
    if (Array.isArray(message.content)) {
      const parts = [];
      for (const block of message.content) {
        if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
      content = parts.join('\n');
    }
    if (!content) continue;
    mapped.push({ role, content });
  }

  return mapped;
}

function text(value) {
  if (typeof value !== 'string') return '';

  return value.trim();
}
