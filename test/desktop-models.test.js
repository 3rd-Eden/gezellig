import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import test from 'node:test';
import { workspace } from '../checks/workspace.mjs';
import { createServer } from 'gezellig';

test('the Codex picker shows benchmark scores only for the tested model version', async function benchmarks(t) {
  const { run, env } = await workspace(t);
  await mkdir(env.CODEX_HOME);
  await run(['enable', 'codex', 'copilot']);
  const ids = ['codex/gpt-6.3-astra', 'copilot/grok-4.7', 'copilot/grok-4.5', 'codex/gpt-6.3-astra-preview'];
  const [astra, grok, older, preview] = await Promise.all(ids.map(async function inspect(id) {
    const result = await run(['run', 'codex', id, '--', 'debug', 'models'], {
      env: { PATH: dirname(process.execPath) }
    });
    const [model] = result.json().models;
    assert.equal(model.slug, id);

    return model.description;
  }));
  assert.match(astra, /Terminal-Bench 4\.1 [\d.]+% \(Codex, max effort\)/);
  assert.match(grok, /Terminal-Bench 4\.1 [\d.]+% \(Grok Build, xhigh effort\)/);
  assert.match(older, /Terminal-Bench 4\.1 [\d.]+% \(Grok Build, high effort\)/);
  assert.doesNotMatch(preview, /Terminal-Bench/);
});

test('a saved result can describe a new Codex model offline and invalid data is ignored', async function updatedModel(t) {
  const { run, store, env } = await workspace(t);
  await mkdir(env.CODEX_HOME);
  await run(['enable', 'codex']);
  const key = 'terminal-bench-4.1';
  const model = 'gpt-test-release';
  const settings = { env: { PATH: dirname(process.execPath), GEZELLIG_BENCHMARKS: 'offline' } };
  const args = ['run', 'codex', 'codex/' + model, '--', 'debug', 'models'];
  const saved = {
    checked: '2099-01-01',
    refreshAfter: 0,
    models: { [model]: { agent: 'Codex', effort: 'high', accuracy: 47.5 } }
  };
  await store.set(key, saved);
  const [fresh] = (await run(args, settings)).json().models;
  assert.match(fresh.description, /Terminal-Bench 4\.1 47\.5% \(Codex, high effort\)/);
  assert.deepEqual(await store.get(key), saved);

  saved.models[model].accuracy = 110;
  await store.set(key, saved);
  const [invalid] = (await run(args, settings)).json().models;
  assert.doesNotMatch(invalid.description, /Terminal-Bench/);
});

test('Claude Desktop discovers its saved choices and checks each provider again on use', async function desktopRoutes(t) {
  const { store, run } = await workspace(t);
  const profile = randomUUID();
  // The app can reopen a saved catalog after the user disables a provider.
  const choices = [
    { id: 'claude-desktop/Z2V6ZWxsaWcvYXV0bw', display_name: 'gezellig/auto', description: 'Saved route' },
    { id: 'claude-desktop/Y29kZXgvZ3B0LTYuMy1hc3RyYQ', display_name: 'codex/gpt-6.3-astra', description: 'Astra' }
  ];
  await Promise.all([store.set('enabled', []), store.set('claude-desktop:' + profile, choices)]);
  const { stdout } = await run(['serve', '--background']);
  try {
    const { token } = await store.get('background');
    const url = stdout.trim();
    const headers = { 'x-api-key': token, 'x-gezellig-profile': profile };
    const [desktop, ordinary, missing] = await Promise.all([
      fetch(url + '/models', { headers }),
      fetch(url + '/models', { headers: { 'x-api-key': token } }),
      fetch(url + '/models/', { headers: { ...headers, 'x-gezellig-profile': randomUUID() } })
    ]);
    const { data } = await desktop.json();
    assert.deepEqual(data, choices);
    assert.deepEqual((await ordinary.json()).data, []);
    assert.equal(missing.status, 404);

    const [{ id: auto }, { id: codex, display_name: name }] = data;
    const requests = [[name], [codex], [auto], [codex + '!'], [codex, 'responses']];
    const [direct, selected, automatic, malformed, responses] = await Promise.all(
      requests.map(async function send([model, endpoint = 'messages']) {
        const response = await fetch(url + '/' + endpoint, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hello' }], max_tokens: 8 })
        });

        return (await response.json()).error.message;
      })
    );
    assert.match(direct, /Provider codex is disabled/);
    assert.equal(selected, direct);
    assert.match(automatic, /No automatic route/);
    assert.match(malformed, /Unknown model/);
    assert.match(responses, /Unknown model/);
  } finally {
    await run(['stop']);
  }
});

test('model descriptions survive discovery through a proxy and keep the full routing ID', async function descriptions(t) {
  const { run } = await workspace(t);
  const gateway = createServer({
    defaults: ['retail'],
    env: {},
    allowLoopbackAddress: true,
    token: 'catalog-test'
  });
  t.after(() => gateway.close());
  const url = await gateway.listen({ host: '127.0.0.1', port: 0 });
  const headers = { authorization: 'Bearer catalog-test' };
  const catalog = await (await fetch(url + '/v1/models', { headers })).json();
  const [model] = catalog.data;
  assert.equal(model.id, 'retail/pepper-1');
  assert.match(model.description, /text chat.*No tool calls/);
  assert.equal(model.benchmarks, undefined);

  await run(['enable', 'litellm']);
  const env = { LITELLM_BASE_URL: url, LITELLM_API_KEY: 'catalog-test' };
  const [json, text] = await Promise.all([run(['models', '--json'], { env }), run(['models'], { env })]);
  const [listed] = json.json().models;
  assert.equal(listed.id, 'litellm/retail/pepper-1');
  assert.equal(listed.description, model.description);
  assert.equal(listed.benchmarks, undefined);
  assert.equal(text.stdout, listed.id + '\n  ' + model.description + '\n');
});
