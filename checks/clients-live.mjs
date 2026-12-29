import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { workspace } from './workspace.mjs';

// These checks start real clients and spend allowance on the selected subscription.
const provider = process.argv[2] ?? 'codex';
if (process.argv.length > 3 || !['codex', 'grok'].includes(provider)) {
  throw new Error('Use npm run test:clients -- codex or npm run test:clients -- grok.');
}

const prompt =
  'Read build.txt in the current directory. Reply with only the exact code in that file. Do not edit files or use the network.';
const grokSession = randomUUID();
const grokOptions = [
  '--no-memory',
  '--no-subagents',
  '--disable-web-search',
  '--permission-mode',
  'dontAsk',
  '--tools',
  'read_file',
  '--allow',
  'read_file'
];
const clients = [
  [
    'codex',
    'responses',
    ['exec', '--ephemeral', '--ignore-user-config', '--sandbox', 'read-only', '--skip-git-repo-check', prompt]
  ],
  [
    'claude',
    'messages',
    [
      '-p',
      prompt,
      '--no-session-persistence',
      '--strict-mcp-config',
      '--permission-mode',
      'dontAsk',
      '--tools',
      'Read',
      '--allowedTools',
      'Read'
    ]
  ],
  ['grok', 'chat/completions', ['--session-id', grokSession, ...grokOptions, '-p', prompt]],
  ['opencode', 'chat/completions', ['--pure', 'run', prompt]]
];

test('Client tools on the ' + provider + ' subscription', async function verifyClients(t) {
  const { home, run, env: isolated } = await workspace(t);
  // Keep the harness home empty. Only its subscription provider needs a real sign-in.
  const env = {
    PATH: process.env.PATH,
    NO_COLOR: '1',
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'data'),
    XDG_CACHE_HOME: join(home, 'cache'),
    XDG_STATE_HOME: join(home, 'state'),
    npm_config_cache: process.env.npm_config_cache || join(homedir(), '.npm'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
    OPENCODE_DISABLE_AUTOUPDATE: 'true',
    OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_DISABLE_LSP_DOWNLOAD: 'true'
  };
  if (provider === 'codex') env.CODEX_HOME = process.env.CODEX_HOME || join(homedir(), '.codex');
  else {
    env.GROK_HOME = process.env.GROK_HOME || join(homedir(), '.grok');
    if (process.env.GROK_AUTH_PATH) env.GROK_AUTH_PATH = process.env.GROK_AUTH_PATH;
    await mkdir(isolated.CODEX_HOME);
  }

  const options = { env, timeout: 60000 };
  // Check every executable before spending allowance on the first prompt.
  const versions = await Promise.all(
    clients.map(async function version([client]) {
      const { stdout } = await run([client, '--version'], options).catch(function unavailable(error) {
        throw new Error('Cannot start ' + client + '. Check gezellig ' + client + ' --version.', {
          cause: error
        });
      });

      return stdout.trim();
    })
  );
  await run(['setup', provider], options);
  // One profile and one real allowance. Run the prompts in order and recheck usage each time.
  for (const [index, [client, endpoint, args]] of clients.entries()) {
    await t.test(client + ' reads a file', async function readProject(check) {
      const cwd = join(home, client + '-project');
      const file = join(cwd, 'build.txt');
      const code = 'GX-' + randomBytes(6).toString('hex');
      await mkdir(cwd);
      await writeFile(file, code + '\n');

      const report = (await run(['usage', '--json'], options)).json();
      const [account] = report.providers;
      assert.deepEqual(
        report.providers.map(item => item.name),
        [provider]
      );
      assert.equal(account.billing, 'subscription');
      assert.ok(account.configured && account.available && account.tools);
      assert.ok(report.next.tools?.startsWith(provider + '/'));
      assert.deepEqual(report.route, [report.next.tools]);

      const session = {
        cwd,
        env: { ...env, DEBUG: 'gezellig:server' },
        timeout: 180000
      };
      const profile = join(home, provider === 'grok' ? 'Grok profile' : '.grok');
      const config = join(profile, 'config.toml');
      const preferences = '[cli]\nauto_update = false\n';
      if (client === 'grok') {
        // The provider can use the real login. Keep the test chat out of that profile.
        if (provider === 'grok') {
          session.env.GROK_AUTH_PATH ??= join(env.GROK_HOME, 'auth.json');
          session.env.GROK_HOME = profile;
        }
        await mkdir(profile, { recursive: true });
        await writeFile(config, preferences, { flag: 'wx' });
      }
      const pin = client === 'grok' ? ['--model', report.next.tools] : [];
      const { stdout, stderr } = await run([client, ...pin, ...args], session);
      const trace = stdout + '\n' + stderr;
      const target = 'gezellig:server: selected ' + report.next.tools + ' for /v1/' + endpoint;
      assert.ok(trace.includes(target + ' (subscription, new turn)'), 'Missing initial gateway request');
      assert.ok(
        trace.includes(target + ' (subscription, tool result)'),
        'Missing tool result on the same route'
      );
      // A client may cancel a background request for a session title when it exits.
      const errors = trace.match(/gezellig:server: failed POST \S+ (?!499)\d+/g);
      assert.equal(errors, null);
      assert.ok(stdout.includes(code), 'The client did not return the code from the project');
      assert.equal(await readFile(file, 'utf8'), code + '\n');
      if (client === 'grok') {
        await unlink(file);
        const local = {
          cwd,
          env: { PATH: env.PATH, GROK_HOME: profile, GEZELLIG_STORAGE_DIR: join(home, 'empty') }
        };
        const history = await run(['grok', 'sessions', 'list'], local);
        assert.ok(history.stdout.includes(grokSession), 'Grok lost the session when the gateway closed');
        const recall = 'Repeat the code from your previous reply. Do not use any tools.';
        const resumed = await run(['grok', '--resume', grokSession, ...grokOptions, '-p', recall], session);
        assert.ok(resumed.stdout.includes(code), 'Grok did not restore the conversation');
        assert.ok((resumed.stdout + resumed.stderr).includes(target + ' (subscription, new turn)'));
        const usage = (await run(['grok', 'usage', grokSession], local)).json();
        assert.equal(usage.sessionId, grokSession);
        assert.deepEqual(
          usage.turns.map(turn => turn.primaryModelId),
          [report.next.tools, report.next.tools]
        );
        assert.equal(await readFile(config, 'utf8'), preferences);
        const folders = join(profile, 'gezellig');
        for (const name of await readdir(folders)) {
          await assert.rejects(stat(join(folders, name, 'config.toml')), { code: 'ENOENT' });
        }
        check.diagnostic('Grok resumed ' + grokSession + ' on a new gateway after the file was removed');
      }
      assert.ok(!(await readdir(home)).some(name => name.startsWith('gezellig-client-')));

      check.diagnostic(versions[index] + ' → ' + target + ' (subscription, tool result) → ' + code);
    });
  }
});
