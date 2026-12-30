import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { GatewayError } from '../errors.js';

const SCRIPT_LIMIT = 1_000_000;

/** Run the configured key helper and validate its key, expiry and optional proxy headers. */
export async function helperKey(helper, context, { signal, timeoutMs }) {
  let value;
  if (typeof helper === 'function' || /\.(?:mjs|cjs|js)$/i.test(helper)) {
    let result;
    if (typeof helper === 'function') {
      result = helper(context);
    } else {
      result = stat(helper).then(async function loadModule(info) {
        const url = pathToFileURL(helper);
        url.searchParams.set('t', String(info.mtimeMs));
        const mod = await import(url.href);
        const apiKey = typeof mod.apiKey === 'function' ? mod.apiKey : mod.default?.apiKey;
        if (typeof apiKey !== 'function') throw new Error('LiteLLM key helper has no apiKey export.');

        return apiKey(context);
      });
    }

    let timer;
    let onAbort;
    const deadline = new Promise(function setDeadline(_, reject) {
      if (signal.aborted) return reject(abortError(signal));
      onAbort = () => reject(abortError(signal));
      timer = setTimeout(() => reject(new Error('LiteLLM key helper timed out.')), timeoutMs);
      signal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      value = await Promise.race([deadline, result]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  } else {
    value = await new Promise(function runScript(resolve, reject) {
      if (signal.aborted) return reject(abortError(signal));
      const child = spawn(helper, [], {
        stdio: ['pipe', 'pipe', 'ignore'],
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        env: {
          ...process.env,
          GEZELLIG_LITELLM_BASE_URL: context.baseUrl,
          GEZELLIG_LITELLM_REASON: context.reason
        }
      });

      const stdout = [];
      let bytes = 0;
      child.stdout.on('data', function collect(chunk) {
        bytes += chunk.length;
        if (bytes > SCRIPT_LIMIT) {
          child.kill();
          reject(new Error('LiteLLM key helper output was too large.'));

          return;
        }
        stdout.push(chunk);
      });
      child.on('error', function failed(error) {
        reject(error?.name === 'AbortError' && signal.aborted ? abortError(signal) : error);
      });
      child.on('close', function finish(code) {
        if (code !== 0) return reject(new Error('LiteLLM key helper failed.'));
        resolve(Buffer.concat(stdout).toString('utf8'));
      });
      child.stdin.on('error', function ignoreClosedPipe() {});
      child.stdin.end(JSON.stringify(context));
    });
  }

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
  let expiresAt = null;
  const expiry = parsed.expiresAt;
  if (expiry != null && expiry !== '') {
    expiresAt = typeof expiry === 'string' ? Date.parse(expiry) : expiry;
    if (!Number.isFinite(expiresAt)) throw new Error('LiteLLM key helper returned an invalid expiresAt.');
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

function abortError(signal) {
  if (signal.reason?.name === 'TimeoutError') {
    return new GatewayError('LiteLLM request timed out.', { status: 502, type: 'api_error' });
  }

  return new GatewayError('Request aborted.', { status: 499, type: 'api_error' });
}
