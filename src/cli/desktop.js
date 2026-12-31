import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import semver from 'semver';
import { codexCatalog, snippets } from '../connect.js';
import { subscriptionEnvironment } from '../launch.js';
import { benchmarks, modelDescription, modelDetails } from '../model-description.js';
import { background } from './background.js';
import { claudeModelId } from './desktop-models.js';

const exec = promisify(execFile);

/** Locate a signed macOS app before starting a gateway or sharing a token. */
export async function desktopApp(client, env) {
  const codex = client === 'codex';
  const name = codex ? 'Codex' : 'Claude';
  if (process.platform !== 'darwin') throw new Error('Desktop launch requires macOS.');
  const override = env['GEZELLIG_' + client.toUpperCase() + '_APP'];
  const path =
    override ||
    ['/Applications', join(homedir(), 'Applications')]
      .map(directory => join(directory, name + '.app'))
      .find(existsSync);
  if (!path || !existsSync(path)) throw new Error('Install ' + name + '.app in Applications first.');
  const team = codex ? '2DC432GLL2' : 'Q6L2SF6YDW';
  const id = codex ? 'com.openai.codex' : 'com.anthropic.claudefordesktop';
  await exec('/usr/bin/codesign', [
    '--verify',
    '-R=anchor apple generic and identifier "' + id + '" and certificate leaf[subject.OU] = "' + team + '"',
    path
  ]);
  const plist = join(path, 'Contents', 'Info.plist');
  if (!codex) {
    const { stdout } = await exec('/usr/bin/plutil', [
      '-extract',
      'CFBundleShortVersionString',
      'raw',
      plist
    ]);
    // Claude needs inferenceCustomHeaders to request the correct profile's model catalog.
    if (semver.lt(stdout.trim(), '1.8089.0')) {
      throw new Error(
        'Update Claude Desktop to use third-party inference. Installed version: ' + stdout.trim()
      );
    }
  }
  const { stdout } = await exec('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', plist]);

  return join(path, 'Contents', 'MacOS', stdout.trim());
}

/** Give each selected model an isolated app profile and keep the gateway after launch. */
export async function launchDesktop({ client, models, descriptions, bundle, store, env, settings }) {
  const [model] = models;
  const { directory } = await store.status();
  const root = join(directory, 'desktop', client, encodeURIComponent(model));
  const codex = client === 'codex';
  const board = await benchmarks(models, store, env);
  const data = join(root, codex ? 'Codex' : 'Claude-3p');
  const args = ['--user-data-dir=' + data];
  const environment = subscriptionEnvironment(env, /^CODEX_/);
  const privateFile = { flag: 'wx', mode: 0o600 };
  const privateDirectory = { recursive: true, mode: 0o700 };
  await mkdir(data, privateDirectory);
  await background(store, 'serve', env, settings, async function open(url, token) {
    let update;
    if (codex) {
      const home = join(root, 'home');
      const catalog = join(home, 'models.json');
      await mkdir(home, privateDirectory);
      const path = join(home, 'config.toml');
      const settings = snippets(url, model, true).codex;
      const config = 'model_catalog_json = ' + JSON.stringify(catalog) + '\n' + settings + '\n';
      // Codex adds its own preferences and workspace trust settings to this file.
      if (existsSync(path)) {
        if (!(await readFile(path, 'utf8')).startsWith(config)) {
          throw new Error(
            'The Gezellig provider settings changed. Check ' + path + ' before launching Codex.'
          );
        }
      } else {
        await writeFile(path, config, privateFile);
      }
      update = { path: catalog, contents: await codexCatalog(models, env, descriptions, board) };
      Object.assign(environment, {
        CODEX_HOME: home,
        CODEX_ELECTRON_USER_DATA_PATH: data,
        CODEX_APP_SERVER_FORCE_CLI: '1',
        GEZELLIG_TOKEN: token
      });
      // A separate path argument can make Electron load the project's package.json as an app.
      args.push('--open-project=' + process.cwd());
    } else {
      const library = join(data, 'configLibrary');
      const metadata = join(library, '_meta.json');
      const existing = existsSync(metadata);
      const id = existing ? JSON.parse(await readFile(metadata, 'utf8')).appliedId : randomUUID();
      if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Check the active Claude profile in ' + metadata);
      const path = join(library, id + '.json');
      const origin = new URL(url).origin;
      const saved = existing
        ? JSON.parse(await readFile(path, 'utf8'))
        : {
            inferenceProvider: 'gateway',
            inferenceCredentialKind: 'static',
            inferenceGatewayBaseUrl: origin,
            inferenceGatewayApiKey: token
          };
      const first = saved.inferenceModels?.[0];
      const profile = saved.inferenceCustomHeaders?.['x-gezellig-profile'];
      if (
        saved.inferenceProvider !== 'gateway' ||
        saved.inferenceGatewayBaseUrl !== origin ||
        (existing && (first ? (first.name ?? first) !== claudeModelId(model) : profile !== id))
      ) {
        throw new Error('The Claude gateway or model changed. Check the Gezellig profile in ' + library);
      }
      // An explicit inferenceModels list disables discovery and drops the picker subtitles.
      const choices = models.map(function choice(name) {
        const { description, account } = descriptions.get(name) ?? {};

        return {
          id: claudeModelId(name),
          display_name: name,
          description: modelDescription(modelDetails(name, description, board, account))
        };
      });
      await store.set('claude-desktop:' + id, choices);
      delete saved.inferenceModels;
      saved.inferenceCustomHeaders = { ...saved.inferenceCustomHeaders, 'x-gezellig-profile': id };
      if (!existing) {
        await mkdir(library, privateDirectory);
        await writeFile(path, JSON.stringify(saved), privateFile);
        await writeFile(
          metadata,
          JSON.stringify({ appliedId: id, entries: [{ id, name: 'Gezellig' }] }),
          privateFile
        );
      } else if (first) {
        update = { path, contents: JSON.stringify(saved) };
      }
    }
    // An open app can read its profile while the launcher refreshes the model list.
    if (update) {
      const pending = update.path + '.' + randomUUID();
      try {
        await writeFile(pending, update.contents, privateFile);
        await rename(pending, update.path);
      } finally {
        await rm(pending, { force: true });
      }
    }
    const child = spawn(bundle, args, { cwd: data, env: environment, stdio: 'ignore', detached: true });
    await once(child, 'spawn');
    child.unref();
  });
}
