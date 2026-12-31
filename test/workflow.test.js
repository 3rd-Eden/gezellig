import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { link, mkdir, readdir, readFile, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Storage } from 'cli-storage';
import { workspace } from '../checks/workspace.mjs';
import { createServer, HOSTNAME } from 'gezellig';

const chatAccounts = [
  ['openrouter/vendor/example:free', ['OPENROUTER_API_KEY']],
  ['kilo/vendor/model:free', []],
  ['glm/glm-5.3-flash', ['GLM_API_KEY']],
  ['kimi/k3.2-flash', ['KIMI_API_KEY', 'MOONSHOT_API_KEY']],
  ['minimax/MiniMax-M4', ['MINIMAX_API_KEY']],
  ['stepfun/step-5', ['STEPFUN_API_KEY']],
  ['bailian/qwen4-max', ['BAILIAN_API_KEY', 'DASHSCOPE_API_KEY']],
  ['groq/openai/gpt-oss-120b', ['GROQ_API_KEY']],
  ['cloudflare/@cf/google/gemma-4-26b-a4b-it', ['CLOUDFLARE_API_KEY', 'CLOUDFLARE_API_TOKEN']],
  ['zro/deepseek-v4.1-flash', ['ZRO_API_KEY']],
  ['routeway/gemma-4-26b-a4b-it-chimerax:free', ['ROUTEWAY_API_KEY']],
  ['vercel/recursive/flint-v1.1', ['VERCEL_API_KEY', 'AI_GATEWAY_API_KEY']],
  ['puter/gemini-3.1-flash-lite', ['PUTER_AUTH_TOKEN']]
];

const ambientKey = 'caller-env-test-key';

async function rejectedByEditors(app, model, status, code, hint) {
  const name = model.split('/')[0];
  const messages = [{ role: 'user', content: 'hello' }];
  const models = [`${name}/vendor/paid-model`, `${name}/vendor/model:free`];
  const requests = [
    ['/v1/chat/completions', { model, messages, models, provider: { allow_fallbacks: true } }],
    ['/v1/messages', { model, messages, max_tokens: 16 }],
    ['/v1/responses', { model, input: 'hello' }]
  ];
  await Promise.all(requests.map(async function check([url, payload]) {
    const response = await app.inject({ method: 'POST', url, headers: { host: HOSTNAME }, payload });
    const body = response.json();
    const label = model + ' ' + url;
    assert.equal(response.statusCode, status, label);
    if (url === '/v1/messages') {
      const types = { 403: 'permission_error', 404: 'not_found_error', 503: 'api_error' };
      assert.equal(body.type, 'error', label);
      assert.equal(body.error.type, types[status], label);
    } else assert.equal(body.error.code, code, label);
    assert.match(body.error.message, hint, label);
    assert.ok(!response.payload.includes(ambientKey), label);
  }));
}

test('every provider offers help before setup and rejects disabled requests on all three APIs', async function providerContract(t) {
  const { run, home, directory, store } = await workspace(t);
  const xdg = join(home, 'xdg');
  await Promise.all([mkdir(directory, { mode: 0o700 }), mkdir(xdg, { mode: 0o700 })]);
  const options = { env: { XDG_CONFIG_HOME: xdg } };
  const names = (await run(['providers', '--json'], options)).json().map(entry => entry.name);
  for (const [id] of chatAccounts) assert.ok(names.includes(id.split('/')[0]), id);
  const app = createServer({ store, defaults: [], env: {} });
  t.after(() => app.close());
  for (const name of names) {
    const [help, flag] = await Promise.all([run(['help', name], options), run([name, '--help'], options)]);
    assert.equal(help.stdout, flag.stdout);
    assert.match(help.stdout, new RegExp(`gezellig enable ${name}`));
    await rejectedByEditors(app, name + '/offline', 404, 'provider_disabled', new RegExp(`Provider ${name} is disabled`));
  }
  assert.equal((await store.status('enabled')).exists, false);
  await run(['enable', ...names], options);
  assert.deepEqual(await store.get('enabled'), names);
  const enabled = await run(['help', 'cursor'], options);
  assert.doesNotMatch(enabled.stdout, /gezellig enable cursor/);
  await run(['disable', ...names], options);
  assert.deepEqual(await store.get('enabled'), []);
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
});

test('usage checks only the selected allowances and counts Cursor and Grok once', async function usage(t) {
  const { run, store } = await workspace(t);
  await run(['enable', 'grok', 'cursor', 'openrouter']);
  const model = 'openrouter/vendor/example:free';
  await store.set('route', { strategy: 'reset', models: ['grok/grok-4.7', model] });
  const [all, shared, single, filtered, text] = await Promise.all([
    run(['usage', '--json'], { code: 1 }),
    run(['usage', '--provider', 'cursor,grok', '--json'], { code: 1 }),
    run(['usage', '--provider', 'cursor', '--json'], { code: 1 }),
    run(['usage', '--provider', 'openrouter', '--json']),
    run(['usage', '--provider', 'openrouter'])
  ]);
  assert.deepEqual(all.json().providers.map(item => item.name), ['grok', 'openrouter']);
  assert.deepEqual(single.json(), shared.json());
  const [grok] = single.json().providers;
  assert.equal(grok.name, 'grok');
  assert.equal(grok.enabled, true);
  assert.deepEqual(grok.aliases, ['cursor']);
  assert.ok(grok.error);
  assert.deepEqual(single.json().route, ['grok/grok-4.7']);
  assert.deepEqual(filtered.json().route, [model]);
  assert.deepEqual(filtered.json().providers.map(item => item.name), ['openrouter']);
  assert.equal(filtered.json().providers[0].configured, false);
  const pair = (await run(['usage', '--provider', 'openrouter', '--provider=copilot', '-j'])).json();
  assert.deepEqual(pair.providers.map(item => item.name), ['copilot', 'openrouter']);
  assert.equal(pair.providers[0].enabled, false);
  assert.equal((await store.get('enabled')).includes('copilot'), false);
  assert.match(text.stdout, /OpenRouter/);
  assert.doesNotMatch(text.stdout, /Grok|automatic route/);
  await run(['usage', '--provider', 'unknown'], { code: 1 });
  await run(['ask', '--provider', 'grok'], { code: 1 });
});

test('trusted config selects storage and controls auto without rewriting the saved route', async function config(t) {
  const secret = 'private-test-input';
  const { run, home, store } = await workspace(t, { secrets: [secret] });
  const user = join(home, 'gezellig');
  const path = join(user, 'gezellig.config.js');
  const local = join(home, 'gezellig.config.js');
  const env = { GEZELLIG_STORAGE_DIR: '', GEZELLIG_STORAGE_BACKEND: '' };
  const directory = join(user, 'profile');
  const other = new Storage({ namespace: 'gezellig', directory, backend: 'file' });
  await mkdir(user);
  await writeFile(local, 'throw Error("Untrusted project code");');
  await writeFile(path, 'export default { storage: { directory: "./profile", backend: "file" }, auto: ["openrouter/a/b:free","glm/other"] };');
  await run(['enable', 'openrouter', 'glm'], { env });
  await run(['openrouter', 'key', '--stdin'], { env, input: secret + '\n' });
  assert.equal((await other.get('openrouter')).apiKey, secret);
  assert.equal((await store.status('openrouter')).exists, false);
  await other.set('route', ['glm/saved']);
  assert.deepEqual((await run(['route', '--json'], { env })).json(), ['openrouter/a/b:free', 'glm/other']);
  await run(['route', 'clear'], { env, code: 1 });
  await run(['disable', 'openrouter'], { env });
  assert.deepEqual((await run(['route', '--json'], { env })).json(), ['glm/other']);
  assert.deepEqual((await run(['route', '--json'])).json(), []);
  await writeFile(local, 'module.exports = { storage: { directory: "gezellig/profile", backend: "file" } };');
  assert.deepEqual((await run(['--config', local, 'route', '--json'], { env })).json(), ['glm/saved']);
  const alternate = { ...env, GEZELLIG_CONFIG: local };
  assert.deepEqual((await run(['route', '--json'], { env: alternate })).json(), ['glm/saved']);
  assert.deepEqual((await run(['route', '--config', path, '--json'], { env: alternate })).json(), ['glm/other']);
  await writeFile(local, 'export default { storage: { directory: "gezellig/profile", backend: "file" }, auto: [] };');
  assert.deepEqual((await run(['route', '--json'], { env: alternate })).json(), []);
  const launch = await run(['--config', local, 'codex'], { env, code: 1 });
  assert.match(launch.stderr, /configured route/);
  await writeFile(local, 'export default { storage: { directory: "./private" } };');
  const { storage } = (await run(['doctor', '--json'], { env: alternate, code: 1 })).json();
  assert.equal(storage.backend, 'native');
  assert.equal(dirname(storage.directory), join(home, 'private'));
  await assert.rejects(stat(storage.directory), { code: 'ENOENT' });
  for (const body of ['{auto:["openai/paid"]}', '{auto:["cursor/composer-2.5"]}', '{auto:["kilo"]}', '{auto:["typo"]}', '{auto:"grok"}',
    '{auto:["codex//foo"]}', '{storage:{backend:"plain"}}', '{apiKey:"' + secret + '"}', 'missing(']) {
    await writeFile(local, 'export default ' + body);
    await run(['enable', 'grok'], { env: alternate, code: 1 });
  }
  await run(['--config', './missing.js', 'route'], { code: 1 });
  assert.deepEqual(await other.get('route'), ['glm/saved']);
  assert.deepEqual(await other.get('enabled'), ['glm']);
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

test('run --stdin keeps an empty route local and rejects unsafe assignments before launch', async function jobs(t) {
  const { run, home, store } = await workspace(t, { secrets: ['confidential task'] });
  const file = join(home, 'notes.txt');
  const config = join(home, 'gezellig.config.mjs');
  await Promise.all([
    writeFile(file, 'local'),
    writeFile(config, 'export default {auto:[]}'),
    writeFile(join(home, 'image.bin'), new Uint8Array([0, 255])),
    store.set('route', ['openrouter/vendor/example:free'])
  ]);
  await Promise.all([link(file, join(home, 'alias')), symlink(file, join(home, 'link'))]);
  const args = ['run', '--stdin', '--json', '--config', config];
  const input = 'confidential task';
  const skipped = await run([...args, '--optional'], { code: 1, input });
  assert.equal(skipped.json().status, 'skipped');
  assert.match(skipped.json().reason, /route/);
  assert.equal(skipped.stderr, '');
  const malformed = [
    ['codex'], ['--', '--help'], ['--provider', 'unknown'], ['--model', 'text'],
    ['--model', 'codex/text', '--provider', 'grok'], ['--reserve', '100.1'],
    ['--reserve', '5', '--reserve', '0'], ['--write', '../other.txt'], ['--write', '.git/config'],
    ['--write', 'link'], ['--read', 'alias'], ['--read', 'image.bin'], ['--write', '.'],
    ['--read', 'missing.txt'], ['--write', 'missing/output.txt'], ['--write']
  ];
  await Promise.all(malformed.map(async function reject(flags) {
    const result = await run([...args, ...flags], { code: 2, input });
    assert.equal(result.json().status, 'failed');
    assert.ok(result.json().reason);
    assert.equal(result.stderr, '');
  }));
  assert.match((await run(args, { code: 2 })).json().reason, /stdin/);
  assert.equal(await readFile(file, 'utf8'), 'local');
  assert.deepEqual(await store.get('route'), ['openrouter/vendor/example:free']);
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
  await run(['enable', 'openrouter'], { env });
  const checks = await Promise.all([
    run(['doctor', '--live', 'openrouter'], { env, code: 1 }),
    run(['usage'], { env }),
    run(['ask', 'openrouter/vendor/example:free', 'Hello'], { env, code: 1 }),
    run(['codex', '--model', 'openrouter/vendor/example:free'], { env, code: 1 }),
    run(['run', 'codex', 'openrouter/vendor/example:free'], { env, code: 1 })
  ]);
  for (const result of checks) assert.match(result.stdout + result.stderr, /Run npx gezellig openrouter key/);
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

test('live diagnostics skip unavailable accounts and exclude paid keys and relays', async function liveDiagnostics(t) {
  const { run } = await workspace(t);
  const empty = await run(['doctor', '--live', '--json'], { code: 1 });
  assert.deepEqual(empty.json(), { ok: false, results: [] });
  await run(['enable', 'cursor', 'retail', 'grok', 'openrouter', 'bailian', 'groq']);
  await run(['cursor', 'key', '--stdin'], { input: 'private-test-key' });
  for (const name of ['cursor', 'retail', 'copilot', 'bailian', 'unknown']) {
    const invalid = await run(['doctor', '--live', 'grok', name], { code: 1 });
    assert.match(invalid.stderr, /No prompts were sent/);
  }
  const unavailable = await run(['doctor', '--live', '--json'], { code: 1 });
  const results = unavailable.json().results;
  assert.deepEqual(
    results.map(item => [item.name, item.status]),
    [['grok', 'skip'], ['openrouter', 'skip']]
  );
  assert.match(results[1].detail, /gezellig openrouter key/);
  const named = await run(['doctor', '--live', 'openrouter', '--json'], { code: 1 });
  assert.deepEqual(named.json().results, [results[1]]);
  const groq = await run(['doctor', '--live', 'groq', '--json'], { code: 1 });
  assert.equal(groq.json().results[0].status, 'skip');
  assert.match(groq.json().results[0].detail, /gezellig groq key/);
  assert.doesNotMatch(unavailable.stdout + unavailable.stderr, /private-test-key/);
  await run(['doctor', 'grok'], { code: 1 });
  await run(['models', '--live'], { code: 1 });
});

test('account credentials stay bound to the selected account and client', async function accountKeys(t) {
  const account = 'abc012ef'.repeat(4);
  const input = 'sk-sp-disposable-key';
  const { run, store } = await workspace(t, { secrets: [input] });
  await run(['enable', 'cloudflare', 'bailian']);
  await Promise.all([
    run(['cloudflare', 'key', account, '--stdin'], { input }),
    run(['bailian', 'key', '--stdin'], { input })
  ]);
  await Promise.all([
    run(['cloudflare', 'key', '--stdin'], { input: 'other', code: 1 }),
    run(['cloudflare', 'key', '../other', '--stdin'], { input: 'other', code: 1 }),
    run(['cloudflare', 'key', account, '--stdin', 'extra'], { input: 'other', code: 1 }),
    run(['bailian', 'key', 'sk-sp-positional'], { code: 1 }),
    run(['bailian', 'key', '--stdin'], { input: 'sk-pay-as-you-go', code: 1 })
  ]);
  assert.deepEqual(await store.get('cloudflare'), { accountId: account, apiKey: input });
  assert.deepEqual(await store.get('bailian'), { apiKey: input });
  await run(['disable', 'cloudflare']);
  const model = 'bailian/qwen4-max';
  const catalog = (await run(['models', '--json'])).json().models;
  assert.match(catalog.find(item => item.id === model).description, /interactive/i);
  const blocked = [
    ['ask', model, 'hi'], ['connect', 'codex', model], ['run', 'codex', model],
    ['run', 'codex', model, '--', 'exec', 'hi'], ['doctor', '--live', 'bailian']
  ];
  await Promise.all(blocked.map(async function verify(args) {
    assert.match((await run(args, { code: 1 })).stderr, /interactive session/);
  }));
  await run(['route', model], { code: 1 });
  assert.equal((await store.status('route')).exists, false);
});

test('chat accounts refuse unlisted models and never fall back to caller keys', async function chatPolicy(t) {
  const secret = 'disposable-openrouter-test-key';
  const names = chatAccounts.map(([id]) => id.split('/')[0]);
  const { run, store } = await workspace(t, { secrets: [secret, ambientKey] });
  const caller = Object.fromEntries([...chatAccounts.flatMap(([, keys]) => keys), 'OPENAI_API_KEY'].map(key => [key, ambientKey]));
  await run(['enable', ...names], { env: caller });
  for (const name of names) if (name !== 'kilo') assert.equal((await store.status(name)).exists, false, name);
  const app = createServer({ store, env: caller });
  t.after(() => app.close());
  for (const [id, keys] of chatAccounts) {
    const name = id.split('/')[0];
    if (name === 'bailian') {
      await rejectedByEditors(app, id, 403, 'interactive_only', /interactive session/);
      continue;
    }
    const unsupported = ['vendor/paid-model', 'vendor/model:free:online'];
    if (['openrouter', 'kilo'].includes(name)) unsupported.push('~vendor/model-latest:free', 'vendor/model-latest:free');
    if (name === 'routeway') unsupported.push(id.split('/')[1].replace(':free', ''), 'model-latest:free');
    for (const model of unsupported) {
      await rejectedByEditors(app, name + '/' + model, 404, 'model_not_found', /Choose a listed/);
    }
    if (keys.length)
      await rejectedByEditors(app, id, 503, 'provider_not_configured', new RegExp(`gezellig ${name} key`));
  }
  assert.match((await run(['route', 'kilo/vendor/model:free'], { code: 1 })).stderr, /Cannot use kilo\/vendor\/model:free/);
  await run(['openrouter', 'key', '--stdin'], { input: secret + '\n', env: caller });
  assert.equal((await store.get('openrouter')).apiKey, secret);
  await run(['forget', 'openrouter']);
  assert.equal((await store.status('openrouter')).exists, false);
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
