import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pkg from '../package.json' with { type: 'json' };
import { main } from '../src/bin.js';
import { createCursor } from '../src/providers/cursor.js';
import { createRetail } from '../src/providers/retail.js';
import { acceptedHost, createServer, listen, splitModel } from '../src/server.js';
import { parseChat } from '../src/wire/chat.js';
import { parseResponses, responseObject } from '../src/wire/responses.js';
import { capture, fakeSdk, memoryStore, textSend } from './fake-sdk.js';

const host = { host: 'gezellig.localhost' };

function gateway(hooks = {}, options = {}) {
  const prompts = [];
  const sdk = fakeSdk({
    ...hooks,
    onSend: async (context) => {
      prompts.push(context.prompt);
      if (hooks.onSend) await hooks.onSend(context);
      else await textSend('Hello')(context);
    }
  });
  const app = createServer({
    sdk,
    store: options.store || memoryStore(),
    env: options.env || { CURSOR_API_KEY: 'test-key' },
    responseLimit: options.responseLimit,
    parkTimeoutMs: options.parkTimeoutMs,
    providers: options.providers,
    restartCodex: options.restartCodex,
    nativePassthrough: Boolean(options.fetch),
    fetch: options.fetch || unexpectedFetch,
    readAuth: options.readAuth || (async () => null),
    authPath: options.authPath
  });
  return { app, sdk, prompts };
}

function unexpectedFetch() {
  throw new Error('unexpected fetch');
}

function proxyFetch(calls) {
  return async (url, init) => {
    const body = Buffer.from(init.body).toString('utf8');
    calls.push({ url: String(url), body, headers: init.headers });
    const parsed = JSON.parse(body);
    return new Response(JSON.stringify({ id: 'proxied', model: describedModel(parsed) }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
}

function describedModel(parsed) {
  const value = parsed.model;
  if (typeof value === 'string' && value) return value;
  if (value && typeof value === 'object') {
    for (const key of ['id', 'slug', 'model']) {
      if (typeof value[key] === 'string' && value[key]) return value[key];
    }
  }
  return typeof parsed.model_id === 'string' ? parsed.model_id : undefined;
}

test('splits a model on the first slash', () => {
  assert.deepEqual(splitModel('cursor/composer-2.5'), { name: 'cursor', upstream: 'composer-2.5' });
  assert.deepEqual(splitModel('cursor/vendor/model'), { name: 'cursor', upstream: 'vendor/model' });
  assert.equal(splitModel('composer-2.5'), null);
  assert.equal(splitModel('cursor/'), null);
  assert.equal(splitModel('/composer'), null);
});

test('accepts only gezellig.localhost', () => {
  for (const value of ['gezellig.localhost', 'gezellig.localhost:8787', 'Gezellig.Localhost:8787']) {
    assert.equal(acceptedHost(value), true, value);
  }
  for (const value of [
    '127.0.0.1',
    '127.0.0.1:8787',
    'localhost',
    'localhost:8787',
    'other.localhost',
    'other.localhost:8787',
    '[::1]',
    '[::1]:8787',
    'gezellig.localhost:80',
    ''
  ]) {
    assert.equal(acceptedHost(value), false, value);
  }
});

test('lists cursor models and proxies unknown ids', async () => {
  const calls = [];
  const { app, sdk, prompts } = gateway({}, { fetch: proxyFetch(calls) });
  try {
    const models = await app.inject({ method: 'GET', url: '/v1/models', headers: host });
    assert.equal(models.statusCode, 200);
    assert.equal(models.json().data[0].id, 'cursor/composer-2.5');
    assert.equal(models.json().data[0].owned_by, 'cursor');
    assert.deepEqual(models.json().providers, [
      { name: 'cursor', configured: true },
      { name: 'retail', configured: true },
      { name: 'litellm', configured: false }
    ]);

    const listed = sdk.listed.length;
    const unknown = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: { model: 'external/grok-4', messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(unknown.statusCode, 200);
    assert.equal(unknown.json().id, 'proxied');
    assert.equal(unknown.json().model, 'external/grok-4');
    assert.equal(calls[0].url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(sdk.created.length, 0);
    assert.equal(prompts.length, 0);
    assert.equal(sdk.listed.length, listed);

    const bare = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: { model: 'composer-2.5', messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(bare.statusCode, 200);
    assert.equal(bare.json().model, 'composer-2.5');
    assert.equal(bare.json().choices[0].message.content, 'Hello');
    assert.equal(sdk.created[0].model.id, 'composer-2.5');
    assert.equal(sdk.listed.length, listed + 1);
    assert.equal(calls.length, 1);

    const responses = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: host,
      payload: { model: 'composer-2.5', input: 'Hi' }
    });
    assert.equal(responses.statusCode, 200);
    assert.equal(messageText(responses.json()), 'Hello');
    assert.equal(calls.length, 1);
    const messages = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: host,
      payload: {
        model: 'composer-2.5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Hi' }]
      }
    });
    assert.equal(messages.statusCode, 200);
    assert.equal(messages.json().model, 'composer-2.5');
    assert.deepEqual(sdk.created.map(item => item.model.id), [
      'composer-2.5',
      'composer-2.5',
      'composer-2.5'
    ]);
    const listedAfter = sdk.listed.length;
    assert.equal(listedAfter, listed + 1);
    const again = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: { model: 'composer-2.5', messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().choices[0].message.content, 'Hello');
    assert.equal(sdk.listed.length, listedAfter);

    const missing = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: { model: 'gpt-5.4', messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(missing.statusCode, 200);
    assert.equal(missing.json().id, 'proxied');
    assert.equal(missing.json().model, 'gpt-5.4');
    assert.equal(calls[1].url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(sdk.created.length, 4);
    assert.equal(sdk.listed.length, listedAfter);

    const explicit = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: { model: 'cursor/not-listed', messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(explicit.statusCode, 200);
    assert.equal(sdk.created.at(-1).model.id, 'not-listed');
    assert.equal(sdk.listed.length, listedAfter);
    assert.equal(calls.length, 2);
  } finally {
    await app.close();
  }
});

test('proxies a bare id shared by two catalog models', async () => {
  const sdk = fakeSdk();
  let inferred = 0;
  function twin(name) {
    return {
      name,
      async configured() {
        return true;
      },
      async list(catalog) {
        catalog.push({ id: `${name}/composer-2.5`, owned_by: name, display_name: 'Composer' });
        return catalog;
      },
      async infer(request) {
        inferred += 1;
        assert.equal(request.model, 'composer-2.5');
        return (async function* () {
          yield { type: 'text', text: 'pong' };
          yield { type: 'done', finish_reason: 'stop' };
        })();
      }
    };
  }
  const calls = [];
  const app = createServer({
    sdk,
    store: memoryStore(),
    env: { CURSOR_API_KEY: 'test-key' },
    nativePassthrough: true,
    providers: [twin('echo'), twin('echo-alt')],
    fetch: proxyFetch(calls),
    readAuth: async () => null
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: { model: 'composer-2.5', messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().id, 'proxied');
    assert.equal(calls.length, 1);
    assert.equal(sdk.created.length, 0);
    assert.equal(inferred, 0);

    const exact = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: { model: 'echo/composer-2.5', messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(exact.statusCode, 200);
    assert.equal(exact.json().choices[0].message.content, 'pong');
    assert.equal(inferred, 1);
    assert.equal(sdk.created.length, 0);
  } finally {
    await app.close();
  }
});

test('routes a bare id through the single suffixed catalog model', async () => {
  const sdk = fakeSdk({ models: [{ id: 'other-model', displayName: 'Other' }] });
  const echo = {
    name: 'echo',
    async configured() {
      return true;
    },
    async list(catalog) {
      catalog.push({ id: 'echo/vendor/composer-2.5', owned_by: 'echo', display_name: 'Composer' });
      return catalog;
    },
    async infer(request) {
      assert.equal(request.model, 'vendor/composer-2.5');
      return (async function* () {
        yield { type: 'text', text: 'pong' };
        yield { type: 'done', finish_reason: 'stop' };
      })();
    }
  };
  const app = createServer({
    sdk,
    store: memoryStore(),
    env: { CURSOR_API_KEY: 'test-key' },
    providers: [echo]
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: host,
      payload: {
        model: 'composer-2.5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Hi' }]
      }
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().model, 'composer-2.5');
    assert.equal(response.json().content[0].text, 'pong');
    assert.equal(sdk.created.length, 0);
  } finally {
    await app.close();
  }
});

test('returns 502 when a bare messages id cannot read the catalog', async () => {
  const calls = [];
  const { app, sdk } = gateway({ listError: new Error('catalog down') }, { fetch: proxyFetch(calls) });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: host,
      payload: {
        model: 'composer-2.5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Hi' }]
      }
    });
    assert.equal(response.statusCode, 502);
    assert.equal(response.json().type, 'error');
    assert.equal(response.json().error.type, 'api_error');
    assert.equal(response.json().error.message, 'catalog down');
    assert.equal(sdk.created.length, 0);
    assert.equal(calls.length, 0);

    const proxied = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: { model: 'composer-2.5', messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(proxied.statusCode, 200);
    assert.equal(proxied.json().id, 'proxied');
    assert.equal(calls.length, 1);

    const exact = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: { model: 'cursor/composer-2.5', messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(exact.statusCode, 200);
    assert.equal(sdk.created[0].model.id, 'composer-2.5');
    assert.equal(sdk.listed.length, 2);
  } finally {
    await app.close();
  }
});

test('chat, responses, and messages share one provider request', async () => {
  const { app, sdk, prompts } = gateway();
  try {
    const chat = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { ...host, authorization: 'Bearer client-secret' },
      payload: {
        model: 'cursor/composer-2.5',
        messages: [
          { role: 'system', content: 'Be brief' },
          { role: 'user', content: 'Hello there' }
        ]
      }
    });
    assert.equal(chat.statusCode, 200);
    assert.equal(chat.json().choices[0].message.content, 'Hello');
    assert.equal(chat.json().choices[0].finish_reason, 'stop');
    assert.equal(chat.json().model, 'cursor/composer-2.5');
    assert.equal(chat.json().usage.prompt_tokens, 4);
    assert.equal(sdk.created[0].model.id, 'composer-2.5');
    assert.deepEqual(sdk.created[0].tools, []);
    assert.deepEqual(sdk.created[0].local.settingSources, []);
    assert.equal(sdk.created[0].systemPrompt, 'Be brief');
    assert.equal(sdk.created[0].apiKey, 'test-key');
    assert.equal(prompts[0], 'Hello there');
    assert.equal(JSON.stringify(sdk.created).includes('client-secret'), false);

    const messages = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { ...host, 'x-api-key': 'client-secret' },
      payload: {
        model: 'cursor/composer-2.5',
        max_tokens: 32,
        system: 'Be brief',
        messages: [{ role: 'user', content: 'Hello there' }]
      }
    });
    assert.equal(messages.statusCode, 200);
    assert.equal(messages.json().type, 'message');
    assert.equal(messages.json().content[0].text, 'Hello');
    assert.equal(messages.json().stop_reason, 'end_turn');
    assert.equal(prompts[1], 'Hello there');

    const responses = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        instructions: 'Be brief',
        input: 'Hello there'
      }
    });
    assert.equal(responses.statusCode, 200);
    const body = responses.json();
    assert.equal(body.status, 'completed');
    assert.equal('sequence_number' in body, false);
    assert.equal(body.output.find(item => item.type === 'message').content[0].text, 'Hello');
    const fetched = await app.inject({
      method: 'GET',
      url: `/v1/responses/${body.id}`,
      headers: host
    });
    assert.equal(fetched.statusCode, 200);
    assert.equal(fetched.json().id, body.id);
    const missing = await app.inject({
      method: 'GET',
      url: '/v1/responses/resp_missing',
      headers: host
    });
    assert.equal(missing.statusCode, 404);
  } finally {
    await app.close();
  }
});

test('accepts string, object, and model_id models on every route', async () => {
  const calls = [];
  const { app, sdk } = gateway({}, { fetch: proxyFetch(calls) });
  const cases = [
    ['/v1/chat/completions', { model: 'cursor/composer-2.5' }],
    ['/v1/chat/completions', { model: { id: 'cursor/composer-2.5', slug: 'slug/ignored', model: 'model/ignored' } }],
    ['/v1/chat/completions', { model_id: 'cursor/composer-2.5' }],
    ['/v1/responses', { model: 'cursor/composer-2.5' }],
    ['/v1/responses', { model: { id: '', slug: 'cursor/composer-2.5', model: 'model/ignored' } }],
    ['/v1/responses', { model_id: 'cursor/composer-2.5' }],
    ['/v1/messages', { model: 'cursor/composer-2.5' }],
    ['/v1/messages', { model: { slug: '', model: 'cursor/composer-2.5' } }],
    ['/v1/messages', { model_id: 'cursor/composer-2.5' }]
  ];
  try {
    for (const [index, [url, shape]] of cases.entries()) {
      const response = await app.inject({
        method: 'POST',
        url,
        headers: host,
        payload: modelPayload(url, shape)
      });
      assert.equal(response.statusCode, 200, `${url} ${JSON.stringify(shape)}`);
      assert.equal(response.json().model, 'cursor/composer-2.5');
      assert.equal(sdk.created[index].model.id, 'composer-2.5');
    }

    const bare = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: modelPayload('/v1/chat/completions', { model: { id: 'composer-2.5' } })
    });
    assert.equal(bare.statusCode, 200);
    assert.equal(bare.json().model, 'composer-2.5');
    assert.equal(bare.json().choices[0].message.content, 'Hello');
    assert.equal(sdk.created.length, cases.length + 1);
    assert.equal(sdk.created.at(-1).model.id, 'composer-2.5');
    const unknown = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: host,
      payload: modelPayload('/v1/responses', { model_id: 'external/grok-4' })
    });
    assert.equal(unknown.statusCode, 200);
    assert.equal(unknown.json().id, 'proxied');
    assert.equal(unknown.json().model, 'external/grok-4');
    assert.equal(calls.at(-1).url, 'https://api.openai.com/v1/responses');
    assert.equal(sdk.created.length, cases.length + 1);

    for (const url of ['/v1/chat/completions', '/v1/responses', '/v1/messages']) {
      const empty = await app.inject({
        method: 'POST',
        url,
        headers: host,
        payload: modelPayload(url, { model: {} })
      });
      assert.equal(empty.statusCode, 400, url);
      assert.equal(empty.json().error.message, 'model is required.');
    }
    const blank = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: modelPayload('/v1/chat/completions', { model: '', model_id: 'cursor/composer-2.5' })
    });
    assert.equal(blank.statusCode, 400);
    assert.equal(blank.json().error.message, 'model is required.');
    const absent = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: host,
      payload: modelPayload('/v1/messages', {})
    });
    assert.equal(absent.statusCode, 400);
    assert.equal(absent.json().error.message, 'model is required.');
    assert.equal(sdk.created.length, cases.length + 1);
  } finally {
    await app.close();
  }
});

test('drops reasoning items from responses input', async () => {
  const { app, prompts } = gateway();
  try {
    const responses = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        input: [
          { type: 'reasoning', summary: [{ type: 'summary_text', text: 'hidden' }] },
          { role: 'user', content: 'Hello there' }
        ]
      }
    });
    assert.equal(responses.statusCode, 200);
    assert.equal(prompts[0], 'Hello there');
    assert.equal(prompts[0].includes('hidden'), false);
  } finally {
    await app.close();
  }
});

test('keeps responses output text from being blank', async () => {
  const tagged = 'Hello <think>secret</think> there';
  const visible = 'Hello  there';
  const steps = [];
  const { app, prompts } = gateway({
    onSend: async (context) => {
      await steps.shift()(context);
    }
  });
  const respond = (payload) => app.inject({
    method: 'POST',
    url: '/v1/responses',
    headers: host,
    payload: { model: 'cursor/composer-2.5', ...payload }
  });
  try {
    steps.push(async ({ sendOptions }) => {
      await sendOptions.onDelta({ update: { type: 'text-delta', text: 'Hello <thi' } });
      await sendOptions.onDelta({ update: { type: 'text-delta', text: 'nk>secret</think> there' } });
    });
    const streamed = await respond({ input: 'Hello there', stream: true });
    const streamedEvents = sseEvents(streamed.body);
    const streamedText = streamedEvents
      .filter(event => event.type === 'response.output_text.delta')
      .map(event => event.delta)
      .join('');
    const streamedDone = streamedEvents.find(event => event.type === 'response.output_text.done');
    const streamedBody = streamedEvents.find(event => event.type === 'response.completed').response;
    assert.equal(streamedText, visible);
    assert.equal(streamedDone.text, visible);
    assert.equal(messageText(streamedBody), visible);
    assert.equal(streamed.body.includes('secret'), false);
    assert.equal(streamedEvents.some(event => event.type === 'response.done'), false);

    steps.push(textSend('Hello <THINK>\nsecret\n</think> there'));
    const folded = await respond({ input: 'Hello there' });
    assert.equal(folded.statusCode, 200);
    assert.equal(messageText(folded.json()), visible);
    assert.equal(folded.json().status, 'completed');

    steps.push(textSend(tagged));
    const plain = await respond({ input: 'Hello there' });
    assert.equal(messageText(plain.json()), visible);
    steps.push(textSend('Next'));
    await respond({ previous_response_id: plain.json().id, input: 'Next' });
    assert.equal(prompts.at(-1).includes(visible), true);
    assert.equal(prompts.at(-1).includes('secret'), false);

    steps.push(textSend('Hello'));
    const hello = await respond({ input: 'Hello there' });
    assert.equal(messageText(hello.json()), 'Hello');
    steps.push(textSend('Hello'));
    const helloStream = await respond({ input: 'Hello there', stream: true });
    const helloDeltas = sseEvents(helloStream.body)
      .filter(event => event.type === 'response.output_text.delta')
      .map(event => event.delta)
      .join('');
    assert.equal(helloDeltas, 'Hello');

    steps.push(async ({ sendOptions }) => {
      await sendOptions.onDelta({ update: { type: 'thinking-delta', text: 'because' } });
      await sendOptions.onDelta({ update: { type: 'text-delta', text: tagged } });
    });
    const both = await respond({ input: 'Hello there' });
    assert.equal(messageText(both.json()), visible);
    assert.equal(both.json().output.find(item => item.type === 'reasoning').summary[0].text, 'because');

    steps.push(async ({ sendOptions }) => {
      await sendOptions.onDelta({ update: { type: 'thinking-delta', text: 'because' } });
    });
    const reasoned = await respond({ input: 'Why' });
    assert.equal(messageText(reasoned.json()), 'because');
    assert.equal(reasoned.json().output.map(item => item.type).join(','), 'reasoning,message');
    assert.equal(reasoned.json().status, 'completed');
    steps.push(textSend('Next'));
    await respond({ previous_response_id: reasoned.json().id, input: 'Next' });
    assert.equal(prompts.at(-1).includes('because'), true);

    steps.push(async ({ sendOptions }) => {
      await sendOptions.onDelta({ update: { type: 'thinking-delta', text: 'because' } });
    });
    const reasonedStream = await respond({ input: 'Why', stream: true });
    const reasonedEvents = sseEvents(reasonedStream.body);
    const reasonedText = reasonedEvents
      .filter(event => event.type === 'response.output_text.delta')
      .map(event => event.delta)
      .join('');
    const reasonedBody = reasonedEvents.find(event => event.type === 'response.completed').response;
    assert.equal(reasonedText, 'because');
    assert.equal(messageText(reasonedBody), 'because');
    assert.equal(reasonedBody.output.find(item => item.type === 'reasoning').summary[0].text, 'because');
    assert.equal(reasonedEvents.some(event => event.type === 'response.reasoning_summary_text.delta' && event.delta === 'because'), true);

    steps.push(async () => {});
    const empty = await respond({ input: 'Hi' });
    assert.equal(messageText(empty.json()), ' ');
    assert.equal(empty.json().status, 'completed');
    assert.deepEqual(empty.json().output.map(item => item.type), ['message']);
    steps.push(textSend('Next'));
    await respond({ previous_response_id: empty.json().id, input: 'Next' });
    assert.equal(prompts.at(-1).includes('Assistant:\n \n'), true);

    steps.push(async () => {});
    const emptyStream = await respond({ input: 'Hi', stream: true });
    const emptyEvents = sseEvents(emptyStream.body);
    const emptyText = emptyEvents
      .filter(event => event.type === 'response.output_text.delta')
      .map(event => event.delta)
      .join('');
    const emptyBody = emptyEvents.find(event => event.type === 'response.completed').response;
    assert.equal(emptyText, ' ');
    assert.equal(messageText(emptyBody), ' ');
    assert.equal(emptyBody.status, 'completed');

    steps.push(textSend(tagged));
    const chat = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        messages: [{ role: 'user', content: 'Hello there' }]
      }
    });
    assert.equal(chat.json().choices[0].message.content, tagged);
    steps.push(textSend(tagged));
    const messages = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Hello there' }]
      }
    });
    assert.equal(messages.json().content.find(block => block.type === 'text').text, tagged);
  } finally {
    await app.close();
  }
});

test('does not add a space message for a tool-call-only response', async () => {
  const steps = [];
  const { app } = gateway({
    hold: true,
    onSend: async (context) => {
      await steps.shift()(context);
    }
  }, { parkTimeoutMs: 5000 });
  const ping = {
    type: 'function',
    name: 'ping',
    description: 'Ping',
    parameters: { type: 'object', properties: { ok: { type: 'boolean' } } }
  };
  const respond = (payload) => app.inject({
    method: 'POST',
    url: '/v1/responses',
    headers: host,
    payload: { model: 'cursor/composer-2.5', tools: [ping], ...payload }
  });
  try {
    steps.push(async ({ options }) => {
      options.local.customTools.ping.execute({ ok: true }, { toolCallId: 'call_ping' }).catch(() => {});
    });
    const parked = await respond({ input: 'ping' });
    assert.equal(parked.statusCode, 200);
    assert.equal(parked.json().output.some(item => item.type === 'message'), false);
    assert.equal(parked.json().output.find(item => item.type === 'function_call').name, 'ping');
    assert.equal(messageText(parked.json()), undefined);

    steps.push(async ({ options, sendOptions }) => {
      await sendOptions.onDelta({ update: { type: 'thinking-delta', text: 'because' } });
      options.local.customTools.ping.execute({ ok: true }, { toolCallId: 'call_reason' }).catch(() => {});
    });
    const streamed = await respond({ input: 'ping', stream: true });
    const events = sseEvents(streamed.body);
    const body = events.find(event => event.type === 'response.completed').response;
    assert.equal(events.some(event => event.type === 'response.output_text.delta'), false);
    assert.equal(body.output.some(item => item.type === 'message'), false);
    assert.deepEqual(body.output.map(item => item.type), ['reasoning', 'function_call']);
    assert.equal(body.output.find(item => item.type === 'reasoning').summary[0].text, 'because');
  } finally {
    await app.close();
  }
});

test('streams chat, responses, and messages', async () => {
  const { app } = gateway();
  try {
    const chat = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        stream: true,
        messages: [{ role: 'user', content: 'Hello there' }]
      }
    });
    assert.equal(chat.statusCode, 200);
    assert.match(chat.headers['content-type'], /text\/event-stream/);
    assert.match(chat.body, /Hello/);
    assert.match(chat.body, /data: \[DONE\]/);
    assert.equal(chat.body.includes('sequence_number'), false);

    const responses = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: host,
      payload: { model: 'cursor/composer-2.5', input: 'Hello there', stream: true }
    });
    assert.match(responses.body, /response\.output_text\.delta/);
    assert.match(responses.body, /response\.completed/);
    assert.match(responses.body, /Hello/);
    const events = responses.body.split('\n\n').filter(Boolean).map(block => {
      return JSON.parse(block.slice(block.indexOf('data: ') + 6));
    });
    assert.equal(events[0].type, 'response.created');
    assert.equal(events.at(-1).type, 'response.completed');
    assert.deepEqual(events.map(event => event.sequence_number), events.map((_, index) => index + 1));

    const messages = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        max_tokens: 16,
        stream: true,
        messages: [{ role: 'user', content: 'Hello there' }]
      }
    });
    assert.match(messages.body, /text_delta/);
    assert.match(messages.body, /message_stop/);
    assert.equal(messages.body.includes('sequence_number'), false);
  } finally {
    await app.close();
  }
});

test('keeps a bounded responses map', async () => {
  const { app } = gateway({}, { responseLimit: 2 });
  try {
    const ids = [];
    for (const text of ['one', 'two', 'three']) {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/responses',
        headers: host,
        payload: { model: 'cursor/composer-2.5', input: text }
      });
      ids.push(response.json().id);
    }
    const oldest = await app.inject({ method: 'GET', url: `/v1/responses/${ids[0]}`, headers: host });
    const newest = await app.inject({ method: 'GET', url: `/v1/responses/${ids[2]}`, headers: host });
    assert.equal(oldest.statusCode, 404);
    assert.equal(newest.statusCode, 200);
  } finally {
    await app.close();
  }
});

test('returns parked tool calls on chat, responses, and messages', async () => {
  const { app } = gateway({
    hold: true,
    onSend: async ({ options, sendOptions }) => {
      await sendOptions.onDelta({ update: { type: 'text-delta', text: 'Using' } });
      options.local.customTools.ping.execute({ ok: true }, { toolCallId: 'call_ping' }).catch(() => {});
    }
  }, { parkTimeoutMs: 5000 });
  const ping = {
    type: 'function',
    function: {
      name: 'ping',
      description: 'Ping',
      parameters: { type: 'object', properties: { ok: { type: 'boolean' } } }
    }
  };
  try {
    const chat = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        messages: [{ role: 'user', content: 'ping' }],
        tools: [ping]
      }
    });
    assert.equal(chat.statusCode, 200);
    assert.equal(chat.json().choices[0].finish_reason, 'tool_calls');
    assert.equal(chat.json().choices[0].message.content, 'Using');
    assert.equal(chat.json().choices[0].message.tool_calls[0].id, 'call_ping');
    assert.equal(chat.json().choices[0].message.tool_calls[0].function.arguments, '{"ok":true}');
    assert.equal(chat.json().choices[0].message.tool_calls[0].namespace, undefined);

    const responses = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        input: 'ping',
        tools: [{ type: 'function', name: 'ping', description: 'Ping', parameters: ping.function.parameters }]
      }
    });
    const call = responses.json().output.find(item => item.type === 'function_call');
    assert.equal(call.call_id, 'call_ping');
    assert.equal(call.name, 'ping');
    assert.equal(call.arguments, '{"ok":true}');
    assert.equal(call.namespace, undefined);

    const messages = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'ping' }],
        tools: [{ name: 'ping', description: 'Ping', input_schema: ping.function.parameters }]
      }
    });
    assert.equal(messages.json().stop_reason, 'tool_use');
    const tool = messages.json().content.find(block => block.type === 'tool_use');
    assert.equal(tool.id, 'call_ping');
    assert.equal(tool.name, 'ping');
    assert.deepEqual(tool.input, { ok: true });
    assert.equal(messages.json().content.find(block => block.type === 'text').text, 'Using');
  } finally {
    await app.close();
  }
});

test('flattens a namespace tool into exec and returns that namespace', async () => {
  const { app, sdk } = gateway({
    hold: true,
    onSend: async ({ options }) => {
      options.local.customTools.exec.execute({ cmd: 'ls' }, { toolCallId: 'call_exec' }).catch(() => {});
    }
  }, { parkTimeoutMs: 5000 });
  const shell = {
    type: 'namespace',
    name: 'shell',
    tools: [{
      type: 'function',
      name: 'exec',
      description: 'Run',
      parameters: { type: 'object', properties: {} }
    }]
  };
  try {
    const chat = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        messages: [{ role: 'user', content: 'run' }],
        tools: [shell]
      }
    });
    assert.equal(chat.statusCode, 200);
    assert.deepEqual(Object.keys(sdk.created.at(-1).local.customTools), ['exec']);
    assert.equal(sdk.created.at(-1).local.customTools.exec.description, 'Run');
    assert.deepEqual(sdk.created.at(-1).local.customTools.exec.inputSchema, shell.tools[0].parameters);
    const toolCall = chat.json().choices[0].message.tool_calls[0];
    assert.equal(toolCall.id, 'call_exec');
    assert.equal(toolCall.function.name, 'exec');
    assert.equal(toolCall.function.arguments, '{"cmd":"ls"}');
    assert.equal(JSON.stringify(toolCall).includes('namespace'), false);

    const responses = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        input: 'run',
        tools: [shell]
      }
    });
    assert.equal(responses.statusCode, 200);
    assert.deepEqual(Object.keys(sdk.created.at(-1).local.customTools), ['exec']);
    const call = responses.json().output.find(item => item.type === 'function_call');
    assert.equal(call.call_id, 'call_exec');
    assert.equal(call.name, 'exec');
    assert.equal(call.namespace, 'shell');
    assert.equal(call.arguments, '{"cmd":"ls"}');

    const streamed = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        input: 'run',
        tools: [shell],
        stream: true
      }
    });
    assert.equal(streamed.statusCode, 200);
    const events = sseEvents(streamed.body);
    const added = events.filter(event => event.type === 'response.output_item.added' && event.item?.type === 'function_call');
    const done = events.filter(event => event.type === 'response.output_item.done' && event.item?.type === 'function_call');
    assert.equal(added.length, 1);
    assert.equal(added[0].item.name, 'exec');
    assert.equal(added[0].item.namespace, 'shell');
    assert.equal(added[0].item.call_id, 'call_exec');
    assert.equal(added[0].item.arguments, '');
    assert.equal(done.length, 1);
    assert.equal(done[0].item.name, 'exec');
    assert.equal(done[0].item.namespace, 'shell');
    assert.equal(done[0].item.call_id, 'call_exec');
    assert.equal(done[0].item.arguments, '{"cmd":"ls"}');
  } finally {
    await app.close();
  }
});

test('emits shell__exec as exec in the shell namespace', async () => {
  const echo = {
    name: 'echo',
    async configured() {
      return true;
    },
    async list(catalog) {
      catalog.push({ id: 'echo/tiny', owned_by: 'echo', display_name: 'Tiny' });
      return catalog;
    },
    async infer(request) {
      assert.deepEqual(request.tools, [{
        name: 'exec',
        description: 'Run',
        parameters: { type: 'object', properties: {} }
      }]);
      return (async function* () {
        yield { type: 'tool_call', id: 'call_flat', name: 'shell__exec', arguments: { cmd: 'pwd' } };
        yield { type: 'done', finish_reason: 'tool_calls' };
      })();
    }
  };
  const app = createServer({
    sdk: fakeSdk(),
    store: memoryStore(),
    env: {},
    providers: [echo]
  });
  const shell = {
    type: 'namespace',
    name: 'shell',
    tools: [{
      type: 'function',
      name: 'exec',
      description: 'Run',
      parameters: { type: 'object', properties: {} }
    }]
  };
  try {
    const responses = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: host,
      payload: {
        model: 'echo/tiny',
        input: 'run',
        tools: [shell]
      }
    });
    assert.equal(responses.statusCode, 200);
    const call = responses.json().output.find(item => item.type === 'function_call');
    assert.equal(call.name, 'exec');
    assert.equal(call.namespace, 'shell');
    assert.equal(call.call_id, 'call_flat');
    assert.equal(call.arguments, '{"cmd":"pwd"}');

    const streamed = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: host,
      payload: {
        model: 'echo/tiny',
        input: 'run',
        tools: [shell],
        stream: true
      }
    });
    assert.equal(streamed.statusCode, 200);
    const events = sseEvents(streamed.body);
    const added = events.filter(event => event.type === 'response.output_item.added' && event.item?.type === 'function_call');
    const done = events.filter(event => event.type === 'response.output_item.done' && event.item?.type === 'function_call');
    assert.equal(added[0].item.name, 'exec');
    assert.equal(added[0].item.namespace, 'shell');
    assert.equal(added[0].item.call_id, 'call_flat');
    assert.equal(added[0].item.arguments, '');
    assert.equal(done[0].item.name, 'exec');
    assert.equal(done[0].item.namespace, 'shell');
    assert.equal(done[0].item.call_id, 'call_flat');
    assert.equal(done[0].item.arguments, '{"cmd":"pwd"}');
  } finally {
    await app.close();
  }
});

test('keeps plain function tools and only unflattens known names', () => {
  const parsed = parseResponses({
    model: 'cursor/composer-2.5',
    input: 'run',
    tools: [
      { name: 'bare', description: 'Bare', parameters: { type: 'object', properties: { a: { type: 'string' } } } },
      {
        type: 'function',
        function: {
          name: 'wrapped',
          description: 'Wrap',
          parameters: { type: 'object', properties: {} }
        }
      },
      {
        type: 'namespace',
        name: 'shell',
        functions: [
          { type: 'function', name: 'exec', description: 'Run', parameters: { type: 'object', properties: {} } },
          {
            type: 'function',
            function: {
              name: 'list_dir',
              description: 'List',
              parameters: { type: 'object', properties: { path: { type: 'string' } } }
            }
          }
        ]
      },
      { type: 'web_search' }
    ]
  }, new Map());
  assert.deepEqual(parsed.tools.map(tool => tool.name), ['bare', 'wrapped', 'exec', 'list_dir']);
  assert.equal(parsed.tools[0].description, 'Bare');
  assert.equal(parsed.tools[1].description, 'Wrap');
  assert.equal(parsed.tools[3].description, 'List');
  assert.deepEqual(parsed.tools[3].parameters, { type: 'object', properties: { path: { type: 'string' } } });
  assert.equal(parsed.namespaces.get('exec'), 'shell');
  assert.equal(parsed.namespaces.get('list_dir'), 'shell');
  assert.equal(parsed.namespaces.has('bare'), false);
  assert.equal(parsed.namespaces.has('wrapped'), false);

  const chat = parseChat({
    model: 'cursor/composer-2.5',
    messages: [{ role: 'user', content: 'run' }],
    tools: [{
      type: 'namespace',
      name: 'shell',
      functions: [{ type: 'function', name: 'exec', description: 'Run', parameters: { type: 'object', properties: {} } }]
    }]
  });
  assert.deepEqual(chat.tools, [{
    name: 'exec',
    description: 'Run',
    parameters: { type: 'object', properties: {} }
  }]);
  assert.equal(chat.namespaces, undefined);

  const body = responseObject({
    text: '',
    reasoning: '',
    toolCalls: [
      { id: 'call_flat', name: 'shell__exec', arguments: { cmd: 'pwd' } },
      { id: 'call_list', name: 'shell__list_dir', arguments: { path: '.' } },
      { id: 'call_miss', name: 'shell__missing', arguments: {} },
      { id: 'call_single', name: 'shell_exec', arguments: {} },
      { id: 'call_plain', name: 'bare', arguments: {} }
    ],
    usage: null,
    finish: 'tool_calls'
  }, {
    id: 'resp_test',
    createdAt: 1,
    model: parsed.model,
    instructions: null,
    previousResponseId: null,
    namespaces: parsed.namespaces
  });
  const byId = Object.fromEntries(body.output.filter(item => item.type === 'function_call').map(item => [item.call_id, item]));
  assert.equal(byId.call_flat.name, 'exec');
  assert.equal(byId.call_flat.namespace, 'shell');
  assert.equal(byId.call_flat.arguments, '{"cmd":"pwd"}');
  assert.equal(byId.call_list.name, 'list_dir');
  assert.equal(byId.call_list.namespace, 'shell');
  assert.equal(byId.call_miss.name, 'shell__missing');
  assert.equal(byId.call_miss.namespace, undefined);
  assert.equal(byId.call_single.name, 'shell_exec');
  assert.equal(byId.call_single.namespace, undefined);
  assert.equal(byId.call_plain.name, 'bare');
  assert.equal(byId.call_plain.namespace, undefined);
});

test('rejects every host except gezellig.localhost', async () => {
  const { app } = gateway();
  try {
    for (const value of ['127.0.0.1:8787', 'localhost:8787', 'other.localhost', '[::1]:8787']) {
      const response = await app.inject({ method: 'GET', url: '/health', headers: { host: value } });
      assert.equal(response.statusCode, 421, value);
    }
    const messages = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { host: '127.0.0.1:8787' },
      payload: { model: 'cursor/composer-2.5', messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(messages.statusCode, 421);
    assert.equal(messages.json().type, 'error');
    const health = await app.inject({ method: 'GET', url: '/health', headers: host });
    assert.equal(health.statusCode, 200);
    assert.equal(health.json().url, 'http://gezellig.localhost:8787/v1');
  } finally {
    await app.close();
  }
});

test('uses the stored cursor key and never the client bearer', async () => {
  let reads = 0;
  const store = memoryStore({ apiKey: 'stored-key' });
  const original = store.get;
  store.get = async key => {
    reads += 1;
    return original(key);
  };
  const { app, sdk } = gateway({}, { store, env: {} });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { ...host, authorization: 'Bearer client-secret' },
      payload: { model: 'cursor/composer-2.5', messages: [{ role: 'user', content: 'Hello there' }] }
    });
    assert.equal(response.statusCode, 200);
    assert.equal(sdk.created[0].apiKey, 'stored-key');
    assert.equal(reads > 0, true);
  } finally {
    await app.close();
  }
});

test('health and models report providers without a cursor sdk', async () => {
  const app = createServer({
    sdk: {},
    store: memoryStore({ apiKey: 'stored-key' }),
    env: {}
  });
  try {
    const health = await app.inject({ method: 'GET', url: '/health', headers: host });
    assert.equal(health.statusCode, 200);
    assert.equal(health.json().ok, true);
    assert.deepEqual(health.json().providers, [
      { name: 'cursor', configured: false },
      { name: 'retail', configured: true },
      { name: 'litellm', configured: false }
    ]);
    const models = await app.inject({ method: 'GET', url: '/v1/models', headers: host });
    assert.equal(models.statusCode, 200);
    assert.ok(models.json().data.every(entry => entry.id.startsWith('retail/')));
    assert.deepEqual(models.json().providers, health.json().providers);
  } finally {
    await app.close();
  }
});

test('health keeps the public url and reports the gateway', async () => {
  const { app } = gateway();
  try {
    const health = await app.inject({ method: 'GET', url: '/health', headers: host });
    assert.equal(health.statusCode, 200);
    const body = health.json();
    assert.equal(body.ok, true);
    assert.equal(body.url, 'http://gezellig.localhost:8787/v1');
    assert.equal(body.status, 'ok');
    assert.equal(pkg.version, '1.0.0');
    assert.equal(body.version, pkg.version);
    assert.equal(body.gateway, true);
    assert.deepEqual(body.providers, [
      { name: 'cursor', configured: true },
      { name: 'retail', configured: true },
      { name: 'litellm', configured: false }
    ]);
  } finally {
    await app.close();
  }
});

test('models with a trailing slash match the unsuffixed list', async () => {
  const { app } = gateway();
  try {
    const models = await app.inject({ method: 'GET', url: '/v1/models', headers: host });
    const slashed = await app.inject({ method: 'GET', url: '/v1/models/', headers: host });
    assert.equal(models.statusCode, 200);
    assert.equal(slashed.statusCode, 200);
    assert.deepEqual(slashed.json(), models.json());
    assert.equal(models.json().data[0].id, 'cursor/composer-2.5');
    const wrong = await app.inject({
      method: 'GET',
      url: '/v1/models/',
      headers: { host: '127.0.0.1:8787' }
    });
    assert.equal(wrong.statusCode, 421);
  } finally {
    await app.close();
  }
});

test('restart-codex calls the injected runner once', async () => {
  const calls = [];
  const app = createServer({
    store: memoryStore(),
    env: {},
    async restartCodex() {
      calls.push('restart');
    }
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/restart-codex',
      headers: host
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { status: 'success' });
    assert.deepEqual(calls, ['restart']);

    const wrong = await app.inject({
      method: 'POST',
      url: '/api/restart-codex',
      headers: { host: 'localhost:8787' }
    });
    assert.equal(wrong.statusCode, 421);
    assert.equal(wrong.json().error.code, 'invalid_host');
    assert.equal(wrong.json().status, undefined);
    assert.deepEqual(calls, ['restart']);
  } finally {
    await app.close();
  }
});

test('restart-codex returns 500 when the runner throws', async () => {
  let calls = 0;
  const app = createServer({
    store: memoryStore(),
    env: {},
    async restartCodex() {
      calls += 1;
      throw new Error('codex restart failed');
    }
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/restart-codex',
      headers: host
    });
    assert.equal(calls, 1);
    assert.equal(response.statusCode, 500);
    assert.notEqual(response.json().status, 'success');
    assert.deepEqual(response.json(), {
      error: {
        message: 'Internal error.',
        type: 'api_error',
        code: null
      }
    });
  } finally {
    await app.close();
  }
});

test('retail/pepper-1 completes via OpenAI-compatible relay', async () => {
  const fetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return { choices: [{ message: { role: 'assistant', content: 'Extra guac' } }] };
    }
  });
  const app = createServer({
    providers: [
      createRetail({
        env: { CHIPOTLE_PEPPER_BASE_URL: 'http://127.0.0.1:3000/v1' },
        fetch
      })
    ]
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: {
        model: 'retail/pepper-1',
        messages: [{ role: 'user', content: 'Hi' }]
      }
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().choices[0].message.content, 'Extra guac');
  } finally {
    await app.close();
  }
});

test('routes cursor only when that provider is configured', async () => {
  const sdk = fakeSdk();
  const echo = {
    name: 'echo',
    async configured() {
      return true;
    },
    async list(catalog) {
      catalog.push({ id: 'echo/tiny', owned_by: 'echo', display_name: 'Tiny' });
      return catalog;
    },
    async infer(request) {
      assert.equal(request.model, 'tiny');
      return (async function* () {
        yield { type: 'text', text: 'pong' };
        yield { type: 'done', finish_reason: 'stop' };
      })();
    }
  };
  const app = createServer({
    sdk,
    store: memoryStore(),
    env: {},
    providers: [
      createCursor({ sdk, store: memoryStore(), env: {} }),
      createRetail({ env: { CHIPOTLE_PEPPER_BASE_URL: '' } }),
      echo
    ]
  });
  try {
    const health = await app.inject({ method: 'GET', url: '/health', headers: host });
    assert.deepEqual(health.json().providers, [
      { name: 'cursor', configured: false },
      { name: 'retail', configured: false },
      { name: 'echo', configured: true }
    ]);

    const models = await app.inject({ method: 'GET', url: '/v1/models', headers: host });
    assert.equal(models.statusCode, 200);
    assert.deepEqual(models.json().data.map(entry => entry.id), ['echo/tiny']);
    assert.deepEqual(models.json().providers, health.json().providers);
    assert.equal(sdk.listed.length, 0);

    const denied = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: { model: 'cursor/composer-2.5', messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(denied.statusCode, 503);
    assert.equal(denied.json().error.code, 'provider_not_configured');
    assert.match(denied.json().error.message, /Provider is not configured: cursor/);
    assert.equal(sdk.created.length, 0);

    const allowed = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: { model: 'echo/tiny', messages: [{ role: 'user', content: 'Hi' }] }
    });
    assert.equal(allowed.statusCode, 200);
    assert.equal(allowed.json().choices[0].message.content, 'pong');
    assert.equal(allowed.json().model, 'echo/tiny');
    assert.equal(sdk.created.length, 0);
  } finally {
    await app.close();
  }
});

test('hosts removal preserves unrelated content and rejects ambiguous blocks', async function removeHosts() {
  const dir = await mkdtemp(join(tmpdir(), 'gezellig-hosts-'));
  const hostsPath = join(dir, 'hosts');
  const block = '# >>> gezellig >>>\r\n127.0.0.1 gezellig.localhost\r\n::1 gezellig.localhost\r\n# <<< gezellig <<<\r\n';
  async function remove(path = hostsPath) {
    const stdout = capture();
    const stderr = capture();
    const code = await main(['node', 'gezellig', 'hosts', '--remove'], {
      stdout,
      stderr,
      env: {},
      hosts: { hostsPath: path }
    });

    return { code, stdout: stdout.text(), stderr: stderr.text() };
  }
  try {
    const before = '# comment\r\n\r\n\r\n';
    const after = '\r\n192.0.2.1 example.test\n\n';
    await writeFile(hostsPath, before + block + after);
    assert.match((await remove()).stdout, /Removed/);
    assert.equal(await readFile(hostsPath, 'utf8'), before + after);
    assert.match((await remove()).stdout, /No gezellig hosts block/);
    assert.equal(await readFile(hostsPath, 'utf8'), before + after);
    const missing = await remove(join(dir, 'missing'));
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /Could not update/);

    const cases = [
      `# prefix # >>> gezellig >>>\n${block}`,
      block + block,
      block + '# >>> gezellig >>>\n',
      '# <<< gezellig <<<\n' + block,
      block.replace('::1 gezellig.localhost', '192.0.2.1 unrelated.test'),
      '# >>> gezellig >>>\n192.0.2.1 other.test\n# <<< gezellig <<<\n',
      '# >>> gezellig >>>\n192.0.2.1 other.test\n',
      '# prefix # >>> gezellig >>>\n# prefix # <<< gezellig <<<\n'
    ];
    for (const [index, input] of cases.entries()) {
      await writeFile(hostsPath, input);
      const result = await remove();
      assert.equal(result.code, 0);
      assert.match(result.stdout, index === 0 ? /Removed/ : /No gezellig hosts block/);
      assert.equal(await readFile(hostsPath, 'utf8'), index === 0 ? '# prefix # >>> gezellig >>>\n' : input);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('listens on 127.0.0.1 and ::1', async (t) => {
  const { app } = gateway();
  try {
    try {
      await listen(app);
    } catch (error) {
      if (error?.code === 'EADDRINUSE') {
        t.skip('port 8787 is already in use');
        return;
      }
      throw error;
    }
    assert.equal(app.server.address().address, '127.0.0.1');
    assert.equal(app.server.address().port, 8787);
    assert.equal(app.v6Server.address().address, '::1');
    assert.equal(app.v6Server.address().port, 8787);
    const allowed = await get({ hostname: '127.0.0.1', port: 8787, headers: { host: 'gezellig.localhost' } });
    const denied = await get({ hostname: '127.0.0.1', port: 8787, headers: { host: '127.0.0.1:8787' } });
    const v6 = await get({ hostname: '::1', port: 8787, family: 6, headers: { host: 'gezellig.localhost:8787' } });
    assert.equal(allowed.status, 200);
    assert.equal(denied.status, 421);
    assert.equal(v6.status, 200);
  } finally {
    await app.close();
  }
});

test('responses tool_choice filters tools passed to Cursor', async () => {
  let sent;
  const { app, sdk } = gateway({
    onSend: async (context) => {
      sent = context.sendOptions;
      await textSend('Hello')(context);
    }
  });
  const tools = [
    { type: 'function', name: 'echo', description: 'Echo', parameters: { type: 'object', properties: {} } },
    { type: 'function', name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } }
  ];
  const respond = (tool_choice) => app.inject({
    method: 'POST',
    url: '/v1/responses',
    headers: host,
    payload: { model: 'cursor/composer-2.5', input: 'Hello there', tools, tool_choice }
  });
  try {
    const none = await respond('none');
    assert.equal(none.statusCode, 200);
    assert.equal(sdk.created.at(-1).local.customTools, undefined);
    assert.deepEqual(sdk.created.at(-1).tools, []);

    const named = await respond({ type: 'function', name: 'echo' });
    assert.equal(named.statusCode, 200);
    assert.deepEqual(Object.keys(sdk.created.at(-1).local.customTools), ['echo']);

    const asString = await respond('ping');
    assert.deepEqual(Object.keys(sdk.created.at(-1).local.customTools), ['ping']);

    const chatStyle = await respond({ type: 'function', function: { name: 'echo' } });
    assert.deepEqual(Object.keys(sdk.created.at(-1).local.customTools), ['echo']);

    const required = await respond('required');
    assert.equal(required.statusCode, 200);
    assert.deepEqual(Object.keys(sdk.created.at(-1).local.customTools).sort(), ['echo', 'ping']);
    assert.equal(sdk.created.at(-1).toolChoice, undefined);
    assert.equal(sdk.created.at(-1).maxOutputTokens, undefined);
    assert.equal(sent.toolChoice, undefined);
    assert.equal(sent.maxOutputTokens, undefined);
    assert.equal(sent.maxTokens, undefined);

    const auto = await respond('auto');
    assert.deepEqual(Object.keys(sdk.created.at(-1).local.customTools).sort(), ['echo', 'ping']);

    const missing = await respond({ type: 'function', name: 'missing' });
    assert.equal(missing.statusCode, 400);
    assert.equal(missing.json().error.type, 'invalid_request_error');
    assert.match(missing.json().error.message, /missing/);
    assert.equal(sdk.created.length, 6);

    const invalid = await respond({ type: 'mcp' });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error.type, 'invalid_request_error');
  } finally {
    await app.close();
  }
});

test('responses max_output_tokens 1 truncates the visible string and the stream', async () => {
  const { app, sdk } = gateway({
    onSend: async ({ sendOptions }) => {
      await sendOptions.onDelta({ update: { type: 'text-delta', text: 'Hello' } });
      await sendOptions.onDelta({ update: { type: 'text-delta', text: ' world' } });
    }
  });
  const respond = (payload) => app.inject({
    method: 'POST',
    url: '/v1/responses',
    headers: host,
    payload: { model: 'cursor/composer-2.5', input: 'Hello there', ...payload }
  });
  try {
    const streamed = await respond({ stream: true, max_output_tokens: 1 });
    assert.equal(streamed.statusCode, 200);
    const events = sseEvents(streamed.body);
    const deltas = events.filter(event => event.type === 'response.output_text.delta');
    const completed = events.find(event => event.type === 'response.completed').response;
    assert.equal(deltas.map(event => event.delta).join(''), 'Hell');
    assert.equal(events.find(event => event.type === 'response.output_text.done').text, 'Hell');
    assert.equal(messageText(completed), 'Hell');
    assert.equal(completed.status, 'completed');
    assert.equal(streamed.body.includes('world'), false);
    assert.equal(streamed.body.includes('Hello'), false);

    const plain = await respond({ max_output_tokens: 1 });
    assert.equal(plain.statusCode, 200);
    assert.equal(messageText(plain.json()), 'Hell');

    for (const max_output_tokens of [-1, 1.5, '1', false]) {
      const rejected = await respond({ max_output_tokens });
      assert.equal(rejected.statusCode, 400, String(max_output_tokens));
      assert.equal(rejected.json().error.type, 'invalid_request_error');
    }
    assert.equal(sdk.created.length, 2);
  } finally {
    await app.close();
  }
});

function messageText(body) {
  const message = body?.output?.find(item => item.type === 'message');
  return message?.content?.find(part => part.type === 'output_text')?.text;
}

function sseEvents(body) {
  return body.split('\n\n').filter(Boolean).map(block => {
    return JSON.parse(block.slice(block.indexOf('data: ') + 6));
  });
}

function modelPayload(url, fields) {
  if (url === '/v1/responses') return { input: 'Hello there', ...fields };
  return { messages: [{ role: 'user', content: 'Hello there' }], ...fields };
}

function get(options) {
  return new Promise((resolve, reject) => {
    const req = http.request({ method: 'GET', path: '/health', ...options }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
    req.end();
  });
}
