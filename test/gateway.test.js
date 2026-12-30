import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Storage } from 'cli-storage';
import { createServer, HOSTNAME } from 'gezellig';

const headers = { host: HOSTNAME };
const model = 'gezellig/auto';
const words = 'Gezellig met z’n allen';
const messages = [{ role: 'user', content: words }];

// A local text conversion service. Each character uses one unit of its
// allowance. A copy operation returns the converted text to the caller's tool.
function convert(name, changeCase, { reset, remaining = 100, supportsTools = true } = {}) {
  const account = { remaining, reset, copies: new Set() };
  return {
    name,
    account,
    supportsTools,
    billing: 'subscription',
    async configured() {
      return true;
    },
    async status() {
      return {
        configured: true,
        available: account.available ?? account.remaining > 0,
        cappedModels: account.cappedModels,
        windows: account.windows ?? [{ remaining: account.remaining, resetsAt: account.reset }],
        modelWindows: account.modelWindows,
        credit: account.credit,
        models: [{ id: 'text' }]
      };
    },
    async list() {
      return [{ id: name + '/text' }];
    },
    pendingRun(request) {
      return request.messages.some(message => account.copies.has(message.toolCallId));
    },
    async *infer(request) {
      const last = request.messages.at(-1);
      const content = changeCase(last.content);
      account.remaining = Math.max(0, account.remaining - last.content.length);
      if (last.role === 'tool') {
        assert.ok(account.copies.delete(last.toolCallId));
      } else if (
        request.tools.some(tool => tool.name === 'copy') ||
        request.toolChoice?.mode === 'function'
      ) {
        const id = 'copy_' + account.copies.size;
        account.copies.add(id);
        yield {
          type: 'tool_call',
          id,
          name: request.toolChoice?.name || 'copy',
          arguments: { input: content }
        };
        yield { type: 'done', finish_reason: 'tool_calls' };
        return;
      }
      yield { type: 'text', text: content };
      yield { type: 'done', finish_reason: 'stop' };
    }
  };
}

function gateway(t, options) {
  const app = createServer({ env: {}, ...options });
  t.after(() => app.close());
  const post = (payload, url = '/v1/chat/completions') =>
    app.inject({ method: 'POST', url, headers, payload });
  return { app, post };
}

function events(reply) {
  return reply.body
    .split('\n')
    .filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)));
}

test('the automatic route consumes the earliest reset first and skips a depleted provider', async function depletion(t) {
  const upper = convert('upper', text => text.toUpperCase(), {
    reset: new Date(Date.now() + 3600000).toISOString()
  });
  const lower = convert('lower', text => text.toLowerCase(), {
    reset: new Date(Date.now() + 600000).toISOString(),
    remaining: words.length
  });
  const { app, post } = gateway(t, {
    providers: [upper, lower],
    route: { strategy: 'reset', models: ['upper/text', 'lower/text'] }
  });
  const list = await app.inject({ url: '/v1/models', headers });
  assert.deepEqual(
    list.json().data.map(item => item.id),
    [model, 'upper/text', 'lower/text']
  );
  const [automatic, full, limited] = list.json().data;
  assert.doesNotMatch(automatic.description, /% left/);
  assert.match(full.description, /100% left/);
  assert.ok(limited.description.startsWith(words.length + '% left'));
  const first = await post({ model, messages });
  assert.equal(first.headers['x-gezellig-model'], 'lower/text');
  assert.equal(first.json().choices[0].message.content, 'gezellig met z’n allen');
  const [usage, updated] = await Promise.all([
    app.inject({ url: '/v1/usage', headers }),
    app.inject({ url: '/v1/models', headers })
  ]);
  assert.match(updated.json().data[2].description, /^0% left/);
  assert.deepEqual(usage.json().route, ['upper/text', 'lower/text']);
  assert.deepEqual(usage.json().next, { text: 'upper/text', tools: 'upper/text' });
  assert.equal(usage.json().providers[1].available, false);
  const next = await post({ model, messages });
  assert.equal(next.headers['x-gezellig-model'], 'upper/text');
  assert.equal(next.json().choices[0].message.content, 'GEZELLIG MET Z’N ALLEN');
  upper.account.remaining = 0;
  const empty = await post({ model, messages });
  assert.equal(empty.statusCode, 429);
  assert.equal(empty.json().error.code, 'quota_exhausted');
});

test('model descriptions distinguish reset periods, unknown allowances and local estimates', async function budgets(t) {
  const fast = convert('fast', text => text);
  const limited = convert('limited', text => text);
  const platform = convert('openai', text => text);
  fast.account.modelWindows = {
    text: [
      { minutes: 300, remaining: 75.125 },
      { minutes: 10080, remaining: 0.001 }
    ]
  };
  limited.account.windows = [];
  platform.billing = 'platform';
  platform.account.credit = { limitUsd: 8, remainingUsd: 3, heldUsd: 1, source: 'local-estimate' };
  const { app } = gateway(t, { providers: [fast, limited, platform] });

  const [shared, unknown, local] = await app.gezellig.catalog();
  assert.equal(shared.description, '75.13% left (5h) · <0.01% left (weekly) · Routes requests to fast.');
  assert.equal(unknown.description, 'Budget unknown · Routes requests to limited.');
  assert.match(local.description, /^37\.5% left \(local estimate\) .*Platform API budget\. Charges can apply\./);
});

test('a fixed route skips text-only models for tools and pins an outstanding tool result', async t => {
  const upper = convert('upper', text => text.toUpperCase(), { supportsTools: false });
  const lower = convert('lower', text => text.toLowerCase(), { remaining: words.length });
  const { post } = gateway(t, { providers: [upper, lower], route: ['upper/text', 'lower/text'] });
  const tools = [{ type: 'function', function: { name: 'copy', parameters: { type: 'object' } } }];
  const first = await post({ model, messages, tools });
  assert.equal(first.headers['x-gezellig-model'], 'lower/text');
  const answer = first.json().choices[0].message;
  assert.equal(answer.tool_calls[0].function.name, 'copy');
  const result = { role: 'tool', tool_call_id: answer.tool_calls[0].id, content: 'COPIED' };
  const last = await post({ model, messages: [...messages, answer, result] });
  assert.equal(last.headers['x-gezellig-model'], 'lower/text');
  assert.equal(last.json().choices[0].message.content, 'copied');
  const stale = await post({ model, messages: [...messages, answer, result] });
  assert.equal(stale.json().error.code, 'tool_session_missing');
  assert.equal(upper.account.remaining, 100);
});

test('a Responses stream keeps custom tool types and IDs through retrieval and execution', async t => {
  const upper = convert('upper', text => text.toUpperCase());
  const { app, post } = gateway(t, { providers: [upper], route: ['upper/text'] });
  const request = {
    model,
    input: words,
    tools: [{ type: 'custom', name: 'copy' }],
    tool_choice: { type: 'custom', name: 'copy' },
    stream: true
  };
  const reply = await post(request, '/v1/responses');
  assert.equal(reply.statusCode, 200);
  const frames = events(reply);
  const added = frames.find(frame => frame.type === 'response.output_item.added').item;
  assert.equal(added.type, 'custom_tool_call');
  assert.equal(added.input, '');
  const delta = frames.find(frame => frame.type === 'response.custom_tool_call_input.delta');
  assert.equal(delta.item_id, added.id);
  assert.equal(delta.delta, 'GEZELLIG MET Z’N ALLEN');
  const completed = frames.at(-1).response;
  assert.equal(completed.output[0].id, added.id);
  assert.equal(completed.output[0].input, delta.delta);
  const found = await app.inject({ url: '/v1/responses/' + completed.id, headers });
  assert.deepEqual(found.json(), completed);
  const followup = await post(
    {
      model,
      previous_response_id: completed.id,
      store: false,
      input: [{ type: 'custom_tool_call_output', call_id: added.call_id, output: 'copied' }]
    },
    '/v1/responses'
  );
  const body = followup.json();
  assert.equal(body.output[0].content[0].text, 'COPIED');
  assert.equal((await app.inject({ url: '/v1/responses/' + body.id, headers })).statusCode, 404);
});

test('previous_response_id keeps the original model when route order changes', async t => {
  const upper = convert('upper', text => text.toUpperCase());
  const lower = convert('lower', text => text.toLowerCase());
  const route = ['lower/text', 'upper/text'];
  const { post } = gateway(t, { providers: [upper, lower], route });
  const first = await post({ model, input: words }, '/v1/responses');
  route.reverse();
  const next = await post({ model, previous_response_id: first.json().id, input: 'NEXT' }, '/v1/responses');
  assert.equal(next.headers['x-gezellig-model'], 'lower/text');
  assert.equal(next.json().output[0].content[0].text, 'next');
  assert.equal(upper.account.remaining, 100);
});

test('only a confirmed model cap permits the opted-in Platform route', async t => {
  const codex = convert('codex', text => text.toUpperCase(), { remaining: 0 });
  const platform = convert('openai', text => text.toLowerCase());
  const other = convert('other', text => text);
  platform.billing = 'platform';
  platform.afterCodex = async () => 'openai/text';
  const route = { strategy: 'reset', models: ['other/text', 'codex/text'] };
  const { app, post } = gateway(t, { providers: [codex, platform, other], route });
  const usage = async () => (await app.inject({ url: '/v1/usage', headers })).json();
  assert.equal((await usage()).next.text, 'other/text');
  codex.account.cappedModels = ['different'];
  assert.equal((await usage()).next.text, 'other/text');
  codex.account.cappedModels = ['text'];
  const capped = await usage();
  assert.deepEqual(capped.route, ['codex/text', 'openai/text', 'other/text']);
  assert.equal(capped.next.text, 'openai/text');
  const reply = await post({ model, messages });
  assert.equal(reply.headers['x-gezellig-model'], 'openai/text');
  assert.equal(reply.json().choices[0].message.content, words.toLowerCase());
  const blocked = await app.inject({
    method: 'POST', url: '/v1/chat/completions',
    headers: { ...headers, 'x-gezellig-client': 'codex' },
    payload: { model: 'openai/text', messages }
  });
  assert.equal(blocked.json().error.code, 'client_billing_unsupported');
  const codexAuto = await app.inject({
    method: 'POST', url: '/v1/chat/completions',
    headers: { ...headers, 'x-gezellig-client': 'codex' },
    payload: { model, messages }
  });
  assert.equal(codexAuto.headers['x-gezellig-model'], 'other/text');
  platform.afterCodex = async () => null;
  assert.deepEqual((await usage()).route.sort(), ['codex/text', 'other/text']);
  assert.equal((await post({ model, messages })).headers['x-gezellig-model'], 'other/text');
});

test('Codex discovery and private launch exclude Platform, and aliases continue their resolved target', async t => {
  const codex = convert('codex', text => text.toUpperCase());
  const platform = convert('openai', text => text.toLowerCase());
  platform.billing = 'platform';
  platform.afterCodex = async () => 'openai/text';
  const { app, post } = gateway(t, { providers: [codex, platform], route: ['codex/text'] });
  const codexHeaders = { ...headers, 'x-gezellig-client': 'codex' };
  const catalog = await app.inject({ url: '/v1/models', headers: codexHeaders });
  assert.deepEqual(catalog.json().data.map(item => item.id), [model, 'codex/text']);
  const usage = await app.inject({ url: '/v1/usage', headers: codexHeaders });
  assert.deepEqual(usage.json().providers.map(item => item.name), ['codex']);
  assert.deepEqual(usage.json().route, ['codex/text']);
  const first = await post({ model: 'text', input: words }, '/v1/responses');
  const next = await post({ model: 'codex/text', previous_response_id: first.json().id, input: 'next' }, '/v1/responses');
  assert.equal(next.statusCode, 200);
  assert.equal(next.headers['x-gezellig-model'], 'codex/text');
  const switched = await post({ model, previous_response_id: first.json().id, input: 'next' }, '/v1/responses');
  assert.equal(switched.json().error.code, 'response_model_mismatch');

  const isolated = gateway(t, { providers: [codex, platform], codexOnly: true });
  const denied = await isolated.post({ model: 'openai/text', messages });
  assert.equal(denied.json().error.code, 'client_billing_unsupported');
});

test('a Platform response cannot continue after its automatic permission is revoked', async function revoked(t) {
  const codex = convert('codex', text => text, { remaining: 0 });
  codex.account.cappedModels = ['text'];
  const platform = convert('openai', text => text.toLowerCase());
  const other = convert('other', text => text);
  platform.billing = 'platform';
  platform.afterCodex = async () => 'openai/text';
  const { post } = gateway(t, {
    providers: [codex, platform, other],
    route: ['codex/text', 'other/text']
  });
  const first = await post({ model, input: words }, '/v1/responses');
  assert.equal(first.headers['x-gezellig-model'], 'openai/text');
  platform.afterCodex = async () => null;
  const next = await post({ model, previous_response_id: first.json().id, input: 'NEXT' }, '/v1/responses');
  assert.equal(next.statusCode, 404);
  assert.equal(other.account.remaining, 100);
  const fresh = await post({ model, input: 'NEXT' }, '/v1/responses');
  assert.equal(fresh.headers['x-gezellig-model'], 'other/text');
});

test('an unfinished stream reports the failure and never retries the prompt', async t => {
  const lower = convert('lower', text => text.toLowerCase());
  const upper = convert('upper', text => text.toUpperCase());
  const original = lower.infer;
  lower.infer = async function* (request) {
    for await (const event of original(request)) {
      if (event.type === 'done') throw new Error('internal diagnostic');
      yield event;
    }
  };
  const { post } = gateway(t, { providers: [lower, upper], route: ['lower/text', 'upper/text'] });
  const reply = await post({ model, messages, stream: true });
  const frames = events(reply);
  assert.equal(frames.at(-1).error.message, 'Provider stream failed.');
  assert.doesNotMatch(reply.body, /internal diagnostic|\[DONE\]/);
  assert.equal(upper.account.remaining, 100);
});

test('gateway authentication applies to health, usage, models and all three wire formats', async t => {
  const { app } = gateway(t, { providers: [], token: 'local-only' });
  for (const url of ['/health', '/v1/usage', '/v1/models', '/v1/responses/id']) {
    assert.equal((await app.inject({ url, headers })).statusCode, 401);
  }
  for (const url of ['/v1/responses', '/v1/messages', '/v1/chat/completions']) {
    const reply = await app.inject({ method: 'POST', url, headers, payload: { model, messages } });
    assert.equal(reply.statusCode, 401);
    assert.equal(reply.json().error.type, 'authentication_error');
  }
  for (const credential of [{ authorization: 'Bearer local-only' }, { 'x-api-key': 'local-only' }]) {
    const valid = { ...headers, ...credential };
    const accepted = await app.inject({ url: '/health', headers: valid });
    assert.equal(accepted.statusCode, 200);
    assert.doesNotMatch(accepted.body, /local-only/);
    const crossOrigin = await app.inject({
      url: '/health',
      headers: { ...valid, origin: 'https://other.example' }
    });
    assert.equal(crossOrigin.statusCode, 403);
  }
});

test('switching a live proxy destination also switches its credentials and model catalog', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gezellig-proxy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Storage({ directory, namespace: 'gezellig', backend: 'file' });
  await store.set('enabled', ['litellm']);
  const { app, post } = gateway(t, { store });
  for (const [name, changeCase, apiKey] of [
    ['upper', text => text.toUpperCase(), 'alpha'],
    ['lower', text => text.toLowerCase(), 'beta']
  ]) {
    const { app: service } = gateway(t, {
      providers: [convert(name, changeCase)],
      token: apiKey,
      allowLoopbackAddress: true
    });
    const baseUrl = (await service.listen({ host: '127.0.0.1', port: 0 })) + '/v1';
    await store.set('litellm', { baseUrl, apiKey });
    const id = 'litellm/' + name + '/text';
    const catalog = await app.inject({ url: '/v1/models', headers });
    assert.deepEqual(
      catalog.json().data.map(entry => entry.id),
      [id]
    );
    const answer = await post({ model: id, messages });
    assert.equal(answer.statusCode, 200);
    assert.equal(answer.json().choices[0].message.content, changeCase(words));
    assert.equal(answer.headers['x-gezellig-model'], id);
    assert.doesNotMatch(answer.body, /alpha|beta/);
  }
});

test('unsupported media and ambiguous tool names fail before any allowance is used', async t => {
  const upper = convert('upper', text => text.toUpperCase());
  const { post } = gateway(t, { providers: [upper], route: ['upper/text'] });
  const text = { type: 'text', text: 'Describe this picture' };
  for (const [url, type] of [
    ['/v1/messages', 'image'],
    ['/v1/responses', 'input_image'],
    ['/v1/chat/completions', 'image_url']
  ]) {
    const input = [{ role: 'user', content: [text, { type }] }];
    const reply = await post({ model, [url.endsWith('responses') ? 'input' : 'messages']: input }, url);
    assert.equal(reply.statusCode, 400);
    assert.match(reply.json().error.message, /attachment/);
  }
  const copy = { type: 'function', function: { name: 'copy' } };
  const duplicate = await post({ model, messages, tools: [copy, copy] });
  assert.equal(duplicate.statusCode, 400);
  assert.equal(duplicate.json().error.code, 'invalid_tool');
  assert.equal(upper.account.remaining, 100);
});

test('closing a listening gateway cancels an active request before waiting for its connection', {
  timeout: 5000
}, async () => {
  const started = Promise.withResolvers();
  const service = convert('upper', text => text.toUpperCase());
  service.infer = async function* (request, { signal }) {
    started.resolve(signal);
    await once(signal, 'abort');
    signal.throwIfAborted();
  };
  const app = createServer({ providers: [service], allowLoopbackAddress: true, env: {} });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const request = fetch(url + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'upper/text', messages })
  });
  const signal = await started.promise;
  assert.equal(signal.aborted, false);
  const [response] = await Promise.all([request, app.close()]);
  assert.equal(signal.aborted, true);
  assert.equal(response.status, 499);
  await response.body?.cancel();
});

test('two namespaces can expose the same tool without losing the selected namespace', async t => {
  const upper = convert('upper', text => text.toUpperCase());
  const { post } = gateway(t, { providers: [upper], route: ['upper/text'] });
  const tools = ['clipboard', 'editor'].map(name => ({
    type: 'namespace',
    name,
    tools: [{ type: 'function', name: 'copy', parameters: { type: 'object' } }]
  }));
  const url = '/v1/responses';
  for (const namespace of ['clipboard', 'editor']) {
    const tool_choice = { type: 'function', name: 'copy', namespace };
    const response = await post({ model, input: words, tools, tool_choice, stream: true }, url);
    assert.equal(response.statusCode, 200);
    const frames = events(response);
    const call = frames.at(-1).response.output[0];
    assert.equal(call.name, 'copy');
    assert.equal(call.namespace, namespace);
    assert.equal(frames.find(frame => frame.type === 'response.output_item.added').item.namespace, namespace);
    const input = [{ type: 'function_call_output', call_id: call.call_id, output: 'copied' }];
    const followup = await post({ model, input }, url);
    assert.equal(followup.json().output[0].content[0].text, 'COPIED');
  }
});
