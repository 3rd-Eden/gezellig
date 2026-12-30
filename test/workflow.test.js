import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { workspace } from '../checks/workspace.mjs';
import { createServer, HOSTNAME } from 'gezellig';

test('provider help works before setup and while disabled without changing selection', async function providerHelp(t) {
  const { run, home, directory, store } = await workspace(t);
  const xdg = join(home, 'xdg');
  await Promise.all([mkdir(directory, { mode: 0o700 }), mkdir(xdg, { mode: 0o700 })]);
  const options = { env: { XDG_CONFIG_HOME: xdg } };
  for (const name of ['codex', 'openai', 'grok', 'copilot', 'cursor', 'retail', 'litellm']) {
    const help = await run(['help', name], options);
    const flag = await run([name, '--help'], options);
    assert.equal(help.stdout, flag.stdout);
    assert.match(help.stdout, new RegExp(`gezellig enable ${name}`));
  }
  assert.equal((await store.status('enabled')).exists, false);
  await run(['enable', 'cursor'], options);
  const enabled = await run(['help', 'cursor'], options);
  assert.doesNotMatch(enabled.stdout, /gezellig enable cursor/);
  await run(['disable', 'cursor'], options);
  assert.match((await run(['help', 'cursor'], options)).stdout, /gezellig enable cursor/);
  assert.match((await run(['help', 'unknown'], { code: 1 })).stderr, /Unknown command: unknown/);
  assert.match((await run(['codex', 'login'], { code: 1 })).stderr, /enable codex/);
  assert.match((await run(['grok', 'login'], { code: 1 })).stderr, /enable grok/);
});

test('first use, provider changes and a running gateway share the same selection', async function providerSelection(t) {
  const { run, store } = await workspace(t);
  const app = createServer({ store, defaults: [], env: {} });
  t.after(() => app.close());
  const catalog = { url: '/v1/models', headers: { host: HOSTNAME } };
  const first = await run(['providers', '--json']);
  assert.deepEqual(
    first.json().filter(entry => entry.enabled),
    []
  );
  assert.doesNotMatch((await run(['--help'])).stdout, /Save a Cursor API key/);
  assert.deepEqual((await app.inject(catalog)).json().data, []);
  await run(['enable', 'cursor', 'unknown'], { code: 1 });
  assert.equal((await store.status('enabled')).exists, false);

  await Promise.all([run(['enable', 'retail']), run(['enable', 'cursor', 'cursor'])]);
  assert.deepEqual((await store.get('enabled')).sort(), ['cursor', 'retail']);
  assert.match((await run(['--help'])).stdout, /Save a Cursor API key/);
  assert.deepEqual(
    (await app.inject(catalog)).json().data.map(model => model.id),
    ['retail/pepper-1']
  );
  await run(['disable', 'retail', 'cursor']);
  assert.deepEqual((await app.inject(catalog)).json().data, []);
  assert.match((await run(['cursor', 'key', '--stdin'], { code: 1 })).stderr, /enable cursor/);
  const response = await app.inject({
    method: 'POST',
    url: '/v1/responses',
    headers: { host: HOSTNAME },
    payload: { model: 'retail/pepper-1', input: 'hello' }
  });
  assert.equal(response.statusCode, 404);
  assert.equal(response.json().error.code, 'provider_disabled');
});

test('keys from stdin stay out of command output and survive disable and enable', async function storedKeys(t) {
  const { run, store } = await workspace(t);
  await run(['enable', 'cursor', 'litellm']);
  const secret = 'local-secret-for-storage-test';
  for (const name of ['cursor', 'litellm']) {
    const saved = await run([name, 'key', '--stdin'], { input: secret + '\n' });
    assert.ok(!(saved.stdout + saved.stderr).includes(secret));
    await run(['disable', name]);
    await run(['enable', name]);
    assert.equal((await store.get(name)).apiKey, secret);
    await run([name, 'key', '--stdin', 'surplus'], { code: 1 });
    await run([name, 'key', '--mistyped'], { code: 1 });
    assert.equal((await store.get(name)).apiKey, secret);
  }
  const providers = await run(['--json', 'providers']);
  assert.ok(!providers.stdout.includes(secret));
  assert.equal(providers.json().find(item => item.name === 'cursor').configured, true);
  await run(['cursor', 'key', '--', '--help']);
  assert.equal((await store.get('cursor')).apiKey, '--help');
  await run(['disable', 'cursor']);
  await run(['forget', 'cursor', 'litellm'], { code: 1 });
  await run(['forget', 'codex'], { code: 1 });
  await run(['forget', 'enabled'], { code: 1 });
  assert.equal((await store.get('cursor')).apiKey, '--help');
  await run(['forget', 'cursor']);
  assert.equal((await store.status('cursor')).exists, false);
  assert.match((await run(['forget', 'cursor'])).stdout, /No saved settings/);
  assert.equal((await store.get('litellm')).apiKey, secret);
  assert.deepEqual(await store.get('enabled'), ['litellm']);
});

test('a different proxy URL cannot reuse stored credentials from the old URL', async function proxyCredentials(t) {
  const { run } = await workspace(t);
  const original = 'https://one.example/v1';
  const usage = ['usage', '--json'];
  await run(['enable', 'litellm']);
  await run(['litellm', 'url', original]);
  await run(['litellm', 'key', '--stdin'], { input: 'alpha' });
  assert.equal((await run(usage)).json().providers[0].configured, true);

  for (const [url, code, configured] of [
    ['https://two.example/v1', 0, false],
    [original, 0, true],
    ['https://user:password@three.example', 1, true]
  ]) {
    await run(['litellm', 'url', url], { code });
    assert.equal((await run(usage)).json().providers[0].configured, configured);
  }
});

test('OpenAI stdin keeps the supplied key and rejects malformed commands without changing the grant', async function openaiInput(t) {
  const { run, store } = await workspace(t);
  await run(['enable', 'openai']);
  await run(['openai', 'budget', '2', '2099-01-01', '--stdin'], { input: 'budget-test-key' });
  assert.equal((await store.get('openai')).apiKey, 'budget-test-key');
  await run(['openai', 'after-codex', '3', '2099-01-01', '--stdin'], { input: 'fallback-test-key' });
  const original = await store.get('openai');
  assert.equal(original.apiKey, 'fallback-test-key');
  assert.ok(original.grant.afterCodex);
  for (const args of [
    ['openai', 'after-codex', 'off', '--stdin'],
    ['openai', 'key', 'extra', '--stdin'],
    ['openai', 'budget', '1', '2099-01-01', 'extra', '--stdin']
  ]) {
    await run(args, { input: 'unused-test-key', code: 1 });
    assert.deepEqual(await store.get('openai'), original);
  }
  for (const [fields, remedy] of [
    [['bad', '2099-01-01'], /Enter a positive USD amount with at most two decimal places/],
    [['1', '2020-01-01'], /Enter a future expiry as YYYY-MM-DD/],
    [['1', '2099-01-01', 'codex/example'], /Choose a listed OpenAI model: openai\//]
  ]) {
    const refused = await run(['openai', 'after-codex', ...fields, '--stdin'], {
      input: null,
      timeout: 5000,
      code: 1
    });
    assert.match(refused.stderr, remedy);
    assert.deepEqual(await store.get('openai'), original);
  }
});

test('empty setup explains sign-in and never switches to a key or relay', async function emptySetup(t) {
  const { run, store } = await workspace(t);
  const setup = await run(['setup', 'grok', '--json'], { code: 1 });
  assert.equal(setup.json().accounts[0].name, 'grok');
  assert.match(setup.json().accounts[0].error, /grok login/);
  assert.equal((await store.status('enabled')).exists, false);
  await run(['setup', 'cursor'], { code: 1 });
  await run(['enable', 'retail', 'cursor']);
  await run(['route', 'retail/pepper-1'], { code: 1 });
  await run(['route', 'cursor/example'], { code: 1 });
  assert.deepEqual((await run(['route', '-j'])).json(), []);
  assert.match((await run(['ask', 'gezellig/auto', 'hello'], { code: 1 })).stderr, /No automatic route/);
  const unknown = await run(['ask', 'elsewhere/model', '--stdin'], {
    input: 'hello',
    code: 1,
    env: { OPENAI_API_KEY: 'never-forward-this' }
  });
  assert.match(unknown.stderr, /Unknown model/);
  assert.doesNotMatch(unknown.stderr, /never-forward-this/);
});

test('client settings reference the gateway token without embedding its value', async function clientSettings(t) {
  const { run } = await workspace(t);
  const env = { GEZELLIG_TOKEN: 'only-the-gateway-knows' };
  await run(['enable', 'retail']);
  const model = 'retail/pepper-1';
  const client = await run(['connect', 'openai', model, '-j'], { env });
  assert.equal(client.json().model, model);
  assert.match(client.json().config, /OPENAI_API_KEY="\$GEZELLIG_TOKEN"/);
  assert.ok(!client.stdout.includes(env.GEZELLIG_TOKEN));
  const open = await run(['connect', 'opencode', model], { env });
  assert.equal(open.json().provider.gezellig.options.apiKey, '{env:GEZELLIG_TOKEN}');
  assert.ok(!open.stdout.includes(env.GEZELLIG_TOKEN));
  const grok = await run(['connect', 'grok', model, '-j'], { env });
  assert.equal(grok.json().model, model);
  assert.match(grok.json().url, /\/v1$/);
  assert.ok(grok.json().config.includes('base_url = "' + grok.json().url + '"'));
  assert.match(grok.json().config, /env_key = "GEZELLIG_TOKEN"/);
  assert.match(grok.json().config, /session_summary = "retail\/pepper-1"/);
  assert.match(grok.json().config, /\[model\."retail\/pepper-1"\]/);
  assert.ok(!grok.stdout.includes(env.GEZELLIG_TOKEN));
  for (const invalid of ["retail/quote'", 'retail/$(run)', 'invalid', 'retail/\nabc']) {
    await run(['connect', 'openai', invalid], { env, code: 1 });
  }
  await run(['connect', 'openai', model, '--install'], { code: 1 });
  await run(['serve', '--install'], { code: 1 });
  await run(['hosts', '--remove', 'unexpected'], { code: 1 });
});

test('run forwards options to the bundled client and reports a missing client', async function runClient(t) {
  const { run } = await workspace(t);
  const ready = await run(['run', 'codex'], { code: 1 });
  assert.match(ready.stderr, /gezellig setup/);
  await run(['enable', 'codex']);
  const version = await run(['run', 'codex', 'codex/example', '--', '--version'], {
    env: { PATH: dirname(process.execPath) }
  });
  assert.match(version.stdout, /codex-cli \d+\.\d+\.\d+/);
  const missing = await run(['run', 'claude', 'codex/example', '--', '--version'], { code: 1 });
  assert.match(missing.stderr, /Install claude/);
  await run(['run', 'not-a-client', '--', '--version'], { code: 1 });
});

test('a failed Codex session closes its gateway and removes its catalog', async function privateSession(t) {
  const { run, home, env } = await workspace(t);
  await mkdir(env.CODEX_HOME, { mode: 0o700 });
  const config = join(env.CODEX_HOME, 'config.toml');
  const original = 'cli_auth_credentials_store = "file"\n';
  await writeFile(config, original);
  await run(['enable', 'codex']);

  const { stderr } = await run(
    [
      'run', 'codex', 'codex/offline-test', '--', 'exec', '--ephemeral', '--sandbox', 'read-only',
      '--skip-git-repo-check', 'Check the local connection'
    ],
    { code: 1 }
  );
  assert.match(stderr, /model: codex\/offline-test/);
  assert.match(stderr, /401 Unauthorized: Run gezellig codex login/);
  const endpoint = stderr.match(/http:\/\/127\.0\.0\.1:\d+\/v1\/responses/)?.[0];
  assert.ok(endpoint, 'Codex should use the private loopback endpoint');
  await assert.rejects(fetch(endpoint), error => error.cause?.code === 'ECONNREFUSED');
  assert.equal((await readdir(home)).some(name => name.startsWith('gezellig-client-')), false);
  assert.equal(await readFile(config, 'utf8'), original);
});

test('Grok refuses to start without access to its history and keeps the original files', async function history(t) {
  const { home, run } = await workspace(t);
  const profile = join(home, 'Grok profile');
  const config = join(profile, 'config.toml');
  const sessions = join(profile, 'sessions');
  const blocked = join(profile, 'agent-host');
  await mkdir(sessions, { recursive: true });
  await Promise.all([
    run(['enable', 'codex']),
    writeFile(config, '[cli]\nshow_tips = false\n'),
    writeFile(join(sessions, 'keep'), 'saved'),
    writeFile(blocked, 'keep this file')
  ]);
  const result = await run(['run', 'grok', 'codex/offline-test', '--', '--continue'], {
    env: { GROK_HOME: profile }, code: 1
  });
  assert.match(result.stderr, /Cannot open Grok history.*GROK_HOME/);
  assert.ok(result.stderr.includes(blocked));
  assert.equal(await readFile(config, 'utf8'), '[cli]\nshow_tips = false\n');
  assert.equal(await readFile(join(sessions, 'keep'), 'utf8'), 'saved');
  assert.equal(await readFile(blocked, 'utf8'), 'keep this file');
  const folders = join(profile, 'gezellig');
  for (const name of await readdir(folders)) {
    await assert.rejects(stat(join(folders, name, 'config.toml')), { code: 'ENOENT' });
  }
});

test('shortcuts forward client flags without a sign-in for help or version', async function shortcuts(t) {
  const { run, store } = await workspace(t);
  const [version, help, claude, grok, opencode, overview] = await Promise.all([
    run(['codex', '--version']),
    run(['codex', '-m', 'codex/example', 'exec', '--json', '--help']),
    run(['claude', '-p', 'hello', '--output-format', 'json'], { code: 1 }),
    run(['grok', '-p', 'hello'], { code: 1 }),
    run(['opencode', 'run', '--format', 'json', 'hello'], { code: 1 }),
    run(['--help'])
  ]);
  assert.match(version.stdout, /^codex-cli \d+\.\d+\.\d+/);
  assert.match(help.stdout, /Usage: codex exec/);
  assert.match(claude.stderr, /Install claude/);
  assert.match(grok.stderr, /Grok Build/);
  assert.match(opencode.stderr, /Install opencode/);
  for (const client of ['codex', 'claude', 'grok', 'opencode']) {
    assert.match(overview.stdout, new RegExp(client + '\\s+Launch'));
  }
  assert.equal((await store.status('enabled')).exists, false);
  assert.equal((await store.status('route')).exists, false);
});

test('a signed-out shortcut keeps piped input private and saves no settings', async function signedOut(t) {
  const { run, store } = await workspace(t, { secrets: ['private-input'] });
  const first = await run(['codex', 'exec', '--json', '-'], { code: 1, input: 'private-input' });
  assert.equal(first.stdout, '');
  assert.match(first.stderr, /gezellig codex in a terminal to sign in/);
  assert.match(first.stderr, /gezellig enable codex and then gezellig codex login/);
  assert.equal((await store.status('enabled')).exists, false);
  assert.equal((await store.status('route')).exists, false);
});

test('npx users can copy the next command without a global install', async function npxHelp(t) {
  const { run } = await workspace(t);
  const env = { npm_lifecycle_event: 'npx' };
  const [help, setup, launch, direct] = await Promise.all([
    run(['help', 'codex'], { env }),
    run(['setup', 'codex'], { env, code: 1 }),
    run(['codex'], { env, code: 1 }),
    run(['help', 'codex'])
  ]);
  assert.match(help.stdout, /\$ npx gezellig codex resume --last/);
  assert.match(setup.stdout, /npx gezellig codex login/);
  assert.match(launch.stderr, /npx gezellig enable codex and then npx gezellig codex login/);
  assert.match(direct.stdout, /\$ gezellig codex resume --last/);
});

test('the Codex client respects provider selection and a cleared route', async function savedSettings(t) {
  const { run, store } = await workspace(t);
  await run(['enable', 'retail']);
  const disabled = await run(['codex'], { code: 1 });
  assert.match(disabled.stderr, /No enabled subscription/);
  assert.deepEqual(await store.get('enabled'), ['retail']);
  await run(['route', 'clear']);
  const cleared = await run(['codex'], { code: 1 });
  assert.match(cleared.stderr, /gezellig route auto/);
  assert.deepEqual(await store.get('route'), []);
  assert.deepEqual(await store.get('enabled'), ['retail']);
});

test('live diagnostics require subscriptions and cannot fall back to a key or relay', async function liveDiagnostics(t) {
  const { run } = await workspace(t);
  const empty = await run(['doctor', '--live', '--json'], { code: 1 });
  assert.deepEqual(empty.json(), { ok: false, results: [] });
  await run(['enable', 'cursor', 'retail', 'grok']);
  await run(['cursor', 'key', '--stdin'], { input: 'private-test-key' });
  for (const name of ['cursor', 'retail', 'copilot', 'unknown']) {
    const invalid = await run(['doctor', '--live', 'grok', name], { code: 1 });
    assert.match(invalid.stderr, /No prompts were sent/);
  }
  const unavailable = await run(['doctor', '--live', '--json'], { code: 1 });
  assert.deepEqual(
    unavailable.json().results.map(item => [item.name, item.status]),
    [['grok', 'skip']]
  );
  assert.doesNotMatch(unavailable.stdout + unavailable.stderr, /private-test-key/);
  await run(['doctor', 'grok'], { code: 1 });
  await run(['models', '--live'], { code: 1 });
});

test('installing a Codex profile is idempotent and preserves the main config and manual edits', async function installProfile(t) {
  const { run, home, store, env: isolated } = await workspace(t);
  await store.set('enabled', ['codex']);
  await store.set('route', ['codex/example']);
  const env = { PATH: dirname(process.execPath), GEZELLIG_TOKEN: 'only-for-the-test' };
  const install = ['connect', 'codex', '--install', '--json'];
  const first = (await run(install, { env })).json();
  assert.equal(first.created, true);
  assert.equal(first.path, join(home, '.codex', 'gezellig.config.toml'));
  const settings = await readFile(first.path, 'utf8');
  assert.ok(settings.includes('model_catalog_json = ' + JSON.stringify(first.catalog)));
  assert.match(settings, /model = "gezellig\/auto"/);
  assert.match(settings, /env_key = "GEZELLIG_TOKEN"/);
  assert.match(settings, /http_headers = \{ "x-gezellig-client" = "codex" \}/);
  assert.doesNotMatch(settings, /only-for-the-test/);
  const [route] = JSON.parse(await readFile(first.catalog, 'utf8')).models;
  assert.equal(route.slug, 'gezellig/auto');
  assert.match(route.description, /saved route/);
  if (process.platform !== 'win32') {
    assert.equal((await stat(first.path)).mode & 0o777, 0o600);
    assert.equal((await stat(first.catalog)).mode & 0o777, 0o600);
  }
  const codex = fileURLToPath(import.meta.resolve('@openai/codex/bin/codex.js'));
  const prompt = await promisify(execFile)(
    process.execPath,
    [codex, '--profile', 'gezellig', 'debug', 'prompt-input', 'Check this profile'],
    { cwd: home, env: { ...isolated, ...env }, timeout: 15000 }
  );
  assert.equal(JSON.parse(prompt.stdout).at(-1).content[0].text, 'Check this profile');
  const main = join(home, '.codex', 'config.toml');
  await writeFile(main, '# user settings\n');
  assert.equal((await run(install, { env })).json().created, false);
  await writeFile(first.path, '# user profile\n');
  await unlink(first.catalog);
  assert.match((await run(install, { env, code: 1 })).stderr, /Kept existing Codex files/);
  assert.equal(await readFile(first.path, 'utf8'), '# user profile\n');
  assert.equal(await readFile(main, 'utf8'), '# user settings\n');
  await assert.rejects(stat(first.catalog), { code: 'ENOENT' });
});

test('Codex cannot connect to or launch a Platform model', async function platformModel(t) {
  const { run } = await workspace(t);
  await run(['enable', 'openai']);
  const model = 'openai/gpt-6.3-astra';
  const launch = await run(['run', 'codex', model, '--', '--version'], { code: 1 });
  assert.match(launch.stderr, /Codex cannot use the OpenAI Platform allowance/);
  const connect = await run(['connect', 'codex', model, '--install'], { code: 1 });
  assert.match(connect.stderr, /Codex cannot use the OpenAI Platform allowance/);
  await run(['route', model], { code: 1 });
  const config = await run(['connect', 'openai', model, '--json']);
  assert.equal(config.json().model, model);
  assert.doesNotMatch(config.stdout, /apiKey.*sk-/);
});
