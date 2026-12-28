import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { GatewayError } from '../src/errors.js';
import { createRetail, retailStatus } from '../src/providers/retail.js';
import { DEFAULT_PEPPER_BASE_URL } from '../src/providers/retail/bots.js';

async function collect(iterable) {
  const events = [];
  for await (const event of iterable) events.push(event);
  return events;
}

test('relays text blocks over HTTP with only the configured key', async function relayTextBlocks() {
  let received;
  const server = createServer(async function receiveRelay(request, response) {
    let body = '';
    for await (const chunk of request) body += chunk;
    received = { path: request.url, authorization: request.headers.authorization, body: JSON.parse(body) };
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content: 'hello' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const retail = createRetail({ env: {
      CHIPOTLE_PEPPER_BASE_URL: '',
      HOME_DEPOT_MAGIC_APRON_BASE_URL: `http://127.0.0.1:${server.address().port}/v1/`,
      HOME_DEPOT_MAGIC_APRON_API_KEY: 'relay-key'
    } });
    const stream = await retail.infer({ model: 'magic-apron-1', messages: [
      { role: 'user', content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] }
    ] });
    assert.deepEqual(await collect(stream), [
      { type: 'text', text: 'hello' }, { type: 'done', finish_reason: 'stop' }
    ]);
    assert.equal(received.path, '/v1/chat/completions');
    assert.equal(received.authorization, 'Bearer relay-key');
    assert.deepEqual(received.body.messages, [{ role: 'user', content: 'one\ntwo' }]);
    assert.equal(received.body.model, 'magic-apron-1');
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('retailStatus counts pepper by default and relays from env', () => {
  const status = retailStatus({});
  assert.equal(status.total, 7);
  assert.ok(status.configuredCount >= 1);
  const pepper = status.bots.find(bot => bot.model === 'pepper-1');
  assert.equal(pepper?.baseUrl, DEFAULT_PEPPER_BASE_URL);

  const withDepot = retailStatus({ HOME_DEPOT_MAGIC_APRON_BASE_URL: 'http://depot.test/v1' });
  assert.equal(withDepot.configuredCount, 2);
});

test('configured is false when pepper base url is cleared', async () => {
  const retail = createRetail({ env: { CHIPOTLE_PEPPER_BASE_URL: '' } });
  assert.equal(await retail.configured(), false);
});

test('list exposes only configured retail relays', async () => {
  const retail = createRetail({ env: {} });
  const catalog = await retail.list([]);
  assert.equal(catalog.length, 1);
  assert.ok(catalog.some(entry => entry.id === 'retail/pepper-1'));
  assert.equal(catalog.some(entry => entry.id === 'retail/magic-apron-1'), false);
});

test('infer relays to OpenAI-compatible chat completions', async () => {
  let seen;
  const fetch = async (url, init) => {
    seen = { url, init };
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          choices: [{ message: { role: 'assistant', content: 'Hello from depot' } }]
        };
      }
    };
  };
  const retail = createRetail({
    env: {
      CHIPOTLE_PEPPER_BASE_URL: '',
      HOME_DEPOT_MAGIC_APRON_BASE_URL: 'http://depot.test/v1'
    },
    fetch
  });
  const stream = await retail.infer({
    model: 'magic-apron-1',
    messages: [
      { role: 'system', content: 'Be brief' },
      { role: 'user', content: 'Hi' }
    ]
  });
  const events = await collect(stream);
  assert.equal(events.at(-1).finish_reason, 'stop');
  assert.equal(events.find(event => event.type === 'text')?.text, 'Hello from depot');
  assert.equal(seen.url, 'http://depot.test/v1/chat/completions');
  const body = JSON.parse(seen.init.body);
  assert.equal(body.model, 'magic-apron-1');
  assert.equal(body.stream, false);
});

test('infer fails when relay env is missing', async () => {
  const retail = createRetail({
    env: { CHIPOTLE_PEPPER_BASE_URL: '' },
    fetch: async () => { throw new Error('unexpected'); }
  });
  await assert.rejects(
    () => retail.infer({
      model: 'magic-apron-1',
      messages: [{ role: 'user', content: 'Hi' }]
    }),
    error => {
      assert.ok(error instanceof GatewayError);
      assert.match(error.message, /HOME_DEPOT_MAGIC_APRON_BASE_URL/);
      return true;
    }
  );
});
