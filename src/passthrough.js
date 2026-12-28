import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import diagnostics from 'diagnostics';
import { GatewayError, redactText } from './errors.js';

const log = diagnostics('gezellig:proxy');

export const CODEX_AUTH_PATH = join(homedir(), '.codex', 'auth.json');

const HOP = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'content-encoding',
  'proxy-connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade'
]);

const PLACEHOLDERS = new Set([
  'dummy',
  'not-used',
  'not-needed',
  'none',
  'placeholder'
]);

/** Read the legacy Codex credentials or return null if they are unavailable. */
export async function readCodexAuth(path = CODEX_AUTH_PATH, read = readFile) {
  let text;
  try {
    text = await read(path, 'utf8');
  } catch (error) {
    log('auth unreadable %s', error?.code || 'error');

    return null;
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

    return parsed;
  } catch {
    log('auth unreadable');

    return null;
  }
}

/** Forward a request to the legacy OpenAI backend when explicitly enabled. */
export async function proxyNative({ request, fetch: fetchImpl, readAuth, env = {}, signal } = {}) {
  let auth = null;
  if (typeof readAuth === 'function') {
    try {
      const value = await readAuth();
      if (value && typeof value === 'object' && !Array.isArray(value)) auth = value;
    } catch (error) {
      log('auth unreadable %s', error?.code || error?.name || 'error');
    }
  }
  const tokens = auth?.tokens && typeof auth.tokens === 'object' && !Array.isArray(auth.tokens) ? auth.tokens : {};
  const headers = request?.headers || {};
  const rawAccount = headers['chatgpt-account-id'];
  const headerAccount = text(Array.isArray(rawAccount) ? rawAccount.find(item => typeof item === 'string') : rawAccount);
  const account = headerAccount || (text(auth?.auth_mode).toLowerCase() === 'chatgpt' ? text(tokens.account_id) : '');
  const url = request?.url || '/';
  const path = url.startsWith('/') ? url : `/${url}`;
  const target = account
    ? `https://chatgpt.com/backend-api/codex/${path.startsWith('/v1/') ? path.slice(4) : path.slice(1)}`
    : `https://api.openai.com${path}`;
  const token = text(tokens.access_token)
    || text(auth?.OPENAI_API_KEY)
    || text(env?.OPENAI_API_KEY)
    || text(auth?.api_key)
    || text(auth?.apiKey);
  const outgoing = forwardHeaders(headers);
  if (account) {
    if (!text(outgoing['chatgpt-account-id'])) outgoing['chatgpt-account-id'] = account;
  } else {
    delete outgoing['chatgpt-account-id'];
  }
  const rawAuthorization = headers.authorization;
  const existing = Array.isArray(rawAuthorization)
    ? rawAuthorization.find(item => typeof item === 'string')
    : rawAuthorization;
  const raw = typeof existing === 'string' ? existing.trim() : '';
  const lowered = raw.toLowerCase();
  const bearer = lowered === 'bearer' ? '' : lowered.startsWith('bearer ') ? raw.slice(7).trim() : raw;
  const placeholder = !bearer || PLACEHOLDERS.has(bearer.toLowerCase());
  const authorization = placeholder ? (token ? `Bearer ${token}` : undefined) : existing;
  if (authorization) outgoing.authorization = authorization;
  else delete outgoing.authorization;

  const body = Buffer.isBuffer(request?.rawBody) ? request.rawBody
    : typeof request?.rawBody === 'string' ? Buffer.from(request.rawBody)
      : Buffer.from(JSON.stringify(request?.body ?? {}));
  log('proxy %s', target);
  let upstream;
  try {
    upstream = await fetchImpl(target, {
      method: 'POST',
      redirect: 'error',
      headers: outgoing,
      body,
      signal
    });
  } catch (error) {
    throw proxyError(error, token);
  }

  const responseHeaders = upstream?.headers;
  const header = typeof responseHeaders?.get === 'function'
    ? responseHeaders.get('content-type')
    : responseHeaders?.['content-type'] || responseHeaders?.['Content-Type'];
  const contentType = typeof header === 'string' ? header : '';
  const status = Number.isInteger(upstream?.status) ? upstream.status : 502;
  if (contentType.toLowerCase().includes('text/event-stream') && upstream.body) {
    return {
      status,
      stream: true,
      body: upstream.body,
      contentType: 'text/event-stream'
    };
  }

  try {
    const payload = Buffer.from(await upstream.arrayBuffer());

    return {
      status,
      stream: false,
      body: payload,
      contentType
    };
  } catch (error) {
    throw proxyError(error, token);
  }
}

/** Remove hop-by-hop and client credentials before forwarding a request. */
export function forwardHeaders(headers, { lowercase = false, omitAccount = false, allowCredentials = false } = {}) {
  const outgoing = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (HOP.has(lower) || (!allowCredentials && ['authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'api-key'].includes(lower))) continue;
    if (omitAccount && lower === 'chatgpt-account-id') continue;
    const parts = Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
    const rendered = typeof value === 'string' ? value : parts.length ? parts.join(', ') : null;
    if (rendered == null) continue;
    outgoing[lowercase ? lower : name] = rendered;
  }

  return outgoing;
}

function proxyError(error, token) {
  log('proxy failed %s', error?.code || error?.name || 'error');
  const message = redactText(text(error?.message) || 'Upstream request failed.', token);

  return new GatewayError(message || 'Upstream request failed.', {
    status: 502,
    type: 'api_error'
  });
}

function text(value) {
  if (typeof value !== 'string') return '';

  return value.trim();
}
