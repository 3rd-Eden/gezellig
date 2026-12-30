import { resolve } from 'node:path';
import { text as streamText } from 'node:stream/consumers';
import diagnostics from 'diagnostics';
import { GatewayError, redactText as redact } from '../errors.js';
import { forwardHeaders } from '../passthrough.js';
import { helperKey } from './litellm-key.js';

const log = diagnostics('gezellig:litellm');

const LIST_TIMEOUT_MS = 8_000;
const FORWARD_TIMEOUT_MS = 30_000;

const HELP = {
  description: [
    'Save a LiteLLM proxy URL, API key, or key helper.',
    'gezellig litellm url <baseUrl> stores the proxy URL.',
    'gezellig litellm key stores the API key on the litellm record. Enter it at the masked prompt or pipe it with --stdin.',
    'Legacy positional keys can remain in shell history.',
    'gezellig litellm helper <path> stores an absolute path to a key helper.'
  ],
  examples: [
    'gezellig litellm url <baseUrl>',
    'gezellig litellm key',
    'gezellig litellm key --stdin',
    'gezellig litellm helper <path>'
  ],
  flags: { '--stdin': ['Read the key from stdin.'] }
};

/** Forward requests to an enterprise proxy with a static key or a key helper. */
export function createLiteLLM({
  store,
  env = process.env,
  fetch: fetchImpl = globalThis.fetch,
  apiKey: apiKeyFn
} = {}) {
  let current;
  const lifetime = new AbortController();

  async function configured() {
    const settings = await loadSettings();

    return Boolean(settings.baseUrl && (settings.staticKey || settings.helper || typeof apiKeyFn === 'function'));
  }

  async function list(catalog) {
    const items = Array.isArray(catalog) ? catalog : [];
    const settings = await loadSettings();
    if (!settings.baseUrl) throw notConfigured();
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]);
    const result = await exchange({
      settings,
      method: 'GET',
      path: '/v1/models',
      signal,
      helperTimeoutMs: LIST_TIMEOUT_MS
    });
    if (result.stream || result.status < 200 || result.status >= 300) {
      const status = result.status >= 400 && result.status <= 599 ? result.status : 502;
      const message = redact(result.message || 'LiteLLM model list failed.', settings.entry?.apiKey);
      throw new GatewayError(message || 'LiteLLM model list failed.', { status, type: 'api_error' });
    }
    let parsed;
    try {
      parsed = JSON.parse(result.body.toString('utf8'));
    } catch {
      throw new GatewayError('LiteLLM model list was unusable.', { status: 502, type: 'api_error' });
    }
    const models = Array.isArray(parsed) ? parsed : parsed?.data;
    if (!Array.isArray(models)) {
      throw new GatewayError('LiteLLM model list was unusable.', { status: 502, type: 'api_error' });
    }
    for (const model of models) {
      if (!model?.id || typeof model.id !== 'string') continue;
      items.push({
        id: `litellm/${model.id}`,
        object: 'model',
        owned_by: 'litellm',
        display_name: text(model.display_name) || text(model.name) || model.id,
        ...(text(model.description) && { description: redact(model.description, settings.entry?.apiKey) })
      });
    }

    return items;
  }

  async function forward({ request, upstream, signal } = {}) {
    const settings = await loadSettings();
    if (!settings.baseUrl) throw notConfigured();
    const linked = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
    if (linked.aborted) throw aborted();

    const raw = Buffer.isBuffer(request?.rawBody) ? request.rawBody
      : typeof request?.rawBody === 'string' ? Buffer.from(request.rawBody)
        : request?.body && typeof request.body === 'object' ? Buffer.from(JSON.stringify(request.body))
          : Buffer.alloc(0);
    let parsed;
    try {
      parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    } catch {
      throw new GatewayError('Expected a JSON object.', { status: 400, type: 'invalid_request_error' });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new GatewayError('Expected a JSON object.', { status: 400, type: 'invalid_request_error' });
    }

    const { model } = parsed;
    if (model == null && typeof parsed.model_id === 'string') {
      parsed.model_id = upstream;
    } else if (model && typeof model === 'object' && !Array.isArray(model)) {
      const field = ['id', 'slug', 'model'].find(name => typeof model[name] === 'string');
      model[field || 'id'] = upstream;
    } else {
      parsed.model = upstream;
    }

    const result = await exchange({
      settings,
      method: 'POST',
      path: request?.url || '/',
      body: Buffer.from(JSON.stringify(parsed)),
      headers: request?.headers,
      signal: linked,
      helperTimeoutMs: FORWARD_TIMEOUT_MS
    });

    return {
      status: result.status,
      stream: result.stream,
      body: result.body,
      contentType: result.contentType
    };
  }

  async function dispose() {
    lifetime.abort();
  }

  async function exchange({ settings, method, path, body, headers, signal, helperTimeoutMs }) {
    const { baseUrl, staticKey } = settings;
    const helper = typeof apiKeyFn === 'function' ? apiKeyFn : settings.helper;
    const target = litellmURL(baseUrl, path);
    let credential;
    let rejected;

    for (;;) {
      const { entry } = settings;
      const expired = entry?.expiresAt != null && entry.expiresAt <= Date.now();
      // Another request may already have replaced the rejected credential.
      const refresh = rejected ? entry === credential : !entry || expired || Boolean(settings.pending);
      if (refresh) {
        if (!helper) throw notConfigured();
        if (!settings.pending) {
          const reason = rejected ? 'rejected' : entry ? 'expired' : 'missing';
          const apiKey = entry?.apiKey || staticKey || '';
          const context = { reason, baseUrl, apiKey };
          if (rejected) context.error = rejected.info;
          settings.pending = helperKey(helper, context, { signal, timeoutMs: helperTimeoutMs })
            .then(function remember(value) {
              settings.entry = value;

              return value;
            }, function helperFailed(error) {
              if (error instanceof GatewayError) {
                error.message = redact(error.message, apiKey);
                throw error;
              }
              // Helper exceptions may contain a master credential.
              throw new GatewayError('LiteLLM key helper failed. Check the helper and proxy settings.', {
                status: 502, type: 'api_error'
              });
            })
            .finally(function clearRefresh() {
              settings.pending = null;
            });
        }

        try {
          credential = await settings.pending;
        } catch (error) {
          if (!rejected || error.statusCode === 499) throw error;
          log('key helper failed on retry');

          return rejected;
        }
      } else {
        credential = entry;
      }

      if (signal.aborted) throw aborted();
      const outgoing = forwardHeaders(headers || {}, { lowercase: true, omitAccount: true });
      outgoing.authorization = `Bearer ${credential.apiKey}`;
      Object.assign(outgoing, forwardHeaders(credential.headers || {}, { lowercase: true, allowCredentials: true }));
      if (body && !outgoing['content-type']) outgoing['content-type'] = 'application/json';
      log('%s %s', method, path);
      const init = { method, redirect: 'error', headers: outgoing, body, signal };
      let result;
      try {
        result = await Promise.resolve(fetchImpl(target, init)).then(async function readResponse(upstream) {
          const status = Number.isInteger(upstream?.status) ? upstream.status : 502;
          const contentType = headerValue(upstream?.headers, 'content-type');
          if (status >= 200 && status < 300 && contentType.toLowerCase().includes('text/event-stream') && upstream.body) {
            return { status, stream: true, body: upstream.body, contentType: 'text/event-stream' };
          }
          const payload = Buffer.from(await upstream.arrayBuffer());

          return { status, stream: false, body: payload, contentType, headers: upstream.headers };
        });
      } catch (error) {
        if (error instanceof GatewayError) throw error;
        if (error?.name === 'AbortError') throw aborted();
        if (error?.name === 'TimeoutError') {
          throw new GatewayError('LiteLLM request timed out.', { status: 502, type: 'api_error' });
        }
        const message = redact(text(error?.message), credential.apiKey);
        throw new GatewayError(message || 'Upstream request failed.', { status: 502, type: 'api_error' });
      }

      const { status } = result;
      if (status >= 200 && status < 300) return result;

      // A proxy can echo the original key even after a helper has replaced it.
      let payload = result.body.toString('utf8');
      if (status >= 400) {
        for (const secret of [credential.apiKey, staticKey, env.LITELLM_MASTER_KEY]) {
          payload = redact(payload, secret);
        }
        result.body = Buffer.from(payload);
      }

      let parsed;
      try {
        parsed = JSON.parse(payload);
      } catch {
        return result;
      }
      const error = parsed?.error;
      const type = text(error?.type);
      result.message = text(error?.message) || text(parsed?.message);
      if (rejected || !helper) return result;

      const rateLimitedBy = headerValue(result.headers, 'rate_limited_by');
      const invalid = status === 401 && ['token_not_found_in_db', 'expired_key', 'auth_error'].includes(type);
      const exhausted = status === 429 && (type === 'budget_exceeded'
        || (type === 'throttling_error' && rateLimitedBy === 'api_key'));
      if (!invalid && !exhausted) return result;

      rejected = result;
      rejected.info = {
        status,
        type,
        code: error.code == null ? '' : String(error.code),
        message: result.message,
        retryAfter: headerValue(result.headers, 'retry-after'),
        rateLimitType: headerValue(result.headers, 'rate_limit_type'),
        rateLimitedBy,
        resetAt: headerValue(result.headers, 'reset_at')
      };
    }
  }

  async function loadSettings() {
    let record = {};
    if (typeof store?.get === 'function') {
      let value;
      try {
        value = await store.get('litellm');
      } catch {
        throw new GatewayError('Could not read the LiteLLM settings.', { status: 502, type: 'api_error' });
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) record = value;
    }
    const baseUrl = parseBaseUrl(text(env?.LITELLM_BASE_URL) || text(record.baseUrl));
    const credentials = {
      apiKey: text(env?.LITELLM_API_KEY),
      keyHelper: text(env?.LITELLM_KEY_HELPER)
    };
    for (const field of ['apiKey', 'keyHelper']) {
      if (credentials[field]) continue;
      const origin = record[field + 'Url'] || record.baseUrl;
      if (origin && litellmURL(origin, '/v1') !== litellmURL(baseUrl, '/v1')) continue;
      credentials[field] = text(record[field]);
    }
    const { apiKey: staticKey, keyHelper } = credentials;
    const helper = keyHelper ? resolve(keyHelper) : '';

    // Keep an in-flight refresh with the exact settings that started it.
    if (!current || current.baseUrl !== baseUrl || current.helper !== helper || current.staticKey !== staticKey) {
      const entry = staticKey ? { apiKey: staticKey, expiresAt: null, headers: null } : null;
      current = { baseUrl, staticKey, helper, entry, pending: null };
    }

    return current;
  }

  return {
    name: 'litellm',
    label: 'LiteLLM',
    setup: 'Run gezellig litellm url and set a key or helper.',
    billing: 'enterprise proxy',
    legacy: Boolean(env.LITELLM_BASE_URL),
    summary: 'Forward requests to an enterprise LiteLLM proxy.',
    acceptsKey: true,
    help: HELP,
    command,
    configured,
    list,
    forward,
    dispose
  };
}

/** Save a LiteLLM URL, virtual key or helper path in the active store. */
async function command({ store, positionals, key, io, writeOut, writeErr } = {}) {
  const sub = positionals?.[1];
  const usage = {
    url: 'Usage: gezellig litellm url <baseUrl>',
    key: 'Usage: gezellig litellm key or gezellig litellm key --stdin',
    helper: 'Usage: gezellig litellm helper <path>'
  };
  if (!Object.hasOwn(usage, sub)) {
    writeErr?.(Object.values(usage).join('\n'));

    return 1;
  }
  let value = sub === 'key' ? key : positionals[2];
  if (sub !== 'key' && value == null && io && Object.hasOwn(io, 'stdin') && io.stdin != null && !io.stdin.isTTY) {
    value = typeof io.stdin === 'string' ? io.stdin : await streamText(io.stdin);
  }
  if (value == null) {
    writeErr?.(usage[sub]);

    return 1;
  }
  value = text(value);
  if (!value) {
    writeErr?.(sub === 'key' ? 'LiteLLM API key is empty.' : usage[sub]);

    return 1;
  }

  let patch;
  let message;
  if (sub === 'url') {
    const baseUrl = parseBaseUrl(value);
    if (!baseUrl) {
      writeErr?.('LiteLLM base URL must be an http or https URL.');

      return 1;
    }
    patch = { baseUrl };
    message = 'Saved the LiteLLM base URL.';
  } else if (sub === 'key') {
    patch = { apiKey: value };
    message = 'Saved the LiteLLM API key.';
  } else {
    patch = { keyHelper: resolve(value) };
    message = 'Saved the LiteLLM key helper.';
  }

  async function save(target, key = []) {
    const current = await target.get?.(...key);
    const next = { ...current, ...patch };
    for (const field of ['apiKey', 'keyHelper']) {
      const binding = field + 'Url';
      if (patch.baseUrl && current?.baseUrl && current[field]) next[binding] ||= current.baseUrl;
      if (patch[field] || next[binding] === next.baseUrl) delete next[binding];
    }
    await target.set(...key, next);

    return next;
  }

  let saved;
  try {
    saved = store.lock ? await store.lock('litellm', lease => save(lease)) : await save(store, ['litellm']);
  } catch (error) {
    writeErr?.(error?.message || 'Could not save the LiteLLM settings.');

    return 1;
  }
  writeOut?.(message);
  if (sub === 'url' && (saved.apiKeyUrl || saved.keyHelperUrl)) {
    writeOut?.('Credentials for the old URL stay there. Set a key or helper for this proxy.');
  }

  return 0;
}

/** Join a proxy base URL and a request path with a single API version prefix. */
export function litellmURL(baseUrl, requestPath) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
  const path = requestPath?.startsWith('/') ? requestPath : `/${requestPath || ''}`;

  return `${base}${path}`;
}

function notConfigured() {
  return new GatewayError('LiteLLM is not configured. Run gezellig litellm url.', {
    status: 401,
    type: 'authentication_error',
    code: 'litellm_not_configured'
  });
}

function aborted() {
  return new GatewayError('Request aborted.', { status: 499, type: 'api_error' });
}

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return text(headers.get(name));
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return text(value.find(item => typeof item === 'string'));

  return text(value);
}

function parseBaseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (url.username || url.password || url.search || url.hash) return '';

  return url.toString().replace(/\/$/, '');
}

function text(value) {
  if (typeof value !== 'string') return '';

  return value.trim();
}
