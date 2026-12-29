import assert from 'node:assert/strict';
import test from 'node:test';
import OpenAI from 'openai';
import { createServer, HOSTNAME } from 'gezellig';

function frames(body) {
  const events = [];
  for (const line of body.split('\n')) {
    if (line.startsWith('data: ') && line !== 'data: [DONE]') events.push(JSON.parse(line.slice(6)));
  }

  return events;
}

async function gateway(t, infer) {
  const provider = {
    name: 'local',
    billing: 'subscription',
    async configured() { return true; },
    async list() { return [{ id: 'local/text' }]; },
    infer
  };
  const app = createServer({ providers: [provider], env: {}, allowLoopbackAddress: true });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());

  return async (path, body) => fetch(url + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'local/text', ...body })
  });
}

test('Messages streams close each block before the next and preserve parallel tool results', async function run(t) {
  const seen = [];
  const post = await gateway(t, async function* infer(request) {
    seen.push(request);
    yield { type: 'reasoning', text: 'Consider' };
    yield { type: 'text', text: 'Copy' };
    yield { type: 'tool_call', id: 'one', name: 'copy', arguments: { value: 'A' } };
    yield { type: 'tool_call', id: 'two', name: 'copy', arguments: { value: 'B' } };
    yield { type: 'usage', input_tokens: 7, output_tokens: 3 };
    yield { type: 'done', finish_reason: 'tool_calls' };
  });
  const response = await post('/v1/messages', {
    stream: true,
    system: 'Be brief',
    messages: [
      { role: 'user', content: 'Copy both values.' },
      { role: 'system', content: [{ type: 'text', text: 'Keep the original order.' }] },
      { role: 'assistant', content: [
        { type: 'tool_use', id: 'one', name: 'copy', input: { value: 'A' } },
        { type: 'tool_use', id: 'two', name: 'copy', input: { value: 'B' } }
      ] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'one', content: 'ok' },
        { type: 'tool_result', tool_use_id: 'two', content: 'failed', is_error: true }
      ] }
    ],
    tools: [{ name: 'copy', input_schema: { type: 'object' } }]
  });
  assert.equal(response.status, 200);
  const events = frames(await response.text());
  const blocks = events.filter(event => event.type === 'content_block_start');
  assert.deepEqual(blocks.map(event => [event.index, event.content_block.type]),
    [[0, 'thinking'], [1, 'text'], [2, 'tool_use'], [3, 'tool_use']]);
  const stops = [];
  const inputs = [];
  for (const event of events) {
    if (event.type === 'content_block_stop') stops.push(event.index);
    if (event.delta?.type === 'input_json_delta') inputs.push(event.delta.partial_json);
  }
  assert.deepEqual(stops, [0, 1, 2, 3]);
  assert.deepEqual(inputs, ['{"value":"A"}', '{"value":"B"}']);
  assert.deepEqual(events.at(-2).usage, { input_tokens: 7, output_tokens: 3 });
  assert.equal(events.at(-2).delta.stop_reason, 'tool_use');
  assert.equal(events.at(-1).type, 'message_stop');
  assert.deepEqual(seen[0].messages.slice(0, 3), [
    { role: 'system', content: 'Be brief' },
    { role: 'user', content: 'Copy both values.' },
    { role: 'system', content: 'Keep the original order.' }
  ]);
  assert.deepEqual(seen[0].messages.slice(-2), [
    { role: 'tool', toolCallId: 'one', content: 'ok', isError: false },
    { role: 'tool', toolCallId: 'two', content: 'failed', isError: true }
  ]);
});

test('Responses keeps namespaced custom input and linked response history through HTTP', async function run(t) {
  const seen = [];
  const post = await gateway(t, async function* infer(request) {
    seen.push(request);
    if (seen.length === 1) {
      const name = request.toolChoice.name;
      yield { type: 'tool_call', id: 'call_1', name, arguments: { input: 'patch text' } };
      yield { type: 'done', finish_reason: 'tool_calls' };
    } else {
      yield { type: 'text', text: 'finished' };
      yield { type: 'done', finish_reason: 'stop' };
    }
  });
  const tools = ['editor', 'shell'].map(name => ({
    type: 'namespace', name, tools: [{ type: 'custom', name: 'patch' }]
  }));
  const first = await post('/v1/responses', {
    input: 'edit', tools, tool_choice: { type: 'custom', name: 'patch', namespace: 'shell' }, stream: true
  });
  assert.equal(first.status, 200);
  const events = frames(await first.text());
  const added = events.find(event => event.type === 'response.output_item.added').item;
  const completed = events.at(-1).response;
  assert.equal(added.namespace, 'shell');
  assert.equal(added.type, 'custom_tool_call');
  assert.equal(completed.output[0].id, added.id);
  assert.equal(completed.output[0].input, 'patch text');
  const next = await post('/v1/responses', {
    previous_response_id: completed.id,
    input: [{ type: 'custom_tool_call_output', call_id: 'call_1', output: 'applied' }],
    store: false
  });
  assert.equal(next.status, 200);
  assert.equal((await next.json()).output[0].content[0].text, 'finished');
  assert.equal(seen[1].messages.at(-2).toolCalls[0].id, 'call_1');
  assert.deepEqual(seen[1].messages.at(-1), {
    role: 'tool', toolCallId: 'call_1', content: 'applied', isError: false
  });
});
test('Responses rejects ambiguous aliases and mismatched forced tools before dispatch', async function run(t) {
  let dispatched = 0;
  const post = await gateway(t, async function* infer() {
    dispatched += 1;
    yield { type: 'text', text: 'unexpected' };
  });
  const group = { type: 'namespace', name: 'editor', tools: [{ type: 'function', name: 'copy' }] };
  for (const body of [
    { tools: [group, group] },
    { tools: [{ type: 'custom', name: 'copy' }], tool_choice: { type: 'function', name: 'copy' } },
    { tools: [{ type: 'function', name: 'copy' }], tool_choice: { type: 'custom', name: 'copy' } }
  ]) {
    const response = await post('/v1/responses', { input: 'copy', ...body });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.type, 'invalid_request_error');
  }
  assert.equal(dispatched, 0);
});

test('Responses never exposes an unfinished thinking tag in text or stream', async function run(t) {
  const post = await gateway(t, async function* infer() {
    yield { type: 'text', text: 'Visible <thi' };
    yield { type: 'text', text: 'nk>private' };
    yield { type: 'done', finish_reason: 'stop' };
  });
  for (const stream of [false, true]) {
    const response = await post('/v1/responses', { input: 'hello', stream });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.doesNotMatch(body, /private|<think>/);
    if (stream) {
      const completed = frames(body).at(-1).response;
      assert.equal(completed.output[0].content[0].text, 'Visible ');
    } else {
      assert.equal(JSON.parse(body).output[0].content[0].text, 'Visible ');
    }
  }
});

test('OpenAI clients preserve mixed output and validate both Chat token overrides', async function run(t) {
  const requests = [];
  const provider = {
    name: 'local',
    billing: 'subscription',
    async configured() { return true; },
    async list() { return [{ id: 'local/text' }]; },
    async *infer(request) {
      requests.push(request);
      yield { type: 'text', text: 'Ready' };
      if (request.messages.at(-1).content === 'Fail') throw new Error('private diagnostic');
      yield { type: 'tool_call', id: 'call_1', name: 'copy', arguments: { value: 'A' } };
      yield { type: 'done', finish_reason: 'tool_calls' };
    }
  };
  const app = createServer({ providers: [provider], env: {}, allowLoopbackAddress: true });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  const client = new OpenAI({ baseURL: url + '/v1', apiKey: 'local-test', maxRetries: 0 });
  const request = {
    model: 'local/text',
    messages: [{ role: 'user', content: 'Copy' }],
    tools: [{ type: 'function', function: { name: 'copy', parameters: { type: 'object' } } }]
  };

  const reply = await client.chat.completions.create({ ...request, max_tokens: 16, max_completion_tokens: 8 });
  assert.equal(reply.choices[0].message.content, 'Ready');
  assert.equal(reply.choices[0].message.tool_calls[0].function.arguments, '{"value":"A"}');
  assert.equal(reply.choices[0].finish_reason, 'tool_calls');
  assert.equal(requests[0].maxOutputTokens, 8);

  const stream = await client.chat.completions.create({ ...request, stream: true });
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.equal(chunks.flatMap(chunk => chunk.choices).find(choice => choice.delta.content)?.delta.content, 'Ready');
  assert.equal(chunks.flatMap(chunk => chunk.choices).find(choice => choice.delta.tool_calls)?.delta.tool_calls[0].function.arguments, '{"value":"A"}');
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls');
  assert.equal(requests[1].maxOutputTokens, undefined);

  for (const [controls, invalid] of [
    [{ max_tokens: 0, max_completion_tokens: 8 }, 'max_tokens'],
    [{ max_tokens: 8, max_completion_tokens: 0 }, 'max_completion_tokens']
  ]) {
    await assert.rejects(client.chat.completions.create({ ...request, ...controls }), function invalidControl(error) {
      assert.equal(error.status, 400);
      assert.equal(error.error.type, 'invalid_request_error');
      assert.equal(error.error.message, invalid + ' is invalid.');

      return true;
    });
  }
  assert.equal(requests.length, 2);

  const failed = await client.chat.completions.create({
    ...request, stream: true, messages: [{ role: 'user', content: 'Fail' }]
  });
  await assert.rejects(async function consumeFailedStream() {
    for await (const chunk of failed) assert.ok(chunk.id);
  }, function streamFailure(error) {
    assert.match(error.message, /Provider stream failed/);
    assert.doesNotMatch(error.message, /private diagnostic/);

    return true;
  });
});
