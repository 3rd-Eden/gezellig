/** Mint or reset a LiteLLM virtual key using the configured master key. */

export async function apiKey(ctx) {
  const master = text(process.env.LITELLM_MASTER_KEY);
  if (!master) throw new Error('LITELLM_MASTER_KEY is not set.');
  const base = baseUrl(ctx?.baseUrl);
  if (!base) throw new Error('LiteLLM base URL is not set.');
  if (shouldReset(ctx)) {
    const response = await fetch(`${base}/key/${encodeURIComponent(ctx.apiKey)}/reset_spend`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${master}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ reset_to: 0 })
    });
    if (!response.ok) throw fail(master, `LiteLLM spend reset failed (${response.status}).`);
    await response.arrayBuffer().catch(() => {});
    return { apiKey: ctx.apiKey };
  }
  const response = await fetch(`${base}/key/generate`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${master}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify(generateBody())
  });
  if (!response.ok) throw fail(master, `LiteLLM key generate failed (${response.status}).`);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw fail(master, 'LiteLLM key generate returned no key.');
  }
  const apiKey = text(payload?.key);
  if (!apiKey) throw fail(master, 'LiteLLM key generate returned no key.');
  const expiresAt = payload.expires || payload.info?.expires;
  return expiresAt ? { apiKey, expiresAt } : { apiKey };
}

function shouldReset(ctx) {
  if (ctx?.reason !== 'rejected' || !text(ctx.apiKey)) return false;
  if (ctx.error?.type === 'budget_exceeded') return true;
  return ctx.error?.type === 'throttling_error' && ctx.error?.rateLimitedBy === 'api_key';
}

function generateBody() {
  const raw = text(process.env.LITELLM_KEY_GENERATE_JSON);
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('LITELLM_KEY_GENERATE_JSON must be a JSON object.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('LITELLM_KEY_GENERATE_JSON must be a JSON object.');
  }

  return parsed;
}

function baseUrl(value) {
  return text(value).replace(/\/+$/, '').replace(/\/v1$/i, '');
}

function fail(secret, message) {
  return new Error(secret ? message.split(secret).join('[redacted]') : message);
}

function text(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}
