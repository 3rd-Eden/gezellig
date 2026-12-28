import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer, HOSTNAME } from 'gezellig';

test('Grok rejects a tool request when Grok Build is unavailable', async function unavailable(t) {
  const home = await mkdtemp(join(tmpdir(), 'gezellig-grok-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = {
    HOME: home, USERPROFILE: home, CODEX_HOME: home, XDG_CONFIG_HOME: home, GEZELLIG_STORAGE_DIR: home, PATH: home
  };
  const app = createServer({ defaults: ['grok'], env });
  t.after(() => app.close());

  const response = await app.inject({
    method: 'POST',
    url: '/v1/messages',
    headers: { host: HOSTNAME },
    payload: {
      model: 'grok/grok-4.7',
      max_tokens: 256,
      messages: [{ role: 'user', content: 'Call read_marker.' }],
      tools: [{ name: 'read_marker', description: 'Get a word.', input_schema: { type: 'object', properties: {} } }]
    }
  });

  assert.equal(response.statusCode, 503);
  assert.match(response.json().error.message, /Install Grok Build and run gezellig grok login/);
});
