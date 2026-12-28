import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Stream } from 'openai/streaming';
import { platformWorkspace } from './platform-workspace.mjs';

const endpoint = new URL(process.env.GEZELLIG_LOCAL_URL);
assert.equal(endpoint.protocol, 'http:');
assert.equal(endpoint.hostname, '127.0.0.1');
assert.equal(endpoint.pathname, '/');
const keys = (await readFile(process.env.GEZELLIG_LOCAL_KEYS, 'utf8')).trim().split(/\r?\n/);
assert.equal(keys.length, 2);
const model = 'openai/gpt-6.3-astra';
const expiry = new Date(Date.now() + 36 * 3600000).toISOString();
const tools = [
  {
    type: 'function',
    name: 'read_tag',
    description: 'Read the tag on the parcel.',
    parameters: {
      type: 'object',
      properties: { label: { type: 'string' } },
      required: ['label'],
      additionalProperties: false
    }
  }
];

async function profile(t, capture = false) {
  const requests = [];
  const upstream = [];
  const gate = { started: null, release: null };
  async function transport(url, init) {
    const target = new URL(url);
    assert.equal(target.origin, 'https://api.openai.com');
    assert.ok(['/v1/models', '/v1/responses', '/v1/responses/input_tokens'].includes(target.pathname));
    assert.equal(init.redirect, 'error');
    const body = init.body && JSON.parse(init.body);
    const authorization = new Headers(init.headers).get('authorization');
    requests.push({ path: target.pathname, body, key: keys.indexOf(authorization?.slice(7)) });
    if (target.pathname === '/v1/responses') {
      const count = requests.findLast(item => item.path.endsWith('/input_tokens'));
      assert.deepEqual(body.input, count.body.input);
      assert.deepEqual(body.tools, count.body.tools);
      assert.equal(body.store, false);
      assert.ok((await store.get('openai')).grant.held > 0);
    }
    const response = await fetch(endpoint.origin + target.pathname, init);
    if (capture && target.pathname === '/v1/responses' && response.ok) {
      const copy = response.clone();
      upstream.push(
        (async function captureUpstream() {
          let text = '';
          let status;
          for await (const event of Stream.fromSSEResponse(copy, new AbortController())) {
            if (event.type === 'response.output_text.delta') text += event.delta;
            if (event.response?.status) status = event.response.status;
          }

          return { text, status };
        })()
      );
    }
    if (target.pathname.endsWith('/input_tokens') && gate.started) {
      gate.started.resolve();
      await gate.release.promise;
    }

    return response;
  }

  const { app, call, run, store } = await platformWorkspace(t, keys, transport);

  return { app, call, run, requests, upstream, store, gate };
}

test('counting, reconciliation, and refusal', async t => {
  const p = await profile(t);
  const server = p.app();
  await p.run(['openai', 'budget', '1', expiry, '--stdin'], { input: keys[0] + '\n' });
  const result = await p.call(server, { model, input: 'Reply hello.', max_output_tokens: 64 });
  assert.equal(result.statusCode, 200);
  assert.ok(result.json().usage.input_tokens > 0);
  const grant = (await p.store.get('openai')).grant;
  assert.ok(grant.spent > 0);
  assert.equal(grant.held, 0);
  await p.run(['openai', 'budget', '1', expiry]);
  assert.equal((await p.store.get('openai')).grant.spent, grant.spent);
  await p.run(['openai', 'budget', '1', expiry, '--stdin'], { input: 'wrong-disposable-key\n' });
  const refused = await p.call(server, { model, input: 'Hello', max_output_tokens: 64 });
  assert.ok(refused.statusCode >= 400);
  assert.equal(p.requests.filter(item => item.path === '/v1/responses').length, 1);
});

test('a positive allowance can be too small for the counted prompt', async function oversizedPrompt(t) {
  const p = await profile(t);
  const server = p.app();
  await p.run(['openai', 'after-codex', '0.01', expiry, model, '--stdin'], { input: keys[0] + '\n' });
  const input = 'HELLO '.repeat(3000).trim();
  const before = (await server.gezellig.usage()).providers[0];
  assert.equal(before.afterCodex, model);
  assert.equal(before.credit.remainingUsd, 0.01);
  const result = await p.call(server, { model, input });
  assert.equal(result.statusCode, 429);
  assert.equal(result.json().error.code, 'platform_budget_exhausted');
  assert.deepEqual(p.requests.filter(item => item.body).map(item => item.path), [
    '/v1/responses/input_tokens'
  ]);
  const after = (await server.gezellig.usage()).providers[0];
  assert.deepEqual(after.credit, before.credit);
  assert.equal(after.afterCodex, model);
});

test('overlapping gateways retain an uncertain hold after cancellation', async t => {
  const p = await profile(t);
  const first = p.app();
  const second = p.app();
  await p.run(['openai', 'budget', '0.01', expiry, '--stdin'], { input: keys[0] + '\n' });
  await Promise.all([first.gezellig.usage(), second.gezellig.usage()]);
  const url = await first.listen({ host: '127.0.0.1', port: 0 });
  const controller = new AbortController();
  const payload = {
    model,
    stream: true,
    input: 'Number as many European towns as possible, describing each.',
    max_output_tokens: 4096
  };
  const response = await fetch(url + '/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: controller.signal
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  assert.ok((await reader.read()).value.length);
  const held = (await second.gezellig.usage()).providers[0].credit.heldUsd;
  assert.ok(held > 0.0099 && held <= 0.01);
  assert.equal((await p.call(second, payload)).statusCode, 429);
  assert.equal(p.requests.filter(item => item.path === '/v1/responses').length, 1);
  controller.abort();
  await reader.cancel().catch(() => {});
  await first.close();
  assert.equal((await second.gezellig.usage()).providers[0].credit.heldUsd, held);
});

test('grant replacement rejects both response and parked tool continuations', async t => {
  const p = await profile(t);
  const server = p.app();
  await p.run(['openai', 'budget', '1', expiry, '--stdin'], { input: keys[0] + '\n' });
  const ordinary = await p.call(server, { model, input: 'Reply hello.', max_output_tokens: 64 });
  assert.equal(ordinary.statusCode, 200);
  const prior = ordinary.json();
  const text = prior.output.find(item => item.type === 'message').content[0].text;
  assert.ok(text.trim());
  const continued = await p.call(server, {
    model,
    previous_response_id: prior.id,
    input: 'Repeat your reply.',
    max_output_tokens: 64
  });
  assert.equal(continued.statusCode, 200);
  assert.ok(continued.json().usage.input_tokens > 0);
  const history = p.requests.at(-1).body.input;
  assert.equal(history.find(item => item.role === 'assistant').content, text);

  const request = {
    model,
    tools,
    input: 'Call read_tag with label ABC now.',
    tool_choice: 'required',
    max_output_tokens: 320
  };
  const first = await p.call(server, request);
  const second = await p.call(server, request);
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  const call1 = first.json().output.find(item => item.type === 'function_call');
  const call2 = second.json().output.find(item => item.type === 'function_call');
  assert.ok(call1 && call2);
  await p.run(['openai', 'budget', '1', expiry, '--stdin'], { input: keys[1] + '\n' });
  const output = call => [{ type: 'function_call_output', call_id: call.call_id, output: 'Tulip-2801' }];
  const attached = await p.call(server, {
    model,
    tools,
    previous_response_id: first.json().id,
    input: output(call1),
    max_output_tokens: 320
  });
  const detached = await p.call(server, { model, tools, input: output(call2), max_output_tokens: 320 });
  const plain = await p.call(server, {
    model,
    previous_response_id: prior.id,
    input: 'Continue.',
    max_output_tokens: 64
  });
  assert.equal(attached.statusCode, 409);
  assert.equal(detached.statusCode, 409);
  assert.equal(plain.statusCode, 409);
  assert.equal(p.requests.filter(item => item.key === 1 && item.body).length, 0);
});

test('disabling during counting prevents generation', async t => {
  const p = await profile(t);
  const server = p.app();
  await p.run(['openai', 'budget', '1', expiry, '--stdin'], { input: keys[0] + '\n' });
  p.gate.started = Promise.withResolvers();
  p.gate.release = Promise.withResolvers();
  const pending = p.call(server, { model, input: 'Reply hello.', max_output_tokens: 64 });
  await p.gate.started.promise;
  try {
    await p.run(['disable', 'openai']);
  } finally {
    p.gate.release.resolve();
  }
  assert.ok((await pending).statusCode >= 400);
  assert.equal(p.requests.filter(item => item.path === '/v1/responses').length, 0);
});

test('native token limits preserve upstream text and finish in HTTP and SSE', async function nativeLimits(t) {
  const p = await profile(t, true);
  const server = p.app();
  await p.run(['openai', 'budget', '1', expiry, '--stdin'], { input: keys[0] + '\n' });
  const prompt =
    'Print exactly: "information information information information information information information information information information information information"';
  for (const stream of [false, true]) {
    const result = await p.call(server, { model, input: prompt, max_output_tokens: 16, stream });
    assert.equal(result.statusCode, 200);
    const upstream = await p.upstream.at(-1);
    let body;
    let text = '';
    if (stream) {
      const response = new Response(result.body, { headers: { 'content-type': 'text/event-stream' } });
      for await (const event of Stream.fromSSEResponse(response, new AbortController())) {
        if (event.type === 'response.output_text.delta') text += event.delta;
        if (event.type === 'response.completed' || event.type === 'response.incomplete')
          body = event.response;
      }
    } else {
      body = result.json();
      text = body.output.find(item => item.type === 'message')?.content[0].text;
    }
    assert.equal(text, upstream.text);
    assert.equal(body.status, upstream.status);
    if (upstream.status === 'incomplete') assert.equal(body.incomplete_details.reason, 'max_output_tokens');
  }
});
