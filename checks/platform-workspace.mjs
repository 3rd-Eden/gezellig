import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Storage } from 'cli-storage';
import { createServer, HOSTNAME } from 'gezellig';
import { workspace } from './workspace.mjs';

/** Enable Platform in an isolated CLI profile shared by this test's gateway instances. */
export async function platformWorkspace(t, secrets, transport) {
  const apps = [];
  t.after(() => Promise.all(apps.map(app => app.close())));
  const { directory, env, run, store, home } = await workspace(t, { secrets });
  env.XDG_CONFIG_HOME = join(home, 'config');
  env.TMPDIR = join(home, 'tmp');
  await Promise.all(
    [env.CODEX_HOME, env.XDG_CONFIG_HOME, directory, env.TMPDIR].map(path => mkdir(path, { mode: 0o700 }))
  );
  await run(['enable', 'openai']);

  function app() {
    const server = createServer({
      store: new Storage({ namespace: 'gezellig', backend: 'file', directory }),
      env,
      defaults: [],
      fetch: transport,
      allowLoopbackAddress: true
    });
    apps.push(server);

    return server;
  }

  async function call(server, payload) {
    const result = await server.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: { host: HOSTNAME },
      payload
    });
    assert.ok(!secrets.some(key => result.body.includes(key)), 'Response exposed a key');

    return result;
  }

  return { app, call, run, store };
}
