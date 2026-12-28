import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer as createHTTPServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Storage } from 'cli-storage';
import { apiKey as exampleKey } from '../examples/litellm-key.mjs';
import { main } from '../src/bin.js';
import { createLiteLLM, litellmURL } from '../src/providers/litellm.js';
import { createServer } from '../src/server.js';
import { capture, fakeSdk, memoryStore } from './fake-sdk.js';

const host = { host: 'gezellig.localhost' };

test('rotates a rejected key over HTTP without forwarding client credentials', async function rotateKey() {
  const calls = [];
  const server = createHTTPServer(async function receiveRequest(request, response) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push({
      url: request.url,
      authorization: request.headers.authorization,
      cookie: request.headers.cookie,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8'))
    });
    response.writeHead(calls.length === 1 ? 429 : 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(calls.length === 1
      ? { error: { type: 'budget_exceeded', message: 'budget exceeded' } }
      : { id: 'completed' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const reasons = [];
  try {
    const provider = createLiteLLM({
      env: { LITELLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1` },
      apiKey: async function rotate(context) {
        reasons.push(context.reason);
        return { apiKey: context.reason === 'missing' ? 'first-key' : 'next-key' };
      }
    });
    const result = await provider.forward({
      upstream: 'gpt-test',
      request: {
        url: '/v1/chat/completions',
        headers: { authorization: 'Bearer client-key', cookie: 'session=private' },
        body: { model: 'litellm/gpt-test', messages: [] }
      }
    });
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.body), { id: 'completed' });
    assert.deepEqual(reasons, ['missing', 'rejected']);
    assert.deepEqual(calls.map(call => call.authorization), ['Bearer first-key', 'Bearer next-key']);
    assert.ok(calls.every(call => call.cookie === undefined && call.body.model === 'gpt-test'));
    assert.ok(calls.every(call => call.url === '/v1/chat/completions'));
    await provider.dispose();
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('script helpers drain large stderr and reject oversized stdout', async function helperOutput() {
  const directory = await mkdtemp(join(tmpdir(), 'gezellig-helper-output-'));
  const helper = join(directory, 'helper');
  const server = createHTTPServer(function receiveRequest(request, response) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ authorization: request.headers.authorization }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await writeFile(helper, `#!${process.execPath}\nprocess.stderr.write('x'.repeat(1100000));\nprocess.stdout.write('script-key');\n`, { mode: 0o755 });
    const env = { LITELLM_BASE_URL: `http://127.0.0.1:${server.address().port}`, LITELLM_KEY_HELPER: helper };
    const provider = createLiteLLM({ env });
    const result = await forward(provider);
    assert.equal(JSON.parse(result.body).authorization, 'Bearer script-key');
    await provider.dispose();

    await writeFile(helper, `#!${process.execPath}\nprocess.stdout.write('x'.repeat(1000001));\n`);
    const oversized = createLiteLLM({ env });
    await assert.rejects(() => forward(oversized), error => error.statusCode === 502);
    await oversized.dispose();
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('disposing the provider cancels a running script helper', async function cancelHelper() {
  const directory = await mkdtemp(join(tmpdir(), 'gezellig-helper-cancel-'));
  const helper = join(directory, 'helper');
  const started = join(directory, 'started');
  await writeFile(helper, `#!${process.execPath}\nimport('node:fs/promises').then(fs => fs.writeFile(${JSON.stringify(started)}, 'ready'));\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  const provider = createLiteLLM({ env: {
    LITELLM_BASE_URL: 'http://127.0.0.1:1',
    LITELLM_KEY_HELPER: helper
  } });
  const pending = forward(provider);
  pending.catch(() => null);
  try {
    let ready = false;
    for (let attempt = 0; attempt < 200 && !ready; attempt += 1) {
      try {
        ready = (await readFile(started, 'utf8')) === 'ready';
      } catch {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    assert.equal(ready, true);
    await provider.dispose();
    await assert.rejects(pending, error => error.statusCode === 499);
  } finally {
    await provider.dispose();
    await pending.catch(() => null);
    await rm(directory, { recursive: true, force: true });
  }
});

test('builds a LiteLLM URL with or without a /v1 suffix', () => {
  assert.equal(
    litellmURL('https://llm.example.com/v1/', '/v1/chat/completions'),
    'https://llm.example.com/v1/chat/completions'
  );
  assert.equal(
    litellmURL('https://llm.example.com', '/v1/models'),
    'https://llm.example.com/v1/models'
  );
});

test('forwards litellm models and leaves other providers on the infer path', async () => {
  const seen = [];
  const app = createServer({
    sdk: fakeSdk(),
    store: memoryStore(),
    env: {
      CURSOR_API_KEY: 'cursor-key',
      LITELLM_BASE_URL: 'https://llm.example.com/v1/',
      LITELLM_API_KEY: 'sk-static'
    },
    fetch: async (url, init) => {
      const body = init.body ? JSON.parse(Buffer.from(init.body).toString('utf8')) : null;
      seen.push({
        url: String(url),
        method: init.method,
        authorization: init.headers.authorization,
        host: init.headers.host,
        connection: init.headers.connection,
        length: init.headers['content-length'],
        requestId: init.headers['x-request-id'],
        body
      });
      if (String(url).endsWith('/v1/models')) {
        return jsonResponse(200, { data: [{ id: 'enterprise-only', display_name: 'Enterprise' }] });
      }
      if (body?.stream) return sseResponse('data: {"custom":true}\n\n');
      return jsonResponse(200, { id: 'passed', echoed: body?.model });
    }
  });
  try {
    const chat = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { ...host, authorization: 'Bearer client-secret', connection: 'keep-alive', 'x-request-id': 'req-1' },
      payload: {
        model: 'litellm/openai/gpt-4o',
        messages: [{ role: 'user', content: 'Hi' }],
        metadata: { keep: true }
      }
    });
    assert.equal(chat.statusCode, 200);
    assert.equal(chat.json().id, 'passed');
    assert.equal(seen[0].url, 'https://llm.example.com/v1/chat/completions');
    assert.equal(seen[0].authorization, 'Bearer sk-static');
    assert.equal(seen[0].host, undefined);
    assert.equal(seen[0].connection, undefined);
    assert.equal(seen[0].length, undefined);
    assert.equal(seen[0].requestId, 'req-1');
    assert.equal(seen[0].body.model, 'openai/gpt-4o');
    assert.equal(seen[0].body.metadata.keep, true);
    assert.equal(JSON.stringify(seen[0]).includes('client-secret'), false);

    const responses = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: host,
      payload: { model: 'litellm/openai/gpt-4o', input: 'Hi', temperature: 0.2 }
    });
    assert.equal(responses.statusCode, 200);
    assert.equal(responses.json().id, 'passed');
    assert.equal(seen[1].url, 'https://llm.example.com/v1/responses');
    assert.equal(seen[1].body.input, 'Hi');
    assert.equal(seen[1].body.temperature, 0.2);
    assert.equal(seen[1].body.model, 'openai/gpt-4o');

    const messages = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: host,
      payload: {
        model: 'litellm/openai/gpt-4o',
        max_tokens: 16,
        metadata: { keep: true },
        messages: [{ role: 'user', content: 'Hi' }]
      }
    });
    assert.equal(messages.statusCode, 200);
    assert.equal(messages.json().id, 'passed');
    assert.equal(seen[2].url, 'https://llm.example.com/v1/messages');
    assert.equal(seen[2].body.max_tokens, 16);
    assert.equal(seen[2].body.metadata.keep, true);

    const stream = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: { model: 'litellm/openai/gpt-4o', stream: true, messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(stream.statusCode, 200);
    assert.match(stream.headers['content-type'], /^text\/event-stream/);
    assert.equal(stream.body, 'data: {"custom":true}\n\n');

    const bare = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: { model: 'enterprise-only', messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(bare.statusCode, 200);
    assert.equal(bare.json().echoed, 'enterprise-only');
    assert.equal(seen.at(-1).body.model, 'enterprise-only');
    assert.equal(seen.some(call => call.url.endsWith('/v1/models')), true);

    const models = await app.inject({ method: 'GET', url: '/v1/models', headers: host });
    assert.equal(models.json().data.some(entry => entry.id === 'litellm/enterprise-only' && entry.owned_by === 'litellm'), true);
    assert.equal(models.json().data.some(entry => entry.id === 'cursor/composer-2.5'), true);
  } finally {
    await app.close();
  }
});

test('an unconfigured litellm model is not proxied to OpenAI', async () => {
  let called = 0;
  const app = createServer({
    sdk: fakeSdk(),
    store: memoryStore(),
    env: {},
    fetch: async () => {
      called += 1;
      throw new Error('fetch should not run');
    }
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: { model: 'litellm/gpt-4o', messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().error.code, 'provider_not_configured');
    assert.match(response.json().error.message, /Provider is not configured: litellm/);
    assert.equal(called, 0);
  } finally {
    await app.close();
  }
});

test('refreshes a key on budget and per-key token limits, once', async () => {
  const reasons = [];
  const auths = [];
  const litellm = createLiteLLM({
    env: { LITELLM_BASE_URL: 'https://llm.example.com', LITELLM_API_KEY: 'sk-static' },
    apiKey: async (ctx) => {
      reasons.push(ctx);
      if (ctx.error?.type === 'throttling_error') return { apiKey: 'sk-tokens' };
      return { apiKey: 'sk-static' };
    },
    fetch: async (_url, init) => {
      auths.push(init.headers.authorization);
      if (init.headers.authorization === 'Bearer sk-static' && auths.length === 1) return budgetResponse();
      if (init.headers.authorization === 'Bearer sk-static' && auths.length === 3) {
        return jsonResponse(429, {
          error: { message: 'Rate limit exceeded for api_key', type: 'throttling_error', code: '429' }
        }, {
          'rate_limited_by': 'api_key',
          'rate_limit_type': 'tokens',
          'retry-after': '30',
          'reset_at': 'tomorrow'
        });
      }
      return jsonResponse(200, { ok: true });
    }
  });
  const first = await forward(litellm);
  assert.equal(first.status, 200);
  assert.equal(reasons.length, 1);
  assert.equal(reasons[0].reason, 'rejected');
  assert.equal(reasons[0].apiKey, 'sk-static');
  assert.equal(reasons[0].error.type, 'budget_exceeded');
  assert.equal(reasons[0].error.status, 429);
  assert.deepEqual(auths.slice(0, 2), ['Bearer sk-static', 'Bearer sk-static']);

  const second = await forward(litellm);
  assert.equal(second.status, 200);
  assert.equal(reasons[1].error.type, 'throttling_error');
  assert.equal(reasons[1].error.rateLimitedBy, 'api_key');
  assert.equal(reasons[1].error.rateLimitType, 'tokens');
  assert.equal(reasons[1].error.retryAfter, '30');
  assert.equal(reasons[1].error.resetAt, 'tomorrow');
  assert.equal(auths.at(-2), 'Bearer sk-static');
  assert.equal(auths.at(-1), 'Bearer sk-tokens');
  assert.equal(reasons.length, 2);
});

test('returns a provider 429 and other auth failures without calling the helper', async () => {
  let helpers = 0;
  const statuses = [];
  const litellm = createLiteLLM({
    env: { LITELLM_BASE_URL: 'https://llm.example.com', LITELLM_API_KEY: 'sk-static' },
    apiKey: async () => {
      helpers += 1;
      return { apiKey: 'sk-new' };
    },
    fetch: async () => {
      const status = statuses.length === 0
        ? providerThrottle()
        : jsonResponse(401, { error: { message: 'no', type: 'key_model_access_denied', code: '401' } });
      statuses.push(status.status);
      return status;
    }
  });
  const throttled = await forward(litellm);
  assert.equal(throttled.status, 429);
  assert.match(throttled.body.toString(), /RateLimitError/);
  const denied = await forward(litellm);
  assert.equal(denied.status, 401);
  assert.equal(helpers, 0);
});

test('retries an auth_error and redacts keys in the budget error when the helper throws', async () => {
  const auths = [];
  let helpers = 0;
  const litellm = createLiteLLM({
    env: { LITELLM_BASE_URL: 'https://llm.example.com', LITELLM_API_KEY: 'sk-static' },
    apiKey: async (ctx) => {
      helpers += 1;
      if (ctx.error?.type === 'auth_error') return { apiKey: 'sk-new' };
      throw new Error(`reset failed ${ctx.apiKey}`);
    },
    fetch: async (_url, init) => {
      auths.push(init.headers.authorization);
      if (auths.length === 1) {
        return jsonResponse(401, { error: { message: 'Invalid proxy server token', type: 'auth_error', code: '401' } });
      }
      if (auths.length === 3) return budgetResponse('over sk-static and sk-new');
      return jsonResponse(200, { ok: true });
    }
  });
  const authed = await forward(litellm);
  assert.equal(authed.status, 200);
  assert.deepEqual(auths.slice(0, 2), ['Bearer sk-static', 'Bearer sk-new']);
  const failed = await forward(litellm);
  assert.equal(failed.status, 429);
  assert.match(failed.body.toString(), /over \[redacted\] and \[redacted\]/);
  assert.doesNotMatch(failed.body.toString(), /sk-static|sk-new/);
  assert.equal(auths.length, 3);
  assert.equal(helpers, 2);
});

test('shares one refresh across concurrent budget failures', async () => {
  let release;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  const reasons = [];
  const auths = [];
  const litellm = createLiteLLM({
    env: { LITELLM_BASE_URL: 'https://llm.example.com' },
    apiKey: async (ctx) => {
      reasons.push(ctx.reason);
      if (ctx.reason === 'rejected') await gate;
      return { apiKey: ctx.reason === 'rejected' ? 'sk-new' : 'sk-old' };
    },
    fetch: async (_url, init) => {
      auths.push(init.headers.authorization);
      if (init.headers.authorization === 'Bearer sk-old') return budgetResponse();
      return jsonResponse(200, { ok: true });
    }
  });
  const pending = Promise.all([forward(litellm), forward(litellm)]);
  try {
    await waitUntil(() => reasons.includes('rejected') && auths.length >= 2);
    assert.deepEqual(reasons, ['missing', 'rejected']);
    assert.deepEqual(auths, ['Bearer sk-old', 'Bearer sk-old']);
  } finally {
    release();
  }
  const results = await pending;
  assert.equal(results.every(result => result.status === 200), true);
  assert.deepEqual(reasons, ['missing', 'rejected']);
  assert.equal(auths.filter(auth => auth === 'Bearer sk-new').length, 2);
});

test('refreshes an expired helper key and applies returned headers', async () => {
  const reasons = [];
  const litellm = createLiteLLM({
    env: { LITELLM_BASE_URL: 'https://llm.example.com' },
    apiKey: async (ctx) => {
      reasons.push(ctx.reason);
      if (reasons.length === 1) return { apiKey: 'sk-old', expiresAt: 1 };
      return {
        apiKey: 'sk-new',
        expiresAt: '2099-01-01T00:00:00.000Z',
        headers: {
          'x-enterprise': 'abc',
          host: 'evil.example',
          connection: 'close',
          'content-length': '999',
          authorization: 'Bearer from-helper'
        }
      };
    },
    fetch: async (_url, init) => jsonResponse(200, {
      authorization: init.headers.authorization,
      enterprise: init.headers['x-enterprise'],
      host: init.headers.host || '',
      connection: init.headers.connection || '',
      length: init.headers['content-length'] || ''
    })
  });
  const first = await forward(litellm);
  const second = await forward(litellm);
  const third = await forward(litellm);
  assert.deepEqual(reasons, ['missing', 'expired']);
  assert.equal(JSON.parse(first.body.toString()).authorization, 'Bearer sk-old');
  assert.equal(JSON.parse(second.body.toString()).authorization, 'Bearer from-helper');
  assert.equal(JSON.parse(second.body.toString()).enterprise, 'abc');
  assert.equal(JSON.parse(second.body.toString()).host, '');
  assert.equal(JSON.parse(second.body.toString()).connection, '');
  assert.equal(JSON.parse(second.body.toString()).length, '');
  assert.equal(JSON.parse(third.body.toString()).authorization, 'Bearer from-helper');
});

test('redacts the virtual key from transport failures and rewrites object models', async () => {
  const secret = 'sk-super-secret';
  const seen = [];
  const litellm = createLiteLLM({
    env: { LITELLM_BASE_URL: 'https://llm.example.com', LITELLM_API_KEY: secret },
    fetch: async (_url, init) => {
      seen.push(JSON.parse(Buffer.from(init.body).toString('utf8')));
      throw new Error(`connect failed ${secret}`);
    }
  });
  const result = forward(litellm, { id: 'litellm/openai/gpt-4o' }, 'openai/gpt-4o');
  await assert.rejects(result, (error) => {
    assert.equal(error.statusCode, 502);
    assert.equal(error.message.includes(secret), false);
    assert.match(error.message, /\[redacted\]/);
    return true;
  });
  assert.equal(seen[0].model.id, 'openai/gpt-4o');
});

test('lists models with the litellm prefix and retries a rejected key', async () => {
  const auths = [];
  let helpers = 0;
  const litellm = createLiteLLM({
    env: { LITELLM_BASE_URL: 'https://llm.example.com/v1', LITELLM_API_KEY: 'sk-old' },
    apiKey: async (ctx) => {
      helpers += 1;
      assert.equal(ctx.reason, 'rejected');
      assert.equal(ctx.error.type, 'expired_key');
      return { apiKey: 'sk-new' };
    },
    fetch: async (_url, init) => {
      auths.push(init.headers.authorization);
      if (auths.length === 1) {
        return jsonResponse(401, { error: { message: 'expired', type: 'expired_key', code: '401' } });
      }
      return jsonResponse(200, { data: [{ id: 'openai/gpt-4o', display_name: 'GPT' }] });
    }
  });
  const catalog = await litellm.list([]);
  assert.equal(helpers, 1);
  assert.deepEqual(auths, ['Bearer sk-old', 'Bearer sk-new']);
  assert.deepEqual(catalog, [{
    id: 'litellm/openai/gpt-4o',
    object: 'model',
    owned_by: 'litellm',
    display_name: 'GPT'
  }]);
});

test('a module or script helper can mint the key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gezellig-litellm-helper-'));
  try {
    const modulePath = join(directory, 'helper.mjs');
    const moduleLog = join(directory, 'module.log');
    await writeFile(modulePath, `export async function apiKey(ctx) {
      const { appendFile } = await import('node:fs/promises');
      await appendFile(${JSON.stringify(moduleLog)}, ctx.reason + '\\n');
      if (ctx.reason === 'rejected') return { apiKey: 'sk-next' };
      return { apiKey: 'sk-first', expiresAt: '2099-01-01T00:00:00.000Z' };
    }
    `);
    const seen = [];
    const app = createServer({
      sdk: fakeSdk(),
      store: memoryStore(),
      env: {
        CURSOR_API_KEY: 'cursor-key',
        LITELLM_BASE_URL: 'https://llm.example.com',
        LITELLM_KEY_HELPER: modulePath
      },
      fetch: async (_url, init) => {
        seen.push(init.headers.authorization);
        if (init.headers.authorization === 'Bearer sk-first') return budgetResponse();
        return jsonResponse(200, { id: 'minted' });
      }
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { ...host, authorization: 'Bearer client-secret' },
        payload: { model: 'litellm/gpt-4o', messages: [{ role: 'user', content: 'Hi' }] }
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().id, 'minted');
      assert.equal(response.body.includes('sk-first'), false);
      assert.deepEqual(seen, ['Bearer sk-first', 'Bearer sk-next']);
      assert.equal(await readFile(moduleLog, 'utf8'), 'missing\nrejected\n');
    } finally {
      await app.close();
    }

    const scriptPath = join(directory, 'helper.sh');
    const scriptLog = join(directory, 'stdin.json');
    await writeFile(scriptPath, `#!/bin/sh
cat > '${scriptLog}'
printf '%s\\n' '{"apiKey":"from-script"}'
`, { mode: 0o755 });
    const litellm = createLiteLLM({
      env: { LITELLM_BASE_URL: 'https://llm.example.com', LITELLM_KEY_HELPER: scriptPath },
      fetch: async (_url, init) => jsonResponse(200, { authorization: init.headers.authorization })
    });
    const scripted = await forward(litellm);
    assert.equal(JSON.parse(scripted.body.toString()).authorization, 'Bearer from-script');
    const context = JSON.parse(await readFile(scriptLog, 'utf8'));
    assert.equal(context.reason, 'missing');
    assert.equal(context.baseUrl, 'https://llm.example.com');
    assert.equal(context.apiKey, '');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('litellm commands merge one record and keep the secret out of the output', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gezellig-litellm-cli-'));
  const secret = 'stored-litellm-secret';
  try {
    const store = new Storage({ namespace: 'gezellig', directory, backend: 'file' });
    const saved = await run(['litellm', 'url', 'https://llm.example.com/v1/'], store);
    assert.equal(saved.code, 0);
    assert.match(saved.stdout, /Saved the LiteLLM base URL/);
    assert.equal(saved.stdout.includes('https://llm.example.com'), false);

    const keyed = await run(['litellm', 'key'], store, `${secret}\n`);
    assert.equal(keyed.code, 0);
    assert.equal(keyed.stdout.includes(secret), false);
    assert.equal(keyed.stderr.includes(secret), false);

    const helper = await run(['litellm', 'helper', 'helpers/litellm-key.mjs'], store);
    assert.equal(helper.code, 0);
    assert.deepEqual(await store.get('litellm'), {
      baseUrl: 'https://llm.example.com/v1',
      apiKey: secret,
      keyHelper: resolve('helpers/litellm-key.mjs')
    });

    const invalid = await run(['litellm', 'url', 'ftp://llm.example.com'], store);
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /http or https/);
    assert.equal((await store.get('litellm')).baseUrl, 'https://llm.example.com/v1');

    const empty = await run(['litellm', 'key'], store, '   ');
    assert.equal(empty.code, 1);
    assert.match(empty.stderr, /empty/);
    assert.equal((await store.get('litellm')).apiKey, secret);

    const usage = await run(['litellm', 'nope'], store);
    assert.equal(usage.code, 1);
    assert.match(usage.stderr, /gezellig litellm url <baseUrl>/);
    assert.match(usage.stderr, /gezellig litellm helper <path>/);

    const help = cli({ store });
    assert.equal(await main(['node', 'gezellig', 'litellm', '-h'], help), 0);
    assert.match(help.stdout.text(), /gezellig litellm url <baseUrl>/);
    assert.match(help.stdout.text(), /gezellig litellm key --stdin/);
    assert.match(help.stdout.text(), /gezellig litellm helper <path>/);
    assert.equal(help.stdout.text().includes(secret), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('example helper mints a key and resets spend for budget or token limits', async () => {
  const previousFetch = globalThis.fetch;
  const previousMaster = process.env.LITELLM_MASTER_KEY;
  const previousBody = process.env.LITELLM_KEY_GENERATE_JSON;
  process.env.LITELLM_MASTER_KEY = 'master-secret';
  process.env.LITELLM_KEY_GENERATE_JSON = JSON.stringify({ models: ['gpt'] });
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({
      url: String(url),
      authorization: init.headers.authorization,
      body: JSON.parse(init.body)
    });
    if (String(url).endsWith('/reset_spend')) return new Response('', { status: 200 });
    if (calls.length === 5) return new Response('master-secret', { status: 400 });
    return new Response(JSON.stringify({
      key: 'sk-minted',
      expires: '2099-01-01T00:00:00.000Z'
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const minted = await exampleKey({ reason: 'missing', baseUrl: 'https://llm.example.com/v1', apiKey: '' });
    assert.equal(minted.apiKey, 'sk-minted');
    assert.equal(minted.expiresAt, '2099-01-01T00:00:00.000Z');
    assert.equal(calls[0].url, 'https://llm.example.com/key/generate');
    assert.deepEqual(calls[0].body, { models: ['gpt'] });
    assert.equal(calls[0].authorization, 'Bearer master-secret');

    const reset = await exampleKey({
      reason: 'rejected',
      baseUrl: 'https://llm.example.com',
      apiKey: 'sk/team',
      error: { type: 'budget_exceeded' }
    });
    assert.equal(reset.apiKey, 'sk/team');
    assert.equal(calls[1].url, 'https://llm.example.com/key/sk%2Fteam/reset_spend');
    assert.deepEqual(calls[1].body, { reset_to: 0 });

    const throttled = await exampleKey({
      reason: 'rejected',
      baseUrl: 'https://llm.example.com',
      apiKey: 'sk-team',
      error: { type: 'throttling_error', rateLimitedBy: 'api_key' }
    });
    assert.equal(throttled.apiKey, 'sk-team');
    assert.match(calls[2].url, /\/key\/sk-team\/reset_spend$/);

    await exampleKey({
      reason: 'rejected',
      baseUrl: 'https://llm.example.com',
      apiKey: 'sk-team',
      error: { type: 'auth_error' }
    });
    await assert.rejects(
      () => exampleKey({ reason: 'expired', baseUrl: 'https://llm.example.com', apiKey: '' }),
      (error) => {
        assert.match(error.message, /key generate failed \(400\)/);
        assert.equal(error.message.includes('master-secret'), false);
        return true;
      }
    );
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv('LITELLM_MASTER_KEY', previousMaster);
    restoreEnv('LITELLM_KEY_GENERATE_JSON', previousBody);
  }
});

test('readme documents the litellm commands and helper', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /gezellig litellm url/);
  assert.match(readme, /gezellig litellm key/);
  assert.match(readme, /gezellig litellm helper/);
  assert.match(readme, /apiKey\(ctx\)/);
  assert.match(readme, /examples\/litellm-key\.mjs/);
});

function forward(litellm, model = 'litellm/openai/gpt-4o', upstream = 'openai/gpt-4o') {
  const body = { model, messages: [{ role: 'user', content: 'Hi' }] };
  return litellm.forward({
    upstream,
    request: {
      url: '/v1/chat/completions',
      headers: {
        authorization: 'Bearer client-secret',
        host: 'gezellig.localhost',
        connection: 'keep-alive',
        'content-length': '12',
        'content-type': 'application/json'
      },
      rawBody: Buffer.from(JSON.stringify(body))
    }
  });
}

function budgetResponse(message = 'Budget has been exceeded') {
  return jsonResponse(429, { error: { message, type: 'budget_exceeded', code: '429' } });
}

function providerThrottle() {
  return jsonResponse(429, {
    error: {
      message: 'litellm.RateLimitError: RateLimitError: OpenAIException - Rate limit reached',
      type: 'throttling_error',
      code: '429'
    }
  });
}

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

function sseResponse(body) {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' }
  });
}

function cli(extra = {}) {
  const stdout = capture();
  const stderr = capture();
  return { stdout, stderr, env: {}, ...extra };
}

async function run(args, store, stdin) {
  const io = cli({ store, ...(stdin === undefined ? {} : { stdin }) });
  const code = await main(['node', 'gezellig', ...args], io);
  return { code, stdout: io.stdout.text(), stderr: io.stderr.text() };
}

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function waitUntil(check) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for the LiteLLM key helper');
}
