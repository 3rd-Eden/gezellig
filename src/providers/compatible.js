import { setTimeout as wait } from 'node:timers/promises';
import pkg from '../../package.json' with { type: 'json' };

/** Keep SDK environment settings and editor credentials off the selected provider's connection. */
export async function compatibleClient(baseURL, apiKey, fetchImpl, { readURL, rawQuotaKey } = {}) {
  const { default: OpenAI } = await import('openai');

  return new OpenAI({
    apiKey: apiKey ?? 'anonymous',
    adminAPIKey: null,
    organization: null,
    project: null,
    webhookSecret: null,
    baseURL,
    maxRetries: 0,
    logLevel: 'off',
    async fetch(url, init) {
      const target = new URL(url);
      const read =
        init.method === 'GET' && target.href === readURL && target.origin === new URL(baseURL).origin;
      if (!read && !target.href.startsWith(baseURL + '/')) throw new Error('Invalid provider endpoint.');
      // Rebuild the headers. The SDK can pick up unrelated keys in OPENAI_CUSTOM_HEADERS.
      const headers = {
        'content-type': 'application/json',
        'user-agent': 'gezellig/' + pkg.version,
        accept:
          new Headers(init.headers).get('accept') === 'text/event-stream'
            ? 'text/event-stream'
            : 'application/json'
      };
      if (apiKey) headers.authorization = read && rawQuotaKey ? apiKey : 'Bearer ' + apiKey;
      const request = {
        method: init.method,
        body: init.body,
        signal: init.signal,
        redirect: 'error',
        headers
      };
      const response = await fetchImpl(url, request);
      // Only an anonymous, rejected request can wait for a short upstream Retry-After.
      // Kilo sets x-should-retry to false when the shared free allowance runs out.
      if (apiKey || response.status !== 429 || response.headers.get('x-should-retry') === 'false')
        return response;
      const seconds = Number(response.headers.get('retry-after'));
      if (!(seconds > 0 && seconds <= 5)) return response;
      await response.body?.cancel();
      await wait(seconds * 1000, undefined, { signal: init.signal });

      return fetchImpl(url, request);
    }
  });
}
