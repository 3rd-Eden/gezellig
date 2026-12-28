import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { text as streamText } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import diagnostics from 'diagnostics';
import { GatewayError, redactText as redact } from '../errors.js';
import { forwardHeaders } from '../passthrough.js';

const log = diagnostics('gezellig:litellm');

const LIST_TIMEOUT_MS = 8_000;
const FORWARD_TIMEOUT_MS = 30_000;
const SCRIPT_LIMIT = 1_000_000;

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

  function helperConfigured(settings) {
    return typeof apiKeyFn === 'function' || Boolean(settings.helper);
  }

  async function configured() {
    const settings = await loadSettings();

    return Boolean(settings.baseUrl && (settings.staticKey || helperConfigured(settings)));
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
        display_name: text(model.display_name) || text(model.name) || model.id
      });
    }

    return items;
  }

  async function forward({ request, upstream, signal } = {}) {
    const settings = await loadSettings();
    if (!settings.baseUrl) throw notConfigured();
    const linked = link(signal);
    if (linked.aborted) throw aborted();
    const result = await exchange({
      settings,
      method: 'POST',
      path: request?.url || '/',
      body: bodyFor(request, upstream),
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
    let cred = await obtain(settings, signal, helperTimeoutMs);
    const first = await once(settings, cred, { method, path, body, headers, signal });
    if (!first.keyRejected || !helperConfigured(settings)) return first;
    try {
      cred = await replaceRejected(cred, first.info, settings, signal, helperTimeoutMs);
    } catch (error) {
      if (error instanceof GatewayError && error.statusCode === 499) throw error;
      log('key helper failed on retry');

      return first;
    }

    return once(settings, cred, { method, path, body, headers, signal });
  }

  async function obtain(settings, signal, helperTimeoutMs) {
    const { entry, pending } = settings;
    if (pending) return pending;
    if (entry?.apiKey && (entry.expiresAt == null || entry.expiresAt > Date.now())) return entry;
    if (!helperConfigured(settings)) {
      if (!settings.staticKey) throw notConfigured();
      if (entry?.apiKey === settings.staticKey) return entry;

      return remember(settings, settings.staticKey, null, null);
    }
    if (entry?.apiKey) {
      return startRefresh({ reason: 'expired', settings, signal, helperTimeoutMs });
    }
    if (settings.staticKey) return remember(settings, settings.staticKey, null, null);

    return startRefresh({ reason: 'missing', settings, signal, helperTimeoutMs });
  }

  function startRefresh(args) {
    const { settings } = args;
    if (!settings.pending) {
      settings.pending = runRefresh(args).finally(() => { settings.pending = null; });
    }

    return settings.pending;
  }

  async function runRefresh({ reason, settings, signal, helperTimeoutMs, error }) {
    const currentKey = settings.entry?.apiKey || settings.staticKey || '';
    let value;
    try {
      value = await callHelper({
        settings,
        reason,
        apiKey: currentKey,
        error,
        signal,
        helperTimeoutMs
      });
    } catch (caught) {
      throw asHelperError(caught, currentKey);
    }

    return remember(settings, value.apiKey, value.expiresAt, value.headers);
  }

  async function replaceRejected(used, info, settings, signal, helperTimeoutMs) {
    if (settings.entry && settings.entry !== used) return settings.entry;

    return startRefresh({
      reason: 'rejected',
      settings,
      signal,
      helperTimeoutMs,
      error: info
    });
  }

  async function callHelper({ settings, reason, apiKey, error, signal, helperTimeoutMs }) {
    const context = {
      reason,
      baseUrl: settings.baseUrl,
      apiKey: apiKey || ''
    };
    if (reason === 'rejected' && error) context.error = error;
    if (typeof apiKeyFn === 'function') {
      return normalizeKey(await withTimeout(apiKeyFn(context), helperTimeoutMs, signal));
    }
    if (!settings.helper) throw new Error('LiteLLM key helper is not configured.');
    if (/\.(?:mjs|cjs|js)$/i.test(settings.helper)) {
      return normalizeKey(await withTimeout(callModule(settings.helper, context), helperTimeoutMs, signal));
    }

    return normalizeKey(await runScript(settings.helper, context, helperTimeoutMs, signal));
  }

  async function once(settings, cred, { method, path, body, headers, signal }) {
    if (signal?.aborted) throw aborted();
    const target = litellmURL(settings.baseUrl, path);
    const outgoing = forwardHeaders(headers || {}, { lowercase: true, omitAccount: true });
    outgoing.authorization = `Bearer ${cred.apiKey}`;
    Object.assign(outgoing, forwardHeaders(cred.headers || {}, { lowercase: true, allowCredentials: true }));
    if (body && !outgoing['content-type']) outgoing['content-type'] = 'application/json';
    log('%s %s', method, path);
    let upstream;
    try {
      upstream = await fetchImpl(target, {
        method,
        redirect: 'error',
        headers: outgoing,
        body,
        signal
      });
    } catch (error) {
      throw transportError(error, cred.apiKey);
    }
    const status = Number.isInteger(upstream?.status) ? upstream.status : 502;
    const contentType = headerValue(upstream?.headers, 'content-type');
    if (status >= 200 && status < 300 && contentType.toLowerCase().includes('text/event-stream') && upstream.body) {
      return {
        status,
        stream: true,
        body: upstream.body,
        contentType: 'text/event-stream',
        keyRejected: false
      };
    }
    let payload;
    try {
      payload = Buffer.from(await upstream.arrayBuffer());
    } catch (error) {
      throw transportError(error, cred.apiKey);
    }
    // A proxy can echo the original key in a budget or authentication
    // error, even after the helper has replaced it for this request.
    if (status >= 400) {
      let message = payload.toString('utf8');
      for (const secret of [cred.apiKey, settings.staticKey, env.LITELLM_MASTER_KEY]) {
        message = redact(message, secret);
      }
      payload = Buffer.from(message);
    }
    const info = describe(status, upstream?.headers, payload);

    return {
      status,
      stream: false,
      body: payload,
      contentType,
      keyRejected: isKeyRejection(info),
      info,
      message: info.message
    };
  }

  function link(signal) {
    if (lifetime.signal.aborted) return lifetime.signal;
    if (!signal) return lifetime.signal;

    return AbortSignal.any([lifetime.signal, signal]);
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
    const bound = field => {
      const origin = record[field + 'Url'] || record.baseUrl;
      if (origin && litellmURL(origin, '/v1') !== litellmURL(baseUrl, '/v1')) return '';

      return text(record[field]);
    };
    const staticKey = text(env?.LITELLM_API_KEY) || bound('apiKey');
    const helper = text(env?.LITELLM_KEY_HELPER) || bound('keyHelper');
    const helperPath = helper ? resolve(helper) : '';
    // Keep an in-flight refresh with the exact settings that started it.
    if (!current || current.baseUrl !== baseUrl || current.helper !== helperPath || current.staticKey !== staticKey) {
      current = { baseUrl, staticKey, helper: helperPath, entry: null, pending: null };
    }

    return current;
  }

  function remember(settings, apiKey, expiresAt, headers) {
    settings.entry = { apiKey, expiresAt, headers };

    return settings.entry;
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
  try {
    if (sub === 'url') {
      const baseUrl = parseBaseUrl(value);
      if (!baseUrl) {
        writeErr?.('LiteLLM base URL must be an http or https URL.');

        return 1;
      }
      const saved = await mergeRecord(store, { baseUrl });
      writeOut?.('Saved the LiteLLM base URL.');
      if (saved.apiKeyUrl || saved.keyHelperUrl) writeOut?.('Credentials for the old URL stay there. Set a key or helper for this proxy.');

      return 0;
    }
    if (sub === 'key') {
      await mergeRecord(store, { apiKey: value });
      writeOut?.('Saved the LiteLLM API key.');

      return 0;
    }
    await mergeRecord(store, { keyHelper: resolve(value) });
    writeOut?.('Saved the LiteLLM key helper.');

    return 0;
  } catch (error) {
    writeErr?.(error?.message || 'Could not save the LiteLLM settings.');

    return 1;
  }
}

/** Join a proxy base URL and a request path with a single API version prefix. */
export function litellmURL(baseUrl, requestPath) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
  const path = requestPath?.startsWith('/') ? requestPath : `/${requestPath || ''}`;

  return `${base}${path}`;
}

function abortError(signal) {
  if (signal?.reason?.name === 'TimeoutError') {
    return new GatewayError('LiteLLM request timed out.', { status: 502, type: 'api_error' });
  }

  return aborted();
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

async function mergeRecord(store, patch) {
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
  if (store.lock) return store.lock('litellm', lease => save(lease));

  return save(store, ['litellm']);
}

function isKeyRejection(info) {
  if (info.status === 401) {
    return info.type === 'token_not_found_in_db'
      || info.type === 'expired_key'
      || info.type === 'auth_error';
  }
  if (info.status !== 429) return false;
  if (info.type === 'budget_exceeded') return true;

  return info.type === 'throttling_error' && info.rateLimitedBy === 'api_key';
}

function describe(status, headers, payload) {
  let parsed = null;
  if (payload?.length) {
    try {
      parsed = JSON.parse(payload.toString('utf8'));
    } catch {
      parsed = null;
    }
  }
  const error = parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object'
    ? parsed.error
    : {};

  return {
    status,
    type: text(error.type),
    code: error.code == null ? '' : String(error.code),
    message: text(error.message) || text(parsed?.message),
    retryAfter: headerValue(headers, 'retry-after'),
    rateLimitType: headerValue(headers, 'rate_limit_type'),
    rateLimitedBy: headerValue(headers, 'rate_limited_by'),
    resetAt: headerValue(headers, 'reset_at')
  };
}

function bodyFor(request, upstream) {
  const raw = Buffer.isBuffer(request?.rawBody) ? request.rawBody
    : typeof request?.rawBody === 'string' ? Buffer.from(request.rawBody)
      : request?.body && typeof request.body === 'object' ? Buffer.from(JSON.stringify(request.body))
        : Buffer.alloc(0);
  let parsed;
  if (raw.length === 0) parsed = {};
  else {
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new GatewayError('Expected a JSON object.', { status: 400, type: 'invalid_request_error' });
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GatewayError('Expected a JSON object.', { status: 400, type: 'invalid_request_error' });
  }
  if (typeof parsed.model === 'string' || parsed.model == null) {
    if (typeof parsed.model === 'string' || typeof parsed.model_id !== 'string') parsed.model = upstream;
    else parsed.model_id = upstream;
  } else if (typeof parsed.model === 'object' && !Array.isArray(parsed.model)) {
    if (typeof parsed.model.id === 'string') parsed.model.id = upstream;
    else if (typeof parsed.model.slug === 'string') parsed.model.slug = upstream;
    else if (typeof parsed.model.model === 'string') parsed.model.model = upstream;
    else parsed.model.id = upstream;
  } else {
    parsed.model = upstream;
  }

  return Buffer.from(JSON.stringify(parsed));
}

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return text(headers.get(name));
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return text(value.find(item => typeof item === 'string'));

  return text(value);
}

async function callModule(file, context) {
  const info = await stat(file);
  const url = pathToFileURL(file);
  url.searchParams.set('t', String(info.mtimeMs));
  let mod;
  try {
    mod = await import(url.href);
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('LiteLLM key helper is missing.');
    throw error;
  }
  const apiKey = typeof mod.apiKey === 'function' ? mod.apiKey : mod.default?.apiKey;
  if (typeof apiKey !== 'function') throw new Error('LiteLLM key helper has no apiKey export.');

  return apiKey(context);
}

function runScript(file, context, timeoutMs, signal) {
  return new Promise((resolveOutput, rejectOutput) => {
    if (signal?.aborted) return rejectOutput(abortError(signal));
    const deadline = AbortSignal.timeout(timeoutMs);
    const child = spawn(file, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      env: {
        ...process.env,
        GEZELLIG_LITELLM_BASE_URL: context.baseUrl || '',
        GEZELLIG_LITELLM_REASON: context.reason || ''
      }
    });
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > SCRIPT_LIMIT) {
        child.kill();
        rejectOutput(new Error('LiteLLM key helper output was too large.'));

        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (stderrBytes > 8192) return;
      stderrBytes += chunk.length;
      stderr.push(chunk);
    });
    child.on('error', (error) => {
      if (error?.name === 'AbortError') {
        rejectOutput(signal?.aborted ? abortError(signal) : new Error('LiteLLM key helper timed out.'));

        return;
      }
      if (error?.code === 'ENOENT' || error?.code === 'EACCES') {
        rejectOutput(new Error('LiteLLM key helper is missing.'));

        return;
      }
      rejectOutput(error);
    });
    child.on('close', (code) => {
      if (code !== 0) {
        const detail = redact(Buffer.concat(stderr).toString('utf8').trim(), context.apiKey).slice(0, 200);
        rejectOutput(new Error(detail ? `LiteLLM key helper failed. ${detail}` : 'LiteLLM key helper failed.'));

        return;
      }
      resolveOutput(Buffer.concat(stdout).toString('utf8'));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(context));
  });
}

function withTimeout(promise, timeoutMs, signal) {
  let timer;
  let onAbort;
  const deadline = new Promise(function setDeadline(_, reject) {
    if (signal?.aborted) return reject(aborted());
    onAbort = () => reject(abortError(signal));
    timer = setTimeout(() => reject(new Error('LiteLLM key helper timed out.')), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

  return Promise.race([deadline, promise]).finally(() => {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  });
}

function normalizeKey(value) {
  let parsed = typeof value === 'string' ? value.trim() : value;
  if (typeof parsed === 'string' && parsed.startsWith('{')) {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      throw new Error('LiteLLM key helper returned unreadable JSON.');
    }
  }
  if (typeof parsed === 'string') {
    if (!parsed) throw new Error('LiteLLM key helper returned an empty key.');

    return { apiKey: parsed, expiresAt: null, headers: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('LiteLLM key helper returned no key.');
  }
  const apiKey = typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '';
  if (!apiKey) throw new Error('LiteLLM key helper returned an empty key.');
  const expiry = parsed.expiresAt;
  const expiresAt = expiry == null || expiry === '' ? null
    : typeof expiry === 'number' ? expiry
      : typeof expiry === 'string' ? Date.parse(expiry) : NaN;
  if (expiresAt !== null && !Number.isFinite(expiresAt)) {
    throw new Error('LiteLLM key helper returned an invalid expiresAt.');
  }
  const headers = {};
  if (parsed.headers && typeof parsed.headers === 'object' && !Array.isArray(parsed.headers)) {
    for (const [name, header] of Object.entries(parsed.headers)) {
      if (typeof header !== 'string' || !header.trim()) continue;
      headers[name.toLowerCase()] = header;
    }
  }

  return { apiKey, expiresAt, headers: Object.keys(headers).length ? headers : null };
}

function asHelperError(error, secret) {
  if (error instanceof GatewayError) {
    error.message = redact(error.message, secret);

    return error;
  }
  // Helper stderr and exceptions can include a master credential.
  return new GatewayError('LiteLLM key helper failed. Check the helper and proxy settings.', {
    status: 502, type: 'api_error'
  });
}

function transportError(error, secret) {
  if (error instanceof GatewayError) return error;
  if (error?.name === 'AbortError') return aborted();
  if (error?.name === 'TimeoutError') {
    return new GatewayError('LiteLLM request timed out.', { status: 502, type: 'api_error' });
  }
  const message = redact(text(error?.message) || 'Upstream request failed.', secret);

  return new GatewayError(message || 'Upstream request failed.', { status: 502, type: 'api_error' });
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
