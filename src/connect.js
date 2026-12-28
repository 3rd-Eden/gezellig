import { execFile } from 'node:child_process';
import { launch, subscriptionEnvironment } from './launch.js';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { codexCli } from './providers/codex.js';

const exec = promisify(execFile);
const create = { flag: 'wx', mode: 0o600 };

function codexSettings(url, model, authenticated) {
  return [
    'model_provider = "gezellig"',
    'model = ' + JSON.stringify(model),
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

/** Generate editor settings without including a gateway or provider secret. */
export function snippets(url, model, authenticated) {
  const key = authenticated ? '"$GEZELLIG_TOKEN"' : 'not-used';
  const codex = codexSettings(url, model, authenticated).join('\n');
  const claude = claudeSettings(url, "'" + model + "'", key);

  return {
    codex: model.startsWith('openai/') ? null : codex,
    claude: Object.entries(claude)
      .map(([name, value]) => 'export ' + name + '=' + value)
      .join('\n'),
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
            models: { [model]: { name: model } }
          }
        },
        model: 'gezellig/' + model
      },
      null,
      2
    )
  };
}

async function codexCatalog(model, env) {
  const { stdout } = await exec(process.execPath, [codexCli(), 'debug', 'models', '--bundled'], {
    env: subscriptionEnvironment(env),
    timeout: 10000,
    maxBuffer: 8 * 1024 * 1024
  });
  // Select a Responses client that exposes ordinary function tools.
  const template = JSON.parse(stdout).models.find(item => !item.tool_mode && !item.use_responses_lite);
  if (!template) throw new Error('The Codex catalog has no compatible Responses client.');
  const metadata = {
    ...template,
    slug: model,
    display_name: model,
    description: 'Local Gezellig gateway',
    visibility: 'list',
    supported_in_api: true,
    input_modalities: ['text'],
    supports_search_tool: false,
    additional_speed_tiers: [],
    service_tiers: [],
    availability_nux: null,
    upgrade: null,
    model_messages: null
  };

  return JSON.stringify({ models: [metadata] }) + '\n';
}

/** Install a named profile without replacing existing Codex settings. */
export async function installCodex(profile, model, env) {
  const home = env.CODEX_HOME || join(homedir(), '.codex');
  const path = join(home, 'gezellig.config.toml');
  const catalog = join(home, 'gezellig.models.json');
  const metadata = await codexCatalog(model, env);
  const settings = 'model_catalog_json = ' + JSON.stringify(catalog) + '\n' + profile + '\n';
  await mkdir(home, { recursive: true, mode: 0o700 });
  try {
    await writeFile(catalog, metadata, create);
    try {
      await writeFile(path, settings, create);
    } catch (error) {
      await unlink(catalog);
      throw error;
    }
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = await Promise.all([path, catalog].map(file => readFile(file, 'utf8').catch(() => null)));
    if (existing[0] !== settings || existing[1] !== metadata) {
      throw new Error(
        'Kept existing Codex files. Check ' + path + ' and ' + catalog + ' or use gezellig run codex.'
      );
    }

    return { path, catalog, created: false };
  }

  return { path, catalog, created: true };
}

/** Start a client with session-only settings. Pass its exit code back to the shell. */
export async function runClient({ client, model, url, token, args, env }) {
  const environment = { ...env, GEZELLIG_TOKEN: token };
  for (const name of Object.keys(environment)) {
    if (/^(OPENAI_|CURSOR_|LITELLM_|CODEX_API_|ANTHROPIC_API_KEY)/.test(name)) delete environment[name];
  }
  let executable = client;
  let directory;
  try {
    if (client === 'codex') {
      directory = await mkdtemp(join(tmpdir(), 'gezellig-client-'));
      const catalog = join(directory, 'models.json');
      await writeFile(catalog, await codexCatalog(model, env), create);
      const settings = [
        'model_catalog_json = ' + JSON.stringify(catalog),
        ...codexSettings(url, model, true)
      ];
      const options = settings.flatMap(setting => ['-c', setting]);
      executable = process.execPath;
      args = [codexCli(), ...options, ...args];
    } else if (client === 'claude') {
      delete environment.ANTHROPIC_API_KEY;
      Object.assign(environment, claudeSettings(url, model, token));
    } else if (client === 'opencode') {
      environment.OPENCODE_CONFIG_CONTENT = snippets(url, model, true).opencode;
    } else throw new Error('Choose codex, claude or opencode.');

    return await launch(executable, args, environment);
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
