import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { platformWorkspace } from './platform-workspace.mjs';

const model = 'openai/gpt-6.3-astra';
const countPath = '/v1/responses/input_tokens';
const responsePath = '/v1/responses';
const modelsPath = '/v1/models';

const [billing, counter] = ['GEZELLIG_BILLING_URL', 'GEZELLIG_COUNT_URL'].map(function localOrigin(variable) {
  const value = process.env[variable];
  assert.ok(URL.canParse(value), `Set ${variable} to the HTTP origin of the required loopback service.`);
  const url = new URL(value);
  assert.ok(
    url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.href === url.origin + '/',
    `${variable} must be a plain http://127.0.0.1 origin.`
  );

  return url.origin;
});
assert.ok(billing !== counter, 'Supply a separate loopback service for successful token counts.');
assert.ok(process.env.GEZELLIG_BILLING_KEY_FILE, 'Set GEZELLIG_BILLING_KEY_FILE to the disposable key file.');
const key = (await readFile(process.env.GEZELLIG_BILLING_KEY_FILE, 'utf8')).trim();
assert.ok(key && !/\s/.test(key), 'The billing key file must contain one disposable key.');

describe('an exhausted upstream allowance', { concurrency: true }, function billingBoundaries() {
  for (const rejection of [countPath, responsePath]) {
    it(`disables the grant when ${rejection} refuses payment`, async function refusedPayment(t) {
      const observed = [];
      const reached = rejection === countPath
        ? [[modelsPath, 200], [countPath, 402]]
        : [[modelsPath, 200], [countPath, 200], [responsePath, 402]];
      const p = await platformWorkspace(t, [key], async function forward(url, init) {
        const { origin, pathname, search } = new URL(url);
        assert.equal(origin, 'https://api.openai.com');
        assert.ok([modelsPath, countPath, responsePath].includes(pathname));
        assert.ok(new Headers(init.headers).get('authorization') === 'Bearer ' + key, 'Unexpected credential');
        assert.equal(init.redirect, 'error');
        const target = pathname === countPath && rejection === responsePath ? counter : billing;
        const response = await fetch(target + pathname + search, init);
        observed.push([pathname, response.status]);

        return response;
      });
      const expiry = new Date(Date.now() + 36 * 3600000).toISOString();
      await p.run(['openai', 'after-codex', '1', expiry, model, '--stdin'], { input: key + '\n' });
      const server = p.app();
      const [before] = (await server.gezellig.usage()).providers;
      assert.equal(before.available, true);
      assert.ok(before.models.includes('gpt-6.3-astra'));
      assert.equal(before.afterCodex, model);
      assert.deepEqual(before.credit, {
        limitUsd: 1, remainingUsd: 1, heldUsd: 0, expiresAt: expiry, source: 'local-estimate'
      });

      const payload = { model, input: 'Say hello.', max_output_tokens: 32 };
      const refused = await p.call(server, payload);
      assert.deepEqual(observed, reached);
      assert.equal(refused.statusCode, 429);
      assert.deepEqual(refused.json(), {
        error: {
          type: 'rate_limit_error',
          code: 'platform_budget_exhausted',
          message: 'OpenAI local allowance is unavailable or insufficient. Check gezellig usage and Platform Billing.'
        }
      });

      const restarted = p.app();
      const [after] = (await restarted.gezellig.usage()).providers;
      assert.equal(after.available, false);
      assert.equal(after.afterCodex, null);
      assert.equal(after.credit.heldUsd, 0, 'A definitive refusal before output must release the reservation');
      assert.deepEqual(after.credit, before.credit);
      const again = await p.call(restarted, payload);
      assert.equal(again.statusCode, 429);
      assert.equal(again.json().error.code, 'platform_budget_exhausted');
      assert.deepEqual(observed, reached);
    });
  }
});
