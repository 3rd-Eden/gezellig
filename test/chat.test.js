import assert from 'node:assert/strict';
import test from 'node:test';
import { GatewayError } from '../src/errors.js';
import { createServer } from '../src/server.js';
import { parseChat } from '../src/wire/chat.js';
import { fakeSdk, memoryStore, textSend } from './fake-sdk.js';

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
    parkTimeoutMs: options.parkTimeoutMs
  });
  return { app, sdk, prompts };
}

function tool(name) {
  return {
    type: 'function',
    function: {
      name,
      description: name,
      parameters: { type: 'object', properties: {} }
    }
  };
}

function chatStream(body) {
  let text = '';
  let finish = null;
  for (const block of body.split('\n\n')) {
    const start = block.indexOf('data: ');
    if (start < 0) continue;
    const data = block.slice(start + 6).trim();
    if (!data || data === '[DONE]') continue;
    const choice = JSON.parse(data).choices?.[0];
    if (typeof choice?.delta?.content === 'string') text += choice.delta.content;
    if (choice?.finish_reason) finish = choice.finish_reason;
  }
  return { text, finish };
}

test('parseChat retains sampling fields and filters tool_choice', () => {
  const parsed = parseChat({
    model: 'cursor/composer-2.5',
    messages: [{ role: 'user', content: 'Hi' }],
    temperature: 0,
    top_p: 0.9,
    n: 2,
    stop: ['END', 'STOP'],
    seed: 0,
    user: 'user_1',
    max_tokens: 8,
    max_completion_tokens: 4,
    presence_penalty: 0,
    frequency_penalty: -0.5,
    response_format: { type: 'json_object' },
    stream_options: { include_usage: true },
    tools: [tool('ping'), tool('pong')],
    tool_choice: { type: 'function', function: { name: 'pong' } }
  });
  assert.equal(parsed.temperature, 0);
  assert.equal(parsed.top_p, 0.9);
  assert.equal(parsed.n, 2);
  assert.deepEqual(parsed.stop, ['END', 'STOP']);
  assert.equal(parsed.seed, 0);
  assert.equal(parsed.user, 'user_1');
  assert.equal(parsed.max_tokens, 8);
  assert.equal(parsed.max_completion_tokens, 4);
  assert.equal(parsed.presence_penalty, 0);
  assert.equal(parsed.frequency_penalty, -0.5);
  assert.deepEqual(parsed.response_format, { type: 'json_object' });
  assert.deepEqual(parsed.stream_options, { include_usage: true });
  assert.deepEqual(parsed.tool_choice, { type: 'function', function: { name: 'pong' } });
  assert.deepEqual(parsed.tools.map(item => item.name), ['pong']);

  const none = parseChat({
    model: 'm',
    messages: [{ role: 'user', content: 'Hi' }],
    tools: [tool('ping')],
    tool_choice: 'none',
    stop: 'END'
  });
  assert.equal(none.tool_choice, 'none');
  assert.equal(none.stop, 'END');
  assert.deepEqual(none.tools, []);

  const auto = parseChat({
    model: 'm',
    messages: [{ role: 'user', content: 'Hi' }],
    tools: [tool('ping'), tool('pong')],
    tool_choice: 'auto'
  });
  assert.deepEqual(auto.tools.map(item => item.name), ['ping', 'pong']);

  const required = parseChat({
    model: 'm',
    messages: [{ role: 'user', content: 'Hi' }],
    tools: [tool('ping')],
    tool_choice: 'required'
  });
  assert.equal(required.tool_choice, 'required');
  assert.deepEqual(required.tools.map(item => item.name), ['ping']);

  const omitted = parseChat({
    model: 'm',
    messages: [{ role: 'user', content: 'Hi' }],
    temperature: null,
    max_tokens: null,
    max_completion_tokens: null,
    tool_choice: null,
    stop: null,
    user: null
  });
  assert.deepEqual(Object.keys(omitted), ['model', 'messages', 'tools', 'stream']);

  assert.throws(
    () => parseChat({
      model: 'm',
      messages: [{ role: 'user', content: 'Hi' }],
      tools: [tool('ping')],
      tool_choice: { type: 'function', function: { name: 'missing' } }
    }),
    (error) => {
      assert.equal(error instanceof GatewayError, true);
      assert.equal(error.statusCode, 400);
      assert.equal(error.type, 'invalid_request_error');
      assert.match(error.message, /missing/);
      return true;
    }
  );

  for (const field of [
    ['temperature', 'hot'],
    ['top_p', false],
    ['n', '1'],
    ['seed', { value: 1 }],
    ['max_tokens', 0],
    ['max_tokens', 1.5],
    ['max_completion_tokens', -3],
    ['presence_penalty', 'high'],
    ['frequency_penalty', []]
  ]) {
    assert.throws(
      () => parseChat({
        model: 'm',
        messages: [{ role: 'user', content: 'Hi' }],
        [field[0]]: field[1]
      }),
      (error) => {
        assert.equal(error instanceof GatewayError, true, field[0]);
        assert.equal(error.statusCode, 400, field[0]);
        assert.equal(error.type, 'invalid_request_error', field[0]);
        return true;
      }
    );
  }
});

test('accepts temperature and still returns Hello', async () => {
  let sent;
  const { app, sdk, prompts } = gateway({
    onSend: async (context) => {
      sent = context;
      await textSend('Hello')(context);
    }
  });
  try {
    const chat = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        temperature: 0.2,
        top_p: 0.9,
        n: 1,
        stop: ['END'],
        seed: 7,
        user: 'user_1',
        max_tokens: 16,
        presence_penalty: 0,
        frequency_penalty: 0.5,
        response_format: { type: 'text' },
        stream_options: { include_usage: true },
        messages: [
          { role: 'system', content: 'Be brief' },
          { role: 'user', content: 'Hello there' }
        ]
      }
    });
    assert.equal(chat.statusCode, 200);
    assert.equal(chat.json().choices[0].message.content, 'Hello');
    assert.equal(chat.json().choices[0].finish_reason, 'stop');
    assert.equal(chat.json().error, undefined);
    assert.equal(prompts[0], 'Hello there');
    assert.equal(sdk.created[0].systemPrompt, 'Be brief');
    assert.deepEqual(sdk.created[0].model, { id: 'composer-2.5', params: [{ id: 'fast', value: 'false' }] });
    assert.equal(Object.hasOwn(sdk.created[0], 'temperature'), false);
    assert.equal(Object.hasOwn(sent.sendOptions, 'temperature'), false);
    assert.equal(Object.hasOwn(sent.options, 'max_tokens'), false);
  } finally {
    await app.close();
  }
});

test('tool_choice none passes no custom tools', async () => {
  const { app, sdk } = gateway();
  try {
    const chat = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        messages: [{ role: 'user', content: 'Hello there' }],
        tools: [tool('ping'), tool('pong')],
        tool_choice: 'none'
      }
    });
    assert.equal(chat.statusCode, 200);
    assert.equal(chat.json().choices[0].message.content, 'Hello');
    assert.deepEqual(sdk.created[0].tools, []);
    assert.equal(sdk.created[0].local.customTools, undefined);
  } finally {
    await app.close();
  }
});

test('tool_choice keeps only the named function', async () => {
  const { app, sdk } = gateway();
  try {
    const chat = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        messages: [{ role: 'user', content: 'ping' }],
        tools: [tool('ping'), tool('pong')],
        tool_choice: { type: 'function', function: { name: 'pong' } }
      }
    });
    assert.equal(chat.statusCode, 200);
    assert.deepEqual(Object.keys(sdk.created[0].local.customTools), ['pong']);
  } finally {
    await app.close();
  }
});

test('unknown tool_choice name returns 400', async () => {
  const { app, sdk } = gateway();
  try {
    const named = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [tool('ping')],
        tool_choice: { type: 'function', function: { name: 'missing' } }
      }
    });
    assert.equal(named.statusCode, 400);
    assert.equal(named.json().error.type, 'invalid_request_error');
    assert.match(named.json().error.message, /missing/);

    const word = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [tool('ping')],
        tool_choice: 'missing'
      }
    });
    assert.equal(word.statusCode, 400);
    assert.equal(word.json().error.type, 'invalid_request_error');

    const hot = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        messages: [{ role: 'user', content: 'Hi' }],
        temperature: 'hot',
        max_tokens: 0
      }
    });
    assert.equal(hot.statusCode, 400);
    assert.equal(hot.json().error.type, 'invalid_request_error');
    assert.equal(sdk.created.length, 0);
  } finally {
    await app.close();
  }
});

test('max_tokens 1 truncates visible assistant text in the body and stream', async () => {
  const { app } = gateway({
    onSend: async ({ sendOptions }) => {
      await sendOptions.onDelta({ update: { type: 'text-delta', text: 'Hello' } });
      await sendOptions.onDelta({ update: { type: 'text-delta', text: ' world' } });
    }
  });
  try {
    const chat = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'Hello there' }]
      }
    });
    assert.equal(chat.statusCode, 200);
    assert.equal(chat.json().choices[0].message.content, 'Hell');
    assert.equal(chat.json().choices[0].finish_reason, 'length');

    const smaller = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        max_tokens: 20,
        max_completion_tokens: 1,
        messages: [{ role: 'user', content: 'Hello there' }]
      }
    });
    assert.equal(smaller.json().choices[0].message.content, 'Hell');
    assert.equal(smaller.json().choices[0].finish_reason, 'length');

    const stream = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        max_tokens: 1,
        stream: true,
        messages: [{ role: 'user', content: 'Hello there' }]
      }
    });
    assert.equal(stream.statusCode, 200);
    const streamed = chatStream(stream.body);
    assert.equal(streamed.text, 'Hell');
    assert.equal(streamed.finish, 'length');
    assert.equal(stream.body.includes(' world'), false);
    assert.match(stream.body, /data: \[DONE\]/);
  } finally {
    await app.close();
  }
});

test('max_tokens does not truncate tool call arguments', async () => {
  const note = 'this argument stays whole';
  const { app } = gateway({
    hold: true,
    onSend: async ({ options, sendOptions }) => {
      await sendOptions.onDelta({ update: { type: 'text-delta', text: 'Using the tool' } });
      options.local.customTools.ping.execute({ note }, { toolCallId: 'call_ping' }).catch(() => {});
    }
  }, { parkTimeoutMs: 5000 });
  try {
    const chat = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: host,
      payload: {
        model: 'cursor/composer-2.5',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
        tools: [tool('ping')]
      }
    });
    assert.equal(chat.statusCode, 200);
    assert.equal(chat.json().choices[0].message.content, 'Usin');
    assert.equal(chat.json().choices[0].finish_reason, 'tool_calls');
    assert.equal(chat.json().choices[0].message.tool_calls[0].function.arguments, JSON.stringify({ note }));
  } finally {
    await app.close();
  }
});
