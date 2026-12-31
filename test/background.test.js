import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { workspace } from '../checks/workspace.mjs';

test('two launchers share a private gateway and stop leaves other workspaces alone', async function sharedGateway(t) {
  const [left, right] = await Promise.all([workspace(t), workspace(t)]);
  const start = ['serve', '--background'];
  const status = ['status', '--json'];
  assert.deepEqual((await left.run(status)).json(), { running: false });
  try {
    const [first, second, other] = await Promise.all([left.run(start), left.run(start), right.run(start)]);
    const url = first.stdout.trim();
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.equal(second.stdout, first.stdout);
    assert.notEqual(other.stdout, first.stdout);
    assert.deepEqual((await left.run(status)).json(), { running: true, url });
    assert.equal((await fetch(url + '/models')).status, 401);
    const { token } = await left.store.get('background');
    const headers = { authorization: 'Bearer ' + token };
    await left.run(['enable', 'retail', 'openrouter', 'kilo']);
    const catalog = await fetch(url + '/models', { headers });
    assert.equal(catalog.status, 200);
    const body = await catalog.json();
    assert.deepEqual(body.data, []);
    assert.deepEqual(body.providers, []);
    const stop = await fetch(new URL('/api/background', url), { method: 'POST', headers });
    assert.equal(stop.status, 403);

    await left.run(['stop']);
    await left.run(['stop']);
    assert.equal((await left.run(status)).json().running, false);
    await assert.rejects(fetch(url + '/models'), error => error.cause?.code === 'ECONNREFUSED');
    assert.equal((await fetch(other.stdout.trim() + '/models')).status, 401);
    assert.equal((await left.run(start)).stdout, first.stdout);
    assert.equal((await fetch(url + '/models', { headers })).status, 200);
  } finally {
    await Promise.all([left.run(['stop']), right.run(['stop'])]);
  }
});

test('a background gateway keeps the settings its launcher verified', async function configuredGateway(t) {
  const { home, run, store, directory } = await workspace(t);
  const path = join(home, 'gezellig.config.js');
  const env = { GEZELLIG_STORAGE_DIR: '', GEZELLIG_STORAGE_BACKEND: '', GEZELLIG_CONFIG: path };
  const route = ['grok/grok-4.7', 'codex/example'];
  await writeFile(path, 'export default ' + JSON.stringify({ storage: { directory, backend: 'file' }, auto: route }));
  await run(['enable', 'codex', 'grok'], { env });
  const start = ['serve', '--background'];
  const url = (await run(start, { env })).stdout.trim();
  try {
    const { token } = await store.get('background');
    const response = await fetch(url + '/usage', { headers: { authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).route, route);
    assert.equal((await store.status('route')).exists, false);
    assert.match((await run(start, { code: 1 })).stderr, /gezellig stop/);
  } finally {
    await run(['stop'], { env });
  }
});

test('idle gateways release the port and reject invalid timeouts', async function idleShutdown(t) {
  const { run } = await workspace(t);
  const start = ['serve', '--background'];
  const invalid = await run(start, { env: { GEZELLIG_IDLE_MS: '0' }, code: 1 });
  assert.match(invalid.stderr, /GEZELLIG_IDLE_MS/);
  const result = await run(start, { env: { GEZELLIG_IDLE_MS: '200' } });
  const { hostname, port } = new URL(result.stdout.trim());
  const probe = createServer();
  const signal = AbortSignal.timeout(5000);
  // An HTTP request can race shutdown or reset the idle timer. Check the port directly.
  while (!probe.listening) {
    await delay(50, undefined, { signal });
    try {
      await once(probe.listen(Number(port), hostname), 'listening');
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    }
  }
  await once(probe.close(), 'close');
  assert.equal((await run(['status', '--json'])).json().running, false);
});

test('desktop options stop at the launcher and missing apps never start a gateway', async function desktopOptions(t) {
  const { run, home } = await workspace(t);
  await Promise.all(
    ['codex', 'claude'].map(async function checkClient(client) {
      const help = await run([client, '--desktop', '--help']);
      assert.match(help.stdout, /--desktop/);
      const invalid = await run([client, '--desktop', '--model', 'bad'], { code: 1 });
      assert.match(invalid.stderr, /--model provider\/model/);
      const missing = await run([client, '--desktop'], {
        code: 1,
        env: { ['GEZELLIG_' + client.toUpperCase() + '_APP']: home + '/absent.app' }
      });
      assert.match(missing.stderr, process.platform === 'darwin' ? /Install .*\.app/ : /requires macOS/);
    })
  );
  assert.equal((await run(['status', '--json'])).json().running, false);
});
