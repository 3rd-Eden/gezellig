import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { createCursor } from '../src/providers/cursor.js';
import { fakeSdk, memoryStore, textSend } from './fake-sdk.js';

const echoTool = {
  name: 'echo',
  description: 'Echo a value',
  parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] }
};

async function collect(iterable) {
  const events = [];
  for await (const event of iterable) events.push(event);
  return events;
}

test('configured is false without a key or sdk and does not call the sdk', async () => {
  const sdk = fakeSdk();
  const missing = createCursor({ sdk, store: memoryStore(), env: {} });
  assert.equal(await missing.configured(), false);

  const ready = createCursor({
    sdk,
    store: memoryStore({ apiKey: ' stored-key ' }),
    env: {}
  });
  assert.equal(await ready.configured(), true);
  assert.equal(sdk.listed.length, 0);
  assert.equal(sdk.created.length, 0);

  const withoutSdk = createCursor({
    store: memoryStore({ apiKey: 'stored-key' }),
    env: {}
  });
  assert.equal(await withoutSdk.configured(), false);
});

test('lists cursor/<model-id> with the resolved key', async () => {
  const sdk = fakeSdk();
  let reads = 0;
  const store = memoryStore({ apiKey: 'stored-key' });
  const original = store.get;
  store.get = async key => {
    reads += 1;
    return original(key);
  };
  const cursor = createCursor({ sdk, store, env: { CURSOR_API_KEY: 'env-key' } });
  const catalog = await cursor.list([]);
  assert.equal(catalog[0].id, 'cursor/composer-2.5');
  assert.equal(catalog[0].owned_by, 'cursor');
  assert.equal(sdk.listed[0].apiKey, 'env-key');
  assert.equal(reads, 0);

  const stored = createCursor({
    sdk: fakeSdk(),
    store: memoryStore({ apiKey: ' stored-key ' }),
    env: {}
  });
  await stored.list([]);
  assert.equal(stored === cursor, false);
  const listed = fakeSdk();
  const fromStore = createCursor({ sdk: listed, store: memoryStore({ apiKey: ' stored-key ' }), env: {} });
  await fromStore.list([]);
  assert.equal(listed.listed[0].apiKey, 'stored-key');

  await assert.rejects(
    () => createCursor({ sdk: fakeSdk(), store: memoryStore(), env: {} }).list([]),
    /Cursor API key is not configured/
  );
});

test('streams text from onDelta, then waits and disposes', async () => {
  const sdk = fakeSdk({
    onSend: async ({ sendOptions }) => {
      await sendOptions.onDelta({ update: { type: 'thinking-delta', text: 'hmm' } });
      await sendOptions.onDelta({ update: { type: 'text-delta', text: 'Hello' } });
      await sendOptions.onDelta({
        update: { type: 'turn-ended', usage: { inputTokens: 2, outputTokens: 3 } }
      });
    }
  });
  const cursor = createCursor({ sdk, store: memoryStore(), env: { CURSOR_API_KEY: 'k' } });
  const events = await collect(await cursor.infer({
    model: 'composer-2.5',
    messages: [
      { role: 'system', content: 'Be brief' },
      { role: 'user', content: 'Hello there' }
    ],
    tools: []
  }, {}));
  assert.deepEqual(events.map(event => event.type), ['reasoning', 'text', 'usage', 'done']);
  assert.equal(events[1].text, 'Hello');
  assert.equal(events.at(-1).finish_reason, 'stop');
  assert.equal(sdk.created[0].tools.length, 0);
  assert.deepEqual(sdk.created[0].local.settingSources, []);
  assert.equal(sdk.created[0].local.cwd.startsWith(tmpdir()), true);
  assert.equal(sdk.created[0].systemPrompt, 'Be brief');
  assert.equal(sdk.agents[0].disposed, true);
  assert.equal(sdk.created[0].local.customTools, undefined);
});

test('parks harness tools and resumes the same run with their results', async () => {
  const sdk = fakeSdk({
    hold: true,
    onSend: async ({ prompt, options, sendOptions, resolveWait }) => {
      assert.equal(prompt, 'go');
      await sendOptions.onDelta({ update: { type: 'text-delta', text: 'Call' } });
      const pending = options.local.customTools.echo.execute({ value: 'x' }, { toolCallId: 'call_1' });
      pending.then(async output => {
        await sendOptions.onDelta({ update: { type: 'text-delta', text: `:${output}` } });
        resolveWait({ status: 'finished', usage: { inputTokens: 3, outputTokens: 4 } });
      }).catch(() => {});
    }
  });
  const cursor = createCursor({
    sdk,
    store: memoryStore(),
    env: { CURSOR_API_KEY: 'k' },
    parkTimeoutMs: 5000
  });
  const first = await collect(await cursor.infer({
    model: 'composer-2.5',
    messages: [{ role: 'user', content: 'go' }],
    tools: [echoTool]
  }, {}));
  assert.equal(first[0].text, 'Call');
  assert.equal(first.find(event => event.type === 'tool_call').id, 'call_1');
  assert.equal(first.find(event => event.type === 'tool_call').name, 'echo');
  assert.deepEqual(first.find(event => event.type === 'tool_call').arguments, { value: 'x' });
  assert.equal(first.at(-1).finish_reason, 'tool_calls');
  assert.equal(sdk.agents[0].disposed, false);
  assert.deepEqual(sdk.created[0].tools, ['mcp']);
  assert.deepEqual(sdk.created[0].local.customTools.echo.inputSchema, echoTool.parameters);
  assert.equal(sdk.created.length, 1);

  const second = await collect(await cursor.infer({
    model: 'composer-2.5',
    messages: [{ role: 'tool', toolCallId: 'call_1', content: 'done' }],
    tools: [echoTool]
  }, {}));
  assert.equal(second.find(event => event.type === 'text').text, ':done');
  assert.equal(second.at(-1).type, 'done');
  assert.equal(second.at(-1).finish_reason, 'stop');
  assert.equal(sdk.created.length, 1);
  assert.equal(sdk.agents[0].disposed, true);
  await cursor.dispose();
});

test('disposes a parked run that never receives tool results', async () => {
  const sdk = fakeSdk({
    hold: true,
    onSend: async ({ options }) => {
      options.local.customTools.echo.execute({ value: 'x' }, { toolCallId: 'call_timeout' }).catch(() => {});
    }
  });
  const cursor = createCursor({
    sdk,
    store: memoryStore(),
    env: { CURSOR_API_KEY: 'k' },
    parkTimeoutMs: 30
  });
  const events = await collect(await cursor.infer({
    model: 'composer-2.5',
    messages: [{ role: 'user', content: 'go' }],
    tools: [echoTool]
  }, {}));
  assert.equal(events.at(-1).finish_reason, 'tool_calls');
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(sdk.agents[0].disposed, true);
  await cursor.dispose();
});

test('tool_choice none sends no custom tools and a name keeps one', async () => {
  const ping = {
    name: 'ping',
    description: 'Ping',
    parameters: { type: 'object', properties: {} }
  };
  const sdk = fakeSdk({ onSend: textSend('Hello') });
  const cursor = createCursor({ sdk, store: memoryStore(), env: { CURSOR_API_KEY: 'k' } });
  await collect(await cursor.infer({
    model: 'composer-2.5',
    messages: [{ role: 'user', content: 'Hello there' }],
    tools: [echoTool, ping],
    toolChoice: { mode: 'none' }
  }, {}));
  assert.equal(sdk.created[0].local.customTools, undefined);
  assert.deepEqual(sdk.created[0].tools, []);

  await collect(await cursor.infer({
    model: 'composer-2.5',
    messages: [{ role: 'user', content: 'Hello there' }],
    tools: [echoTool, ping],
    toolChoice: { mode: 'function', name: 'echo' }
  }, {}));
  assert.deepEqual(Object.keys(sdk.created[1].local.customTools), ['echo']);

  let sent;
  const requiredSdk = fakeSdk({
    onSend: async (context) => {
      sent = context.sendOptions;
      await textSend('Hello')(context);
    }
  });
  const required = createCursor({
    sdk: requiredSdk,
    store: memoryStore(),
    env: { CURSOR_API_KEY: 'k' }
  });
  await collect(await required.infer({
    model: 'composer-2.5',
    messages: [{ role: 'user', content: 'Hello there' }],
    tools: [echoTool, ping],
    toolChoice: { mode: 'required' }
  }, {}));
  assert.deepEqual(Object.keys(requiredSdk.created[0].local.customTools).sort(), ['echo', 'ping']);
  assert.equal(requiredSdk.created[0].toolChoice, undefined);
  assert.equal(requiredSdk.created[0].maxOutputTokens, undefined);
  assert.equal(requiredSdk.created[0].maxTokens, undefined);
  assert.equal(sent.toolChoice, undefined);
  assert.equal(sent.maxOutputTokens, undefined);
  assert.equal(sent.maxTokens, undefined);

  await assert.rejects(
    async () => collect(await cursor.infer({
      model: 'composer-2.5',
      messages: [{ role: 'user', content: 'Hello there' }],
      tools: [echoTool],
      toolChoice: { mode: 'function', name: 'missing' }
    }, {})),
    (error) => {
      assert.equal(error.statusCode, 400);
      assert.equal(error.type, 'invalid_request_error');
      return true;
    }
  );
  await cursor.dispose();
  await required.dispose();
});

test('max_output_tokens truncates text and stops once the cap is spent', async () => {
  const sdk = fakeSdk({
    onSend: async ({ sendOptions }) => {
      await sendOptions.onDelta({ update: { type: 'text-delta', text: 'Hello' } });
      await sendOptions.onDelta({ update: { type: 'text-delta', text: ' world' } });
    }
  });
  const cursor = createCursor({ sdk, store: memoryStore(), env: { CURSOR_API_KEY: 'k' } });
  const events = await collect(await cursor.infer({
    model: 'composer-2.5',
    messages: [{ role: 'user', content: 'Hello there' }],
    tools: [],
    maxOutputTokens: 1
  }, {}));
  assert.deepEqual(events.filter(event => event.type === 'text').map(event => event.text), ['Hell']);
  assert.equal(events.at(-1).finish_reason, 'length');

  const counted = fakeSdk({
    onSend: async ({ sendOptions }) => {
      await sendOptions.onDelta({ update: { type: 'text-delta', text: 'Hi' } });
      await sendOptions.onDelta({
        update: {
          type: 'model-call-completed',
          modelCallId: 'm1',
          usage: {
            inputTokens: 3,
            outputTokens: 2,
            cacheReadTokens: 0,
            cacheWriteTokens: 0
          }
        }
      });
      await sendOptions.onDelta({ update: { type: 'text-delta', text: 'UNUSED-TEXT' } });
    }
  });
  const countedCursor = createCursor({
    sdk: counted,
    store: memoryStore(),
    env: { CURSOR_API_KEY: 'k' }
  });
  const countedEvents = await collect(await countedCursor.infer({
    model: 'composer-2.5',
    messages: [{ role: 'user', content: 'Hello there' }],
    tools: [],
    maxOutputTokens: 2
  }, {}));
  assert.deepEqual(countedEvents.filter(event => event.type === 'text').map(event => event.text), ['Hi']);

  const deltas = fakeSdk({
    onSend: async ({ sendOptions }) => {
      await sendOptions.onDelta({ update: { type: 'text-delta', text: 'Hi' } });
      await sendOptions.onDelta({ update: { type: 'token-delta', tokens: 2 } });
      await sendOptions.onDelta({ update: { type: 'text-delta', text: 'UNUSED-TEXT' } });
    }
  });
  const deltaCursor = createCursor({
    sdk: deltas,
    store: memoryStore(),
    env: { CURSOR_API_KEY: 'k' }
  });
  const deltaEvents = await collect(await deltaCursor.infer({
    model: 'composer-2.5',
    messages: [{ role: 'user', content: 'Hello there' }],
    tools: [],
    maxOutputTokens: 2
  }, {}));
  assert.deepEqual(deltaEvents.filter(event => event.type === 'text').map(event => event.text), ['Hi']);
  await cursor.dispose();
  await countedCursor.dispose();
  await deltaCursor.dispose();
});

test('max_output_tokens does not cut tool arguments', async () => {
  const sdk = fakeSdk({
    hold: true,
    onSend: async ({ options, sendOptions }) => {
      await sendOptions.onDelta({ update: { type: 'text-delta', text: 'Hello world' } });
      options.local.customTools.echo.execute(
        { value: 'long-argument-value' },
        { toolCallId: 'call_cap' }
      ).catch(() => {});
    }
  });
  const cursor = createCursor({
    sdk,
    store: memoryStore(),
    env: { CURSOR_API_KEY: 'k' },
    parkTimeoutMs: 5000
  });
  const events = await collect(await cursor.infer({
    model: 'composer-2.5',
    messages: [{ role: 'user', content: 'go' }],
    tools: [echoTool],
    toolChoice: { mode: 'auto' },
    maxOutputTokens: 1
  }, {}));
  assert.equal(events.filter(event => event.type === 'text').map(event => event.text).join(''), 'Hell');
  assert.deepEqual(events.find(event => event.type === 'tool_call').arguments, { value: 'long-argument-value' });
  assert.equal(events.at(-1).finish_reason, 'tool_calls');
  await cursor.dispose();
});

test('production wiring is the only import of the Cursor SDK', async () => {
  const provider = await readFile(new URL('../src/providers/cursor.js', import.meta.url), 'utf8');
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const registry = await readFile(new URL('../src/providers/registry.js', import.meta.url), 'utf8');
  assert.equal(provider.includes('@cursor/sdk'), false);
  assert.equal(server.includes('@cursor/sdk'), false);
  assert.equal(registry.includes('@cursor/sdk'), true);
});
