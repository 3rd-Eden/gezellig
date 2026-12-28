import assert from 'node:assert/strict';
import test from 'node:test';
import { restartCodex } from '../src/codex.js';

function fakeExec(calls, fail) {
  return (file, args, options, callback) => {
    calls.push([file, args]);
    const done = typeof options === 'function' ? options : callback;
    if (fail?.(file)) done(Object.assign(new Error(`${file} failed`), { code: 1 }));
    else done(null, '');
  };
}

test('restart runs the daemon and opens Codex when the app is installed', async () => {
  const calls = [];
  await restartCodex({
    platform: 'darwin',
    codexAppInstalled: async () => true,
    execFile: fakeExec(calls)
  });
  assert.deepEqual(calls, [
    ['codex', ['app-server', 'daemon', 'restart']],
    ['open', ['-a', 'Codex']]
  ]);
});

test('restart skips open when Codex is not installed', async () => {
  const calls = [];
  await restartCodex({
    platform: 'darwin',
    codexAppInstalled: async () => false,
    execFile: fakeExec(calls)
  });
  assert.deepEqual(calls, [
    ['codex', ['app-server', 'daemon', 'restart']]
  ]);
});

test('restart does not launch the macOS app on other platforms', async () => {
  const calls = [];
  let checked = 0;
  await restartCodex({
    platform: 'linux',
    codexAppInstalled: async () => {
      checked += 1;
      return true;
    },
    execFile: fakeExec(calls)
  });
  assert.equal(checked, 0);
  assert.deepEqual(calls, [
    ['codex', ['app-server', 'daemon', 'restart']]
  ]);
});

test('a failed daemon restart does not open Codex', async () => {
  const calls = [];
  await assert.rejects(() => restartCodex({
    platform: 'darwin',
    codexAppInstalled: async () => true,
    execFile: fakeExec(calls, file => file === 'codex')
  }));
  assert.deepEqual(calls, [
    ['codex', ['app-server', 'daemon', 'restart']]
  ]);
});
