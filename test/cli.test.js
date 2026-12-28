import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Storage } from 'cli-storage';
import { main, nodeVersionOk } from '../src/bin.js';
import { HOSTS_BEGIN, hostsBlock } from '../src/hosts.js';
import { createCursor } from '../src/providers/cursor.js';
import { createServer } from '../src/server.js';
import { capture, fakeSdk, memoryStore, textSend } from './fake-sdk.js';

function io(extra = {}) {
  const stdout = capture();
  const stderr = capture();
  return {
    stdout,
    stderr,
    env: { CURSOR_API_KEY: 'test-key' },
    store: memoryStore({ apiKey: 'test-key' }),
    sdk: fakeSdk({ onSend: textSend('Hello') }),
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    ...extra,
    stdoutRef: stdout,
    stderrRef: stderr
  };
}

test('node 22.13 is the minimum', () => {
  assert.equal(nodeVersionOk('22.13.0'), true);
  assert.equal(nodeVersionOk('22.13.1'), true);
  assert.equal(nodeVersionOk('22.12.9'), false);
  assert.equal(nodeVersionOk('24.9.0'), true);
  assert.equal(nodeVersionOk('21.99.0'), false);
});

test('help colors a tty and stays plain on a pipe', async () => {
  const tty = io();
  tty.stdout.isTTY = true;
  assert.equal(await main(['node', 'gezellig', '--help'], tty), 0);
  const colored = tty.stdoutRef.text();
  assert.equal(colored.includes('aNm'), false);
  const bytes = Buffer.from(colored, 'utf8').toString('hex').replace(/(..)/g, '$1 ').trim();
  assert.equal(bytes.includes('1b 5b 33 38 3b 35 3b 4e 61 4e 6d'), false);
  assert.match(colored, /\u001b\[38;5;\d+m/);

  const pipe = io();
  assert.equal(pipe.stdout.isTTY, false);
  assert.equal(await main(['node', 'gezellig', '--help'], pipe), 0);
  const plain = pipe.stdoutRef.text();
  assert.equal(plain.includes('\u001b'), false);
  assert.equal(plain.includes('aNm'), false);
  assert.match(plain, /serve\s+Listen on http:\/\/gezellig\.localhost:8787\/v1/);
});

test('help, connect, and hosts do not write config', async () => {
  const helpIo = io();
  assert.equal(await main(['node', 'gezellig', '--help'], helpIo), 0);
  assert.match(helpIo.stdoutRef.text(), /serve\s+Listen on http:\/\/gezellig\.localhost:8787\/v1/);
  assert.match(helpIo.stdoutRef.text(), /http:\/\/gezellig\.localhost:8787\/v1/);
  assert.match(helpIo.stdoutRef.text(), /Save a Cursor API key/);
  assert.equal(helpIo.stdoutRef.text().includes('CURSOR_API_KEY'), false);

  const short = io();
  assert.equal(await main(['node', 'gezellig', 'serve', '-h'], short), 0);
  assert.match(short.stdoutRef.text(), /Listen on http:\/\/gezellig\.localhost:8787\/v1/);

  const cursorHelp = io();
  assert.equal(await main(['node', 'gezellig', 'cursor', '-h'], cursorHelp), 0);
  assert.match(cursorHelp.stdoutRef.text(), /gezellig cursor key --stdin/);
  assert.equal(cursorHelp.stdoutRef.text().includes('CURSOR_API_KEY'), false);

  const unknown = io();
  assert.equal(await main(['node', 'gezellig', 'nope'], unknown), 1);
  assert.match(unknown.stderrRef.text(), /Unknown command/);

  const connect = io();
  assert.equal(await main(['node', 'gezellig', 'connect'], connect), 0);
  const text = connect.stdoutRef.text();
  assert.match(text, /http:\/\/gezellig\.localhost:8787\/v1/);
  assert.match(text, /base_url = "http:\/\/gezellig\.localhost:8787\/v1"/);
  assert.match(text, /ANTHROPIC_BASE_URL=http:\/\/gezellig\.localhost:8787/);
  assert.match(text, /OPENAI_BASE_URL=http:\/\/gezellig\.localhost:8787\/v1/);
  assert.match(text, /not written/);
  assert.equal(text.includes('CURSOR_API_KEY'), false);

  const hosts = io();
  assert.equal(await main(['node', 'gezellig', 'hosts'], hosts), 0);
  assert.equal(hosts.stdoutRef.text(), hostsBlock());
});

test('invalid option values stay out of CLI errors', async function rejectOptionValue() {
  const stdout = capture();
  const stderr = capture();
  const code = await main(['node', 'gezellig', 'usage', '--json=private-value'], { stdout, stderr, env: {} });
  assert.equal(code, 1);
  assert.match(stderr.text(), /Unknown option/);
  assert.equal((stdout.text() + stderr.text()).includes('private-value'), false);
});

test('cursor key stores stdin and does not echo it', async () => {
  const saved = [];
  const store = {
    async set(key, value) {
      saved.push({ key, value });
    }
  };
  const stdout = capture();
  const stderr = capture();
  const code = await main(['node', 'gezellig', 'cursor', 'key'], {
    store,
    stdin: 'sekret\n',
    stdout,
    stderr,
    env: {}
  });
  assert.equal(code, 0);
  assert.deepEqual(saved, [{ key: 'cursor', value: { apiKey: 'sekret' } }]);
  assert.equal(stdout.text().includes('sekret'), false);
  assert.equal(stderr.text().includes('sekret'), false);

  const empty = capture();
  const emptyErr = capture();
  const rejected = await main(['node', 'gezellig', 'cursor', 'key'], {
    store,
    stdin: '   ',
    stdout: empty,
    stderr: emptyErr,
    env: {}
  });
  assert.equal(rejected, 1);
  assert.match(emptyErr.text(), /empty/);
});

test('gezellig cursor key configures doctor, serve, and the provider', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gezellig-cli-storage-'));
  const secret = 'stored-secret';
  try {
    const store = new Storage({ namespace: 'gezellig', directory, backend: 'file' });
    const stdout = capture();
    const stderr = capture();
    const code = await main(['node', 'gezellig', 'cursor', 'key'], {
      store,
      stdin: `${secret}\n`,
      stdout,
      stderr,
      env: {}
    });
    assert.equal(code, 0);
    assert.equal(stdout.text().includes(secret), false);
    assert.equal(stderr.text().includes(secret), false);

    const again = new Storage({ namespace: 'gezellig', directory, backend: 'file' });
    assert.deepEqual(await again.get('cursor'), { apiKey: secret });
    assert.equal((await again.status('cursor')).exists, true);

    const doctorSdk = fakeSdk({ onSend: textSend('Hello') });
    const doctor = io({ env: {}, store: again, sdk: doctorSdk });
    const doctorCode = await main(['node', 'gezellig', 'doctor'], doctor);
    assert.equal(doctorCode, nodeVersionOk() ? 0 : 1);
    const doctorText = doctor.stdoutRef.text();
    assert.match(doctorText, /cursor key stored/);
    assert.match(doctorText, /cursor\s+ok\s+1 model/);
    assert.equal(doctorText.includes(secret), false);
    assert.equal(doctorText.includes('CURSOR_API_KEY'), false);
    assert.equal(doctorSdk.listed[0].apiKey, secret);

    const modelsSdk = fakeSdk();
    const models = io({ env: {}, store: again, sdk: modelsSdk });
    assert.equal(await main(['node', 'gezellig', 'models'], models), 0);
    assert.equal(modelsSdk.listed[0].apiKey, secret);

    const providerSdk = fakeSdk({ onSend: textSend('Hello') });
    const cursor = createCursor({ sdk: providerSdk, store: again, env: {} });
    const catalog = await cursor.list([]);
    assert.equal(catalog[0].id, 'cursor/composer-2.5');
    assert.equal(providerSdk.listed[0].apiKey, secret);
    const events = [];
    for await (const event of await cursor.infer({
      model: 'composer-2.5',
      messages: [{ role: 'user', content: 'Hi' }]
    }))
      events.push(event);
    assert.equal(events.at(-1).finish_reason, 'stop');
    assert.equal(providerSdk.created[0].apiKey, secret);
    await cursor.dispose();

    const gatewaySdk = fakeSdk({ onSend: textSend('Hello') });
    const app = createServer({ sdk: gatewaySdk, store: again, env: {} });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { host: 'gezellig.localhost' },
        payload: { model: 'cursor/composer-2.5', messages: [{ role: 'user', content: 'Hi' }] }
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().choices[0].message.content, 'Hello');
      assert.equal(gatewaySdk.created[0].apiKey, secret);
    } finally {
      await app.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('doctor points at gezellig cursor key when the record is missing', async () => {
  const doctor = io({
    env: {},
    store: memoryStore(),
    providers: [createCursor({ sdk: fakeSdk(), env: {}, store: memoryStore() })]
  });
  const code = await main(['node', 'gezellig', 'doctor'], doctor);
  assert.equal(code, 1);
  const text = doctor.stdoutRef.text();
  assert.match(text, /Run gezellig cursor key/);
  assert.match(text, /cursor\s+fail/);
  assert.equal(text.includes('CURSOR_API_KEY'), false);
});

test('readme documents gezellig cursor key', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /gezellig cursor key/);
  assert.match(readme, /cli-storage/);
  assert.equal(readme.includes('CURSOR_API_KEY'), false);
});

test('hosts --remove edits only the marked block', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gezellig-cli-hosts-'));
  const hostsPath = join(dir, 'hosts');
  await writeFile(hostsPath, `127.0.0.1 localhost\n${hostsBlock()}`);
  const stdout = capture();
  const stderr = capture();
  const code = await main(['node', 'gezellig', 'hosts', '--remove'], {
    stdout,
    stderr,
    env: {},
    hosts: { hostsPath }
  });
  assert.equal(code, 0);
  const text = await readFile(hostsPath, 'utf8');
  assert.equal(text.includes(HOSTS_BEGIN), false);
  assert.equal(text.includes('127.0.0.1 localhost'), true);
  assert.match(stdout.text(), /Removed/);
});

test('doctor and models use the injected sdk', async () => {
  const doctor = io();
  const code = await main(['node', 'gezellig', 'doctor'], doctor);
  assert.equal(code, nodeVersionOk() ? 0 : 1);
  assert.match(doctor.stdoutRef.text(), /hostname\s+ok/);
  assert.match(doctor.stdoutRef.text(), /cursor\s+ok\s+1 model/);
  assert.equal(doctor.stdoutRef.text().includes('test-key'), false);

  const models = io();
  assert.equal(await main(['node', 'gezellig', 'models'], models), 0);
  assert.match(models.stdoutRef.text(), /^cursor\/composer-2\.5\n/);
  assert.doesNotMatch(models.stdoutRef.text(), /retail\/pepper-1/);

  const broken = io({
    lookup: async () => {
      const error = new Error('getaddrinfo ENOTFOUND');
      error.code = 'ENOTFOUND';
      throw error;
    },
    hosts: { hostsPath: '/tmp/gezellig-does-not-need-to-exist' }
  });
  const fallback = await main(['node', 'gezellig', 'doctor'], broken);
  assert.equal(fallback, 0);
  assert.match(broken.stdoutRef.text(), /hostname\s+ok.*127\.0\.0\.1:8787/);
});

test('an argument is stored without reading stdin', async () => {
  let pulled = false;
  const stdin = {
    isTTY: false,
    async *[Symbol.asyncIterator]() {
      pulled = true;
      yield 'from-stdin';
    }
  };
  const saved = [];
  const stdout = capture();
  const stderr = capture();
  const code = await main(['node', 'gezellig', 'cursor', 'key', 'from-argv'], {
    stdin,
    stdout,
    stderr,
    env: {},
    store: {
      async set(key, value) {
        saved.push({ key, value });
      }
    }
  });
  assert.equal(code, 0);
  assert.equal(pulled, false);
  assert.deepEqual(saved, [{ key: 'cursor', value: { apiKey: 'from-argv' } }]);
  assert.equal(stdout.text().includes('from-argv'), false);
  assert.equal(stderr.text().includes('from-argv'), false);
});

test('omitting the key on a terminal prints usage and does not read stdin', async () => {
  let pulled = false;
  const stdin = {
    isTTY: true,
    async *[Symbol.asyncIterator]() {
      pulled = true;
      yield 'typed-secret';
    }
  };
  const stderr = capture();
  const code = await main(['node', 'gezellig', 'cursor', 'key'], {
    stdin,
    stdout: capture(),
    stderr,
    env: {},
    store: {
      async set() {
        throw new Error('should not store');
      }
    }
  });
  assert.equal(code, 1);
  assert.equal(pulled, false);
  assert.match(stderr.text(), /Usage: gezellig cursor key or gezellig cursor key --stdin/);
  assert.equal(stderr.text().includes('typed-secret'), false);
});

test('key commands come only from registered providers', async () => {
  const hidden = io({ providers: [], env: {}, store: memoryStore() });
  assert.equal(await main(['node', 'gezellig', '--help'], hidden), 0);
  assert.equal(/gezellig cursor key/.test(hidden.stdoutRef.text()), false);
  assert.equal(/Save a Cursor API key/.test(hidden.stdoutRef.text()), false);

  const rejected = io({ providers: [], env: {}, store: memoryStore() });
  assert.equal(await main(['node', 'gezellig', 'cursor', 'key', 'secret'], rejected), 1);
  assert.match(rejected.stderrRef.text(), /Unknown command: cursor/);

  const saved = [];
  const stdout = capture();
  const stderr = capture();
  const code = await main(['node', 'gezellig', 'acme', 'key', 'sekret'], {
    providers: [{ name: 'acme', label: 'Acme', acceptsKey: true }],
    store: {
      async set(key, value) {
        saved.push({ key, value });
      }
    },
    stdout,
    stderr,
    env: {}
  });
  assert.equal(code, 0);
  assert.deepEqual(saved, [{ key: 'acme', value: { apiKey: 'sekret' } }]);
  assert.equal(stdout.text().includes('sekret'), false);
  assert.equal(stderr.text().includes('sekret'), false);

  const acmeHelp = io({
    providers: [{ name: 'acme', label: 'Acme', acceptsKey: true }],
    env: {},
    store: memoryStore()
  });
  assert.equal(await main(['node', 'gezellig', '--help'], acmeHelp), 0);
  assert.match(acmeHelp.stdoutRef.text(), /Save the Acme API key/);
  assert.equal(/gezellig cursor key/.test(acmeHelp.stdoutRef.text()), false);
  assert.equal(await main(['node', 'gezellig', 'acme', '-h'], acmeHelp), 0);
  assert.match(acmeHelp.stdoutRef.text(), /gezellig acme key --stdin/);

  const plain = io({
    providers: [{ name: 'plain', label: 'Plain', acceptsKey: false }],
    env: {},
    store: memoryStore()
  });
  assert.equal(await main(['node', 'gezellig', '--help'], plain), 0);
  assert.equal(/Save the Plain API key/.test(plain.stdoutRef.text()), false);
  assert.equal(await main(['node', 'gezellig', 'plain', 'key', 'x'], plain), 1);
  assert.match(plain.stderrRef.text(), /Unknown command: plain/);
});

test('gezellig cursor key <secret> stores the argument and exits', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gezellig-key-argv-'));
  const secret = 'argv-secret-0042';
  try {
    const saved = await runBin(['cursor', 'key', secret], directory);
    assert.equal(saved.code, 0);
    assert.equal(saved.stdout.includes(secret), false);
    assert.equal(saved.stderr.includes(secret), false);
    assert.match(saved.stdout, /Saved the Cursor API key/);
    const store = new Storage({ namespace: 'gezellig', directory, backend: 'file' });
    assert.deepEqual(await store.get('cursor'), { apiKey: secret });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('omitting the key argument does not hang', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gezellig-key-omit-'));
  try {
    const omitted = await runBin(['cursor', 'key'], directory);
    assert.equal(omitted.code, 1);
    assert.match(omitted.stderr, /Usage: gezellig cursor key or gezellig cursor key --stdin/);
    const store = new Storage({ namespace: 'gezellig', directory, backend: 'file' });
    assert.equal(await store.get('cursor'), undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const binPath = fileURLToPath(new URL('../src/bin.js', import.meta.url));

function runBin(args, directory) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.CURSOR_API_KEY;
    env.GEZELLIG_STORAGE_DIR = directory;
    const child = spawn(process.execPath, [binPath, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`hung: gezellig ${args.join(' ')}`));
    }, 3000);
    child.stdin?.on('error', () => {});
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', code => {
      clearTimeout(timer);
      child.stdin?.destroy();
      resolve({ code, stdout, stderr });
    });
  });
}
