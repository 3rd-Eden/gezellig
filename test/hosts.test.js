import assert from 'node:assert/strict';
import test from 'node:test';
import { workspace } from '../checks/workspace.mjs';

test('hosts prints the manual block and denied removal reports an error', async function hostsCommand(t) {
  const { run } = await workspace(t);
  const printed = await run(['hosts']);
  assert.equal(printed.stdout, `# >>> gezellig >>>
127.0.0.1 gezellig.localhost
::1 gezellig.localhost
# <<< gezellig <<<
`);

  const denied = await run(['hosts', '--remove'], { code: 1 });
  assert.match(denied.stderr, /Could not update \/etc\/hosts\./);
});
