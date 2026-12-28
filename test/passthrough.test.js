import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CODEX_AUTH_PATH, readCodexAuth } from '../src/passthrough.js';
import { createServer } from '../src/server.js';
import { fakeSdk, memoryStore, textSend } from './fake-sdk.js';

const host = { host: 'gezellig.localhost' };

test('codex auth defaults to the home file and reads only the given path', async () => {
  assert.equal(CODEX_AUTH_PATH, join(homedir(), '.codex', 'auth.json'));
  const missing = await readCodexAuth(join(tmpdir(), 'gezellig-missing-auth.json'));
  assert.equal(missing, null);

  const dir = await mkdtemp(join(tmpdir(), 'gezellig-auth-'));
  const authPath = join(dir, 'auth.json');
  await writeFile(authPath, JSON.stringify({
    auth_mode: 'ChatGPT',
    tokens: {
      access_token: 'file-token',
      account_id: ' file-acct ',
      id_token: 'id-token',
      refresh_token: 'refresh-token'
    },
    OPENAI_API_KEY: 'file-key'
  }));
  const seen = [];
  const app = createServer({
    nativePassthrough: true,
    sdk: fakeSdk(),
    store: memoryStore(),
    env: { OPENAI_API_KEY: 'env-key' },
    authPath,
    fetch: async (url, init) => {
      seen.push({
        url: String(url),
        authorization: init.headers.authorization,
        account: init.headers['chatgpt-account-id']
      });
      return jsonResponse(200, { id: 'up' });
    }
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: { ...host, authorization: 'Bearer dummy' },
      payload: { model: 'gpt-5.4', input: 'Hi' }
    });
    assert.equal(response.statusCode, 200);
    assert.equal(seen[0].url, 'https://chatgpt.com/backend-api/codex/responses');
    assert.equal(seen[0].authorization, 'Bearer file-token');
    assert.equal(seen[0].account, 'file-acct');
    assert.equal(JSON.stringify(seen).includes('id-token'), false);
    assert.equal(JSON.stringify(seen).includes('refresh-token'), false);
    assert.equal(JSON.stringify(seen).includes('env-key'), false);
    assert.equal(JSON.stringify(seen).includes('file-key'), false);
  } finally {
    await app.close();
  }
});

test('proxies native models to chatgpt or api.openai.com', async () => {
  let auth = null;
  const seen = [];
  const app = server({
    env: {},
    readAuth: async () => auth,
    fetch: async (url, init) => {
      const body = Buffer.from(init.body).toString('utf8');
      seen.push({
        url: String(url),
        body,
        headers: { ...init.headers }
      });
      if (JSON.parse(body).stream) return sseResponse('data: {"custom":true}\n\n');
      return jsonResponse(201, { id: 'up', echoed: true });
    }
  });
  try {
    const header = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: {
        ...host,
        'chatgpt-account-id': ' from-header ',
        'x-request-id': 'req-1',
        connection: 'keep-alive',
        'proxy-connection': 'keep-alive',
        'keep-alive': 'timeout=5',
        te: 'trailers',
        trailer: 'expires',
        upgrade: 'websocket',
        authorization: 'Bearer sk-live'
      },
      payload: {
        model: 'external/grok-4',
        previous_response_id: 'resp_missing',
        input: 'Hi',
        temperature: 0.2
      }
    });
    assert.equal(header.statusCode, 201);
    assert.equal(header.json().id, 'up');
    assert.equal(seen[0].url, 'https://chatgpt.com/backend-api/codex/responses');
    assert.equal(seen[0].headers.authorization, 'Bearer sk-live');
    assert.equal(seen[0].headers['chatgpt-account-id'].trim(), 'from-header');
    assert.equal(seen[0].headers['x-request-id'], 'req-1');
    assert.equal(seen[0].headers.host, undefined);
    assert.equal(seen[0].headers.connection, undefined);
    assert.equal(seen[0].headers['content-length'], undefined);
    assert.equal(seen[0].headers['proxy-connection'], undefined);
    assert.equal(seen[0].headers['keep-alive'], undefined);
    assert.equal(seen[0].headers.te, undefined);
    assert.equal(seen[0].headers.trailer, undefined);
    assert.equal(seen[0].headers.upgrade, undefined);
    const forwarded = JSON.parse(seen[0].body);
    assert.equal(forwarded.model, 'external/grok-4');
    assert.equal(forwarded.previous_response_id, 'resp_missing');
    assert.equal(forwarded.temperature, 0.2);
    assert.equal(seen[0].body, JSON.stringify({
      model: 'external/grok-4',
      previous_response_id: 'resp_missing',
      input: 'Hi',
      temperature: 0.2
    }));

    auth = { auth_mode: 'CHATGPT', tokens: { account_id: 'from-file', access_token: 'access-token' } };
    const fromFile = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: { model: 'gpt-5.4', messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(fromFile.statusCode, 201);
    assert.equal(seen[1].url, 'https://chatgpt.com/backend-api/codex/chat/completions');
    assert.equal(seen[1].headers['chatgpt-account-id'], 'from-file');
    assert.equal(seen[1].headers.authorization, 'Bearer access-token');

    auth = { auth_mode: 'api', tokens: { account_id: 'ignored', access_token: 'access-token' } };
    const openai = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: { ...host, authorization: 'Bearer sk-live' },
      payload: { model: 'gpt-5.4', input: 'Hi' }
    });
    assert.equal(openai.statusCode, 201);
    assert.equal(seen[2].url, 'https://api.openai.com/v1/responses');
    assert.equal(seen[2].headers['chatgpt-account-id'], undefined);
    assert.equal(seen[2].headers.authorization, 'Bearer sk-live');

    const stream = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: host,
      payload: { model: 'gpt-5.4', input: 'Hi', stream: true }
    });
    assert.equal(stream.statusCode, 201);
    assert.match(stream.headers['content-type'], /^text\/event-stream$/);
    assert.equal(stream.body, 'data: {"custom":true}\n\n');
    assert.equal(stream.body.includes('chat.completion.chunk'), false);
    assert.equal(stream.body.includes('[DONE]'), false);
  } finally {
    await app.close();
  }
});

test('replaces placeholder bearers and leaves a real bearer untouched', async () => {
  const cases = [
    [{ tokens: { access_token: 'access', id_token: 'id', refresh_token: 'refresh' }, OPENAI_API_KEY: 'file-key', api_key: 'api', apiKey: 'camel' }, { OPENAI_API_KEY: 'env-key' }, 'Bearer dummy', 'Bearer access'],
    [{ tokens: { access_token: '  ', id_token: 'id', refresh_token: 'refresh' }, OPENAI_API_KEY: 'file-key', api_key: 'api' }, {}, 'Bearer not-used', 'Bearer file-key'],
    [{ tokens: { id_token: 'id', refresh_token: 'refresh' }, api_key: 'api', apiKey: 'camel' }, { OPENAI_API_KEY: 'env-key' }, 'Bearer none', 'Bearer env-key'],
    [{ apiKey: 'camel', tokens: { id_token: 'id' } }, {}, 'Bearer placeholder', 'Bearer camel'],
    [{ api_key: 'api', apiKey: 'camel' }, {}, 'Bearer Not-Needed', 'Bearer api'],
    [{ tokens: { access_token: 'access' } }, {}, 'Bearer sk-live', 'Bearer sk-live'],
    [{ tokens: { access_token: 'access' } }, {}, 'Bearer not-used-please', 'Bearer not-used-please'],
    [{ tokens: { access_token: 'access' } }, {}, 'Bearer', 'Bearer access'],
    [{ tokens: { access_token: 'access' } }, {}, 'Bearer   ', 'Bearer access'],
    [{ tokens: { id_token: 'id', refresh_token: 'refresh' } }, {}, undefined, undefined],
    [{ tokens: { access_token: 'access' } }, {}, 'none', 'Bearer access']
  ];
  let auth = null;
  let env = {};
  const seen = [];
  const app = server({
    env,
    readAuth: async () => auth,
    fetch: async (_url, init) => {
      seen.push(init.headers.authorization);
      return jsonResponse(200, { id: 'up' });
    }
  });
  try {
    for (const [nextAuth, nextEnv, authorization, expected] of cases) {
      auth = nextAuth;
      Object.keys(env).forEach(key => delete env[key]);
      Object.assign(env, nextEnv);
      const headers = { ...host };
      if (authorization !== undefined) headers.authorization = authorization;
      const response = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers,
        payload: { model: 'external/grok-4', messages: [{ role: 'user', content: 'Hi' }] }
      });
      assert.equal(response.statusCode, 200, String(authorization));
      assert.equal(seen.at(-1), expected, String(authorization));
    }
  } finally {
    await app.close();
  }
});

test('keeps cursor models on the sdk and leaves messages unproxied', async () => {
  let fetched = 0;
  const sdk = fakeSdk({ onSend: textSend('Hello') });
  const app = createServer({
    nativePassthrough: true,
    sdk,
    store: memoryStore(),
    env: { CURSOR_API_KEY: 'test-key' },
    readAuth: async () => ({ tokens: { access_token: 'access', account_id: 'acct' }, auth_mode: 'chatgpt' }),
    fetch: async () => {
      fetched += 1;
      throw new Error('proxy was used');
    }
  });
  try {
    const cursor = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { ...host, authorization: 'Bearer dummy', 'chatgpt-account-id': 'acct' },
      payload: { model: 'cursor/composer-2.5', messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(cursor.statusCode, 200);
    assert.equal(cursor.json().choices[0].message.content, 'Hello');
    assert.equal(sdk.created[0].model.id, 'composer-2.5');
    assert.equal(fetched, 0);

    const messages = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { ...host, 'chatgpt-account-id': 'acct' },
      payload: {
        model: 'external/grok-4',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Hi' }]
      }
    });
    assert.equal(messages.statusCode, 404);
    assert.equal(messages.json().type, 'error');
    assert.match(messages.json().error.message, /Unknown model: external\/grok-4/);
    assert.equal(fetched, 0);

    const denied = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: { host: '127.0.0.1:8787' },
      payload: { model: 'external/grok-4', input: 'Hi' }
    });
    assert.equal(denied.statusCode, 421);
    assert.equal(fetched, 0);
  } finally {
    await app.close();
  }
});

test('returns 502 when the upstream transport fails', async () => {
  const secret = 'sk-super-secret-token';
  const app = server({
    env: {},
    readAuth: async () => ({ tokens: { access_token: secret } }),
    fetch: async () => {
      throw new Error(`connect failed ${secret}`);
    }
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: { ...host, authorization: 'Bearer dummy' },
      payload: { model: 'external/grok-4', input: 'Hi' }
    });
    assert.equal(response.statusCode, 502);
    assert.equal(response.json().error.type, 'api_error');
    assert.equal(response.json().error.code, null);
    assert.equal(response.body.includes(secret), false);
    assert.match(response.json().error.message, /\[redacted\]/);
  } finally {
    await app.close();
  }
});

function server(options) {
  return createServer({
    nativePassthrough: true,
    sdk: fakeSdk(),
    store: memoryStore(),
    ...options
  });
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function sseResponse(body) {
  return new Response(body, {
    status: 201,
    headers: { 'content-type': 'text/event-stream' }
  });
}
