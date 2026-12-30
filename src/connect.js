import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { launch, subscriptionEnvironment } from './launch.js';
import { benchmarks, modelDescription, modelDetails } from './model-description.js';
import { codexCli } from './providers/codex.js';

const exec = promisify(execFile);
const create = { flag: 'wx', mode: 0o600 };

function codexSettings(url, model, authenticated) {
  return [
    'model_provider = "gezellig"',
    ...(model ? ['model = ' + JSON.stringify(model)] : []),
    'model_providers.gezellig.name = "Gezellig"',
    'model_providers.gezellig.base_url = ' + JSON.stringify(url),
    'model_providers.gezellig.wire_api = "responses"',
    'model_providers.gezellig.request_max_retries = 0',
    'model_providers.gezellig.stream_max_retries = 0',
    'model_providers.gezellig.http_headers = { "x-gezellig-client" = "codex" }',
    ...(authenticated ? ['model_providers.gezellig.env_key = "GEZELLIG_TOKEN"'] : [])
  ];
}

function claudeSettings(url, model, token) {
  return {
    ANTHROPIC_BASE_URL: url.slice(0, -3),
    ANTHROPIC_AUTH_TOKEN: token,
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model
  };
}

function grokSettings(url, model, authenticated, catalog) {
  // Grok Build selects its custom endpoint from the on-disk model table.
  const selected = JSON.stringify(model);
  const settings = [
    '[models]',
    'default = ' + selected,
    'session_summary = ' + selected,
    'prompt_suggestion = ' + selected,
    'image_description = ' + selected,
    'web_search = ' + selected
  ];
  if (catalog) settings.push('allowed_models = ' + JSON.stringify(catalog));
  for (const id of catalog ?? [model]) {
    settings.push(
      '',
      '[model.' + JSON.stringify(id) + ']',
      'model = ' + JSON.stringify(id),
      'base_url = ' + JSON.stringify(url),
      authenticated ? 'env_key = "GEZELLIG_TOKEN"' : 'api_key = "not-used"'
    );
  }

  return settings.join('\n') + '\n';
}

/** Generate editor settings without including a gateway or provider secret. */
export function snippets(url, model, authenticated, catalog) {
  const key = authenticated ? '"$GEZELLIG_TOKEN"' : 'not-used';
  const codex = codexSettings(url, model, authenticated).join('\n');
  const claude = claudeSettings(url, "'" + model + "'", key);

  return {
    codex: model.startsWith('openai/') ? null : codex,
    claude: Object.entries(claude)
      .map(([name, value]) => 'export ' + name + '=' + value)
      .join('\n'),
    grok: grokSettings(url, model, authenticated),
    openai:
      'export OPENAI_BASE_URL=' +
      url +
      '\nexport OPENAI_API_KEY=' +
      key +
      "\nexport OPENAI_MODEL='" +
      model +
      "'",
    opencode: JSON.stringify(
      {
        provider: {
          gezellig: {
            npm: '@ai-sdk/openai-compatible',
            name: 'Gezellig',
            options: { baseURL: url, apiKey: authenticated ? '{env:GEZELLIG_TOKEN}' : 'not-used' },
            models: Object.fromEntries((catalog ?? [model]).map(id => [id, { name: id }]))
          }
        },
        model: 'gezellig/' + model,
        ...(catalog ? { enabled_providers: ['gezellig'], small_model: 'gezellig/' + model } : {})
      },
      null,
      2
    )
  };
}

/** Build a Responses model catalog for the CLI or desktop app. */
export async function codexCatalog(catalog, env, descriptions, board) {
  const { stdout } = await exec(process.execPath, [codexCli(), 'debug', 'models', '--bundled'], {
    env: subscriptionEnvironment(env),
    timeout: 10000,
    maxBuffer: 8 * 1024 * 1024
  });
  // Select a Responses client that exposes ordinary function tools.
  const bundled = JSON.parse(stdout).models;
  const template = bundled.find(item => !item.tool_mode && !item.use_responses_lite);
  if (!template) throw new Error('The Codex catalog has no compatible Responses client.');
  const models = catalog.map(model => ({
    ...template,
    slug: model,
    display_name: model,
    description: modelDescription(
      modelDetails(
        model,
        descriptions.get(model)?.description || bundled.find(item => 'codex/' + item.slug === model)?.description,
        board,
        descriptions.get(model)?.account
      )
    ),
    visibility: 'list',
    supported_in_api: true,
    input_modalities: ['text'],
    supports_search_tool: false,
    additional_speed_tiers: [],
    service_tiers: [],
    availability_nux: null,
    upgrade: null,
    model_messages: null
  }));

  return JSON.stringify({ models }) + '\n';
}

/** Install a named profile without replacing existing Codex settings. */
export async function installCodex(profile, model, env, description, store) {
  const home = env.CODEX_HOME || join(homedir(), '.codex');
  const path = join(home, 'gezellig.config.toml');
  const catalog = join(home, 'gezellig.models.json');
  const board = await benchmarks([model], store, env);
  const metadata = await codexCatalog([model], env, new Map([[model, { description }]]), board);
  const settings = 'model_catalog_json = ' + JSON.stringify(catalog) + '\n' + profile + '\n';
  const conflict = 'Kept existing Codex files. Check ' + path + ' and ' + catalog + ' or use gezellig run codex.';
  await mkdir(home, { recursive: true, mode: 0o700 });
  try {
    await writeFile(catalog, metadata, create);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = await Promise.all([path, catalog].map(file => readFile(file, 'utf8').catch(() => null)));
    if (existing[0] !== settings || existing[1] !== metadata) throw new Error(conflict);

    return { path, catalog, created: false };
  }
  try {
    await writeFile(path, settings, create);
  } catch (error) {
    await unlink(catalog);
    if (error.code === 'EEXIST') throw new Error(conflict);
    throw error;
  }

  return { path, catalog, created: true };
}

/** Start a client with session-only settings. Pass its exit code back to the shell. */
export async function runClient({ client, model, modelFlag, catalog, descriptions, store, url, token, args, env, npmPackage }) {
  const environment = { ...env, GEZELLIG_TOKEN: token };
  for (const name of Object.keys(environment)) {
    if (/^(OPENAI_|CURSOR_|LITELLM_|CODEX_API_|ANTHROPIC_API_KEY)/.test(name)) delete environment[name];
  }
  let executable = client;
  let directory;
  const temporary = [];
  try {
    if (client === 'codex') {
      directory = await mkdtemp(join(tmpdir(), 'gezellig-client-'));
      const path = join(directory, 'models.json');
      const board = await benchmarks(catalog, store, env);
      await writeFile(path, await codexCatalog(catalog, env, descriptions, board), create);
      // The app server reads the model from config and ignores the TUI's --model option.
      const server = args.includes('app-server');
      const settings = [
        'model_catalog_json = ' + JSON.stringify(path),
        ...codexSettings(url, server ? model : undefined, true)
      ];
      const options = settings.flatMap(setting => ['-c', setting]);
      executable = process.execPath;
      if (!server && !modelFlag) options.push('--model', model);
      // A shared daemon can outlive the private endpoint and its token.
      if (!args.includes('--no-daemon')) options.unshift('--no-daemon');
      args = [codexCli(), ...options, ...args];
    } else if (client === 'claude') {
      for (const name of Object.keys(environment)) {
        if (/^CLAUDE_CODE_USE_(ANTHROPIC_AWS|ANTHROPIC_GOOGLE_CLOUD|BEDROCK|FOUNDRY|MANTLE|VERTEX)$/.test(name)) {
          delete environment[name];
        }
      }
      delete environment.CLAUDE_CODE_OAUTH_TOKEN;
      environment.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1';
      Object.assign(environment, claudeSettings(url, model, token));
    } else if (client === 'grok') {
      const home = resolve(env.GROK_HOME || join(env.HOME || homedir(), '.grok'));
      // Grok remembers its original home when it resumes a chat. Keep that
      // path stable and claim a separate config file for each open window.
      // Set the default here. Passing --model would override a saved choice.
      const settings = grokSettings(url, model, true, catalog);
      let profile;
      for (let slot = 1; ; slot++) {
        profile = join(home, 'gezellig', String(slot));
        await mkdir(profile, { recursive: true, mode: 0o700 });
        const path = join(profile, 'config.toml');
        try {
          await writeFile(path, settings, create);
        } catch (error) {
          if (error.code === 'EEXIST') continue;
          throw error;
        }
        temporary.push(path);
        break;
      }
      // Grok uses sessions for local history. Unified Grok also needs the
      // agent-host store so the model, session index and locks stay together.
      for (const folder of ['sessions', 'agent-host']) {
        const path = join(home, folder);
        const link = join(profile, folder);
        await mkdir(path, { recursive: true, mode: 0o700 }).catch(function unavailable(cause) {
          throw new Error('Cannot open Grok history at ' + path + '. Check GROK_HOME and directory permissions.', {
            cause
          });
        });
        try {
          await symlink(path, link, 'junction');
        } catch (error) {
          if (error.code === 'EEXIST' && (await realpath(link).catch(() => null)) === (await realpath(path))) {
            continue;
          }
          throw new Error('Cannot link Grok history to ' + path + '. Check the link at ' + link + '.', { cause: error });
        }
      }
      // Preserve enforced settings without carrying the user's login into the client.
      for (const file of ['managed_config.toml', 'requirements.toml']) {
        const path = join(profile, file);
        const source = join(home, file);
        try {
          await copyFile(source, path, constants.COPYFILE_EXCL);
        } catch (error) {
          if (error.code === 'ENOENT') continue;
          throw error;
        }
        temporary.push(path);
      }
      for (const name of Object.keys(environment)) {
        if (/^(XAI_|GROK_(AUTH|MODELS_|CODE_XAI_API|DEPLOYMENT_KEY|CLI_CHAT_PROXY|WEB_SEARCH_MODEL|XAI_API))/.test(name)) {
          delete environment[name];
        }
      }
      environment.GROK_HOME = profile;
      // The local catalog already has the selected models. Do not fetch a hosted catalog.
      environment.GROK_REMOTE_FETCH = '0';
    } else if (client === 'opencode') {
      environment.OPENCODE_CONFIG_CONTENT = snippets(url, model, true, catalog).opencode;
    } else throw new Error('Choose codex, claude, grok or opencode.');

    return await launch(executable, args, environment, npmPackage);
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
    // Release config.toml last so a new client can use the profile safely.
    for (const file of temporary.reverse()) await rm(file, { force: true });
  }
}
