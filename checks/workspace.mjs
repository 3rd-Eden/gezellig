import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Storage } from 'cli-storage';

const packagePath = fileURLToPath(import.meta.resolve('gezellig/package.json'));
const pkg = JSON.parse(await readFile(packagePath, 'utf8'));
const root = dirname(packagePath);
const cli = resolve(root, typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.gezellig);

/** Create an isolated CLI profile and remove it after the test. */
export async function workspace(t, { secrets = [] } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'gezellig-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, 'settings');
  const store = new Storage({ directory, namespace: 'gezellig', backend: 'file' });
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    TMPDIR: home,
    PATH: home,
    CODEX_HOME: join(home, '.codex'),
    GEZELLIG_BENCHMARKS: 'offline',
    GEZELLIG_STORAGE_BACKEND: 'file',
    GEZELLIG_STORAGE_DIR: directory
  };

  /** Run the packaged CLI, leaving stdin open until exit when input is null. */
  async function run(args, { input = '', code = 0, env: extra = {}, timeout = 15000, cwd = home } = {}) {
    const options = { cwd, timeout, env: { ...env, ...extra } };
    const permission = [];
    if (args.includes('--remove')) {
      permission.push('--permission', `--allow-fs-read=${root}`);
      const probe = `JSON.stringify([
        process.permission.has('fs.read', '/etc/hosts'),
        process.permission.has('fs.write', '/etc/hosts')
      ])`;
      const allowed = await promisify(execFile)(process.execPath, [...permission, '-p', probe], options);
      assert.deepEqual(JSON.parse(allowed.stdout), [false, false]);
    }

    const child = spawn(process.execPath, [...permission, cli, ...args], options);
    const stdout = text(child.stdout);
    const stderr = text(child.stderr);
    const result = once(child, 'close');
    if (input !== null) child.stdin.end(input);
    const [[exit, signal], out, err] = await Promise.all([result, stdout, stderr]).finally(function closeInput() {
      child.stdin.destroy();
    });
    assert.ok(!secrets.some(secret => out.includes(secret) || err.includes(secret)), 'CLI exposed a secret');
    assert.equal(signal, null);
    assert.equal(exit, code, 'CLI command failed');

    return { stdout: out, stderr: err, json: () => JSON.parse(out) };
  }

  return { run, store, home, directory, env };
}
