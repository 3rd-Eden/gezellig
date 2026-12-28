import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createServer, HOSTNAME } from 'gezellig';
import { workspace } from '../checks/workspace.mjs';

async function platformWorkspace(t) {
  const workspaceProfile = await workspace(t);
  const { home, directory, env } = workspaceProfile;
  env.XDG_CONFIG_HOME = join(home, 'config');
  await Promise.all([directory, env.CODEX_HOME, env.XDG_CONFIG_HOME].map(path => mkdir(path, { mode: 0o700 })));

  return workspaceProfile;
}

test('Platform requires a dedicated key and explicit future budget', async t => {
  const { store, run } = await platformWorkspace(t);
  await run(['enable', 'openai']);
  assert.equal(await store.get('openai'), undefined);
  for (const action of ['budget', 'after-codex']) {
    const result = await run(['openai', action], { code: 1 });
    assert.match(result.stderr, /Use gezellig openai budget/);
    assert.equal(await store.get('openai'), undefined);
  }

  const key = 'local-test-key';
  const saved = await run(['openai', 'key', '--stdin'], { input: key });
  assert.equal((saved.stdout + saved.stderr).includes(key), false);
  assert.equal((await store.get('openai'))?.grant?.afterCodex ?? null, null);
  assert.equal((await store.get('openai'))?.grant, undefined);

  for (const [amount, expiry] of [
    ['0', '2099-01-01'],
    ['1.001', '2099-01-01'],
    ['1', '2020-01-01'],
    ['1', '2099-02-30'],
    ['1', '2099-01-01T10:00:00']
  ]) {
    const result = await run(['openai', 'after-codex', amount, expiry], { code: 1 });
    assert.equal((result.stdout + result.stderr).includes(key), false);
    assert.equal((await store.get('openai'))?.grant?.afterCodex ?? null, null);
  }

  const app = createServer({ store, defaults: [], env: {} });
  t.after(() => app.close());
  const response = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { host: HOSTNAME },
    payload: { model: 'openai/gpt-6.3-astra', messages: [{ role: 'user', content: 'Hello' }] }
  });
  assert.equal(response.statusCode, 429);
  assert.equal(response.json().error.code, 'platform_budget_exhausted');
  assert.equal(response.body.includes(key), false);
});

test('Platform opt-in is cleared by direct budgets and key replacement', async t => {
  const { store, run } = await platformWorkspace(t);
  await run(['enable', 'openai']);
  const setup = await run(
    ['openai', 'after-codex', '0.01', '2099-01-01', 'openai/gpt-6-luna', '--stdin'],
    { input: 'local-test-key' }
  );
  assert.match(setup.stdout, /Platform API billing/);
  assert.equal((await store.get('openai'))?.grant?.afterCodex ?? null, 'openai/gpt-6-luna');

  await run(['openai', 'after-codex', '1', '2099-01-01', 'codex/example'], { code: 1 });
  assert.equal((await store.get('openai'))?.grant?.afterCodex ?? null, 'openai/gpt-6-luna');
  await run(['openai', 'budget', '2', '2099-01-01']);
  assert.equal((await store.get('openai'))?.grant?.afterCodex ?? null, null);
  await run(['openai', 'after-codex', '2', '2099-01-01']);
  await run(['openai', 'after-codex', 'off']);
  assert.equal((await store.get('openai'))?.grant?.afterCodex ?? null, null);
  await run(['openai', 'after-codex', '2', '2099-01-01']);
  await run(['openai', 'key', '--stdin'], { input: 'different-local-key' });
  assert.equal((await store.get('openai'))?.grant?.afterCodex ?? null, null);
  assert.equal((await store.get('openai'))?.grant, undefined);
  await run(['forget', 'openai']);
  assert.equal((await store.get('openai'))?.grant?.afterCodex ?? null, null);
});

test('Platform rejects keys on argv and serializes concurrent setup', async t => {
  const { store, run } = await platformWorkspace(t);
  await run(['enable', 'openai']);
  const result = await run(['openai', 'key', 'local-test-key'], { code: 1 });
  assert.equal((result.stdout + result.stderr).includes('local-test-key'), false);
  await run(['openai', 'key', '--stdin'], { input: 'local-test-key' });
  await Promise.all([
    run(['openai', 'after-codex', '1', '2099-01-01', 'openai/gpt-6-luna']),
    run(['openai', 'after-codex', '2', '2099-01-01', 'openai/gpt-6-luna'])
  ]);
  assert.equal((await store.get('openai'))?.grant?.afterCodex ?? null, 'openai/gpt-6-luna');
});

test('Platform explains each invalid setup input without exposing the key', async t => {
  const { store, run } = await platformWorkspace(t);
  await run(['enable', 'openai']);
  const key = 'local-test-key';
  await run(['openai', 'after-codex', '12.50', '2099-01-01T10:00:00.123+01:00', 'openai/gpt-6-luna', '--stdin'], { input: key });
  const original = await store.get('openai');
  for (const [amount, expiry, model, remedy] of [
    ['1.001', '2099-01-01', 'openai/gpt-6-luna', /positive USD amount.*two decimal places/],
    ['1', '2020-01-01', 'openai/gpt-6-luna', /future expiry.*YYYY-MM-DD/],
    ['1', '2099-02-30T10:00:00Z', 'openai/gpt-6-luna', /future expiry/],
    ['1', '2099-01-01T10:00:00.1234Z', 'openai/gpt-6-luna', /future expiry/],
    ['1', '2099-01-01', 'codex/example', /Choose a listed OpenAI model/]
  ]) {
    const result = await run(['openai', 'after-codex', amount, expiry, model], { code: 1 });
    assert.match(result.stderr, remedy);
    assert.equal((result.stdout + result.stderr).includes(key), false);
    assert.deepEqual(await store.get('openai'), original);
  }
  const invalidKey = await run(['openai', 'budget', '1', '2099-01-01', '--stdin'], { input: 'invalid key', code: 1 });
  assert.match(invalidKey.stderr, /dedicated project key.*--stdin/);
  assert.equal((invalidKey.stdout + invalidKey.stderr).includes('invalid key'), false);
  assert.deepEqual(await store.get('openai'), original);
});
