#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Storage } from 'cli-storage';
import semver from 'semver';
import {
  baseCommands, clientCommands, commandTable, providerCommand, providerLabel, renderHelp
} from './cli/help.js';
import { background } from './cli/background.js';
import { launchSession } from './cli/clients.js';
import pkg from '../package.json' with { type: 'json' };
import { HOSTNAME, PORT, PUBLIC_URL } from './constants.js';
import { installCodex, snippets } from './connect.js';
import { hostnameStatus, hostsBlock, removeHostsBlock } from './hosts.js';
import { modelDescription } from './model-description.js';
import { configureRoute, showUsage } from './cli/routing.js';
import { verifyAccounts } from './cli/live.js';
import { supportsClientTools } from './providers/interface.js';
import { AUTO, changeSelection, defaultProviders, selection } from './providers/registry.js';
import { createServer, listen, splitModel } from './server.js';

const options = {
  help: { type: 'boolean', short: 'h' },
  remove: { type: 'boolean', short: 'r' },
  json: { type: 'boolean', short: 'j' },
  stdin: { type: 'boolean' },
  background: { type: 'boolean' },
  install: { type: 'boolean' },
  live: { type: 'boolean' },
  version: { type: 'boolean', short: 'v' }
};
/** Compare the runtime version with the minimum Node.js version. */
export function nodeVersionOk(version = process.versions.node, minimum = pkg.engines.node) {
  return semver.satisfies(version, semver.valid(minimum) ? '>=' + minimum : minimum);
}

/** Run one CLI operation. Return its process exit code. */
export async function main(argv = process.argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const env = io.env || process.env;
  const cli = env.npm_lifecycle_event === 'npx' ? 'npx gezellig' : 'gezellig';
  const writeOut = text => writeLine(stdout, text);
  const writeErr = text => writeLine(stderr, text);
  const input = argv.slice(2).map(String);
  const shortcut =
    Object.hasOwn(clientCommands, input[0]) &&
    !(['codex', 'grok'].includes(input[0]) && input[1] === 'login') &&
    !(input.length === 2 && ['--help', '-h'].includes(input[1]));
  const desktop = shortcut && ['codex', 'claude'].includes(input[0]) && input[1] === '--desktop';
  let forwarded = [];
  if (shortcut) {
    forwarded = input.splice(1);
    if (desktop) {
      forwarded.shift();
      if (forwarded.length === 1 && ['--help', '-h'].includes(forwarded[0])) {
        writeOut(renderHelp(stdout, input[0], clientCommands, cli));

        return 0;
      }
      if (forwarded.length && (forwarded.length !== 2 || forwarded[0] !== '--model' || !splitModel(forwarded[1]))) {
        writeErr(`Usage: ${cli} ${input[0]} --desktop [--model provider/model]`);

        return 1;
      }
    } else if (forwarded[0] === '--') forwarded.shift();
    input.unshift('run');
  } else if (input[0] === 'run' && input.includes('--')) {
    forwarded = input.splice(input.indexOf('--')).slice(1);
  }

  let parsed;
  let positionals;
  try {
    ({ values: parsed, positionals } = parseArgs({ args: input, options, allowPositionals: true }));
  } catch {
    writeErr(`Unknown option. Run ${cli} --help. Use -- before a value that starts with a dash.`);

    return 1;
  }
  const [command, ...args] = positionals;
  const hostsOptions = { ...io.hosts, lookup: io.lookup };
  const output = (value, text) => writeOut(parsed.json ? JSON.stringify(value, null, 2) : text);
  if (parsed.version) {
    writeOut(pkg.version);

    return 0;
  }
  if (
    (parsed.background && command !== 'serve') ||
    (parsed.remove && command !== 'hosts') ||
    (parsed.install && command !== 'connect') ||
    (parsed.json && !baseCommands[command]?.flags?.['--json']) ||
    (parsed.live && command !== 'doctor') ||
    (!parsed.live && command === 'doctor' && args.length) ||
    (args.length && ['providers', 'models', 'usage', 'hosts', 'serve', 'stop', 'status'].includes(command))
  ) {
    writeErr(`Invalid arguments. Run ${cli} help ${command || ''}.`);

    return 1;
  }
  if (command === 'hosts' && !parsed.help && !parsed.stdin) {
    if (!parsed.remove) {
      writeOut(hostsBlock());

      return 0;
    }
    const result = await removeHostsBlock(hostsOptions);
    if (!result.ok) {
      writeErr(`Could not update ${hostsOptions.hostsPath || '/etc/hosts'}.`);

      return 1;
    }
    writeOut(result.removed ? 'Removed the gezellig hosts block.' : 'No gezellig hosts block was present.');

    return 0;
  }

  const directory = [io.directory, env.GEZELLIG_STORAGE_DIR]
    .find(value => typeof value === 'string' && value.trim())
    ?.trim();
  const backend =
    [io.backend, env.GEZELLIG_STORAGE_BACKEND]
      .find(value => typeof value === 'string' && value.trim())
      ?.trim() || 'file';
  const store =
    io.store ||
    new Storage(directory ? { namespace: 'gezellig', directory, backend } : { namespace: 'gezellig' });
  const providers =
    io.providers ??
    defaultProviders({
      env,
      store,
      sdk: io.sdk,
      fetch: io.fetch,
      parkTimeoutMs: io.parkTimeoutMs,
      scratchDir: io.scratchDir
    });
  // Desktop clients and first-use shortcuts never get a key-based fallback.
  const firstUse = shortcut && (await store.get('route')) == null;
  const registered = firstUse || desktop ? providers.filter(item => item.billing === 'subscription') : providers;
  const defaults = [];
  for (const provider of registered) {
    if (
      firstUse ||
      io.providers ||
      provider.legacy ||
      (provider.acceptsKey && (await store.status?.(provider.name))?.exists)
    ) {
      defaults.push(provider.name);
    }
  }
  const enabled = await selection(store, registered, defaults);
  const configurable = registered.filter(item => item.acceptsKey || item.login);
  const commands = commandTable(configurable.filter(provider => enabled.includes(provider)));
  const specific = command === 'help' ? args[0] : command;
  const provider = configurable.find(item => item.name === specific);
  if (provider && !enabled.includes(provider) && !parsed.help && command !== 'help') {
    if (!provider.acceptsKey || Array.isArray(await store.get?.('enabled'))) {
      writeErr(`Run ${cli} enable ${provider.name} first.`);

      return 1;
    }
    // Existing installations can still start with "<provider> key".
    commands[provider.name] = providerCommand(provider);
  }
  if (parsed.help || command === 'help' || !command) {
    const helpProvider = registered.find(item => item.name === specific);
    const helpCommands = helpProvider ? commandTable(registered) : commands;
    if (specific && !Object.hasOwn(helpCommands, specific)) {
      writeErr(`Unknown command: ${specific}`);

      return 1;
    }
    if (helpProvider && !enabled.includes(helpProvider) && !Object.hasOwn(baseCommands, helpProvider.name)) {
      const help = helpCommands[helpProvider.name];
      helpCommands[helpProvider.name] = {
        ...help,
        description: [`Run gezellig enable ${helpProvider.name} before using it.`, ...help.description]
      };
    }
    writeOut(renderHelp(stdout, specific, helpCommands, cli));
    if (!specific)
      writeOut(
        `\nAvailable providers: ${registered.map(item => item.name).join(', ')}\nStart with ${cli} codex, ${cli} claude, ${cli} grok or ${cli} opencode.`
      );

    return command || parsed.help ? 0 : 1;
  }
  if (!Object.hasOwn(commands, command)) {
    writeErr(`Unknown command: ${command}. Run ${cli} --help.`);

    return 1;
  }
  if (parsed.stdin) {
    if (
      provider
        ? !provider.acceptsKey ||
          !(args[0] === 'key' || (provider.command && ['budget', 'after-codex'].includes(args[0])))
        : command !== 'ask' || args.length !== 1
    ) {
      writeErr(`Use --stdin with a provider key or ${cli} ask <provider/model>.`);

      return 1;
    }
    io = { ...io, stdin: io.stdin ?? process.stdin };
  }
  if (parsed.background || command === 'status' || command === 'stop') {
    const state = await background(store, command, env);
    const message = command === 'stop' ? 'Stopped the background gateway.' : state.url;
    output(state, state.running ? message : 'No background gateway is running.');

    return 0;
  }
  if (provider) {
    const readInput = async () =>
      io.stdin == null || io.stdin.isTTY ? undefined : typeof io.stdin === 'string' ? io.stdin : await text(io.stdin);
    if (provider.name !== 'openai' && (positionals.length > 3 || (parsed.stdin && positionals.length > 2))) {
      writeErr('Supply one value or use --stdin.');

      return 1;
    }
    let key;
    if (provider.acceptsKey && args[0] === 'key' && provider.name !== 'openai') {
      const stdin = io.stdin;
      if (positionals.length > 2) key = positionals[2];
      else if (stdin != null && !stdin.isTTY) key = await readInput();
      else if (!parsed.stdin && (stdin ?? process.stdin).isTTY && stdout.isTTY) {
        const { password, isCancel } = await import('@clack/prompts');
        key = await password({ message: `${providerLabel(provider)} API key`, input: stdin ?? process.stdin, output: stdout });
        if (isCancel(key)) {
          writeErr('Canceled. The saved key is unchanged.');

          return 1;
        }
      }
    }
    if (provider.command) {
      return provider.command({
        store, positionals, key, io, stdout, writeOut, writeErr, env,
        readKey: provider.name === 'openai' && parsed.stdin ? readInput : undefined,
        interactive: !parsed.stdin && (io.stdin ?? process.stdin).isTTY && stdout.isTTY
      });
    }
    if (provider.login && args[0] === 'login' && args.length === 1) {
      if (!provider.acceptsKey) {
        const code = await provider.login();
        if (code === 0) writeOut(`Run ${cli} setup ${provider.name} to check the account.`);

        return code;
      }
      writeOut('Sign in to create an expiring API key. Provider API charges can apply.');
      await provider.login();
      writeOut('Saved the ' + provider.label + ' API key.');

      return 0;
    }
    if (!provider.acceptsKey && !provider.command) {
      writeErr(`Usage: ${cli} ${provider.name} login`);

      return 1;
    }

    const label = providerLabel(provider);
    const usage = `Usage: ${cli} ${provider.name} key or ${cli} ${provider.name} key --stdin`;
    if (positionals[1] !== 'key') {
      writeErr(usage);
      writeOut(renderHelp(stdout, provider.name, commands, cli));

      return 1;
    }
    if (key == null) {
      writeErr(usage);

      return 1;
    }
    const apiKey = String(key).trim();
    if (!apiKey) {
      writeErr(`${label} API key is empty.`);

      return 1;
    }
    await store.set(provider.name, { apiKey });
    writeOut(`Saved the ${label} API key.`);

    return 0;
  }
  if (command === 'forget') {
    const keys = registered.flatMap(item => item.acceptsKey ? [item.name] : []);
    if (args.length !== 1 || !keys.includes(args[0])) {
      writeErr(
        `Choose one provider with saved settings. Use ${cli} forget ${keys.join(` or ${cli} forget `)}.`
      );

      return 1;
    }
    const removed = await store.delete(args[0]);
    writeOut(
      removed ? 'Removed the saved ' + args[0] + ' settings.' : 'No saved settings for ' + args[0] + '.'
    );
    writeOut('Environment variables and provider sign-ins are unchanged.');

    return 0;
  }
  if (command === 'enable' || command === 'disable') {
    const unknown = args.find(name => !registered.some(item => item.name === name));
    if (!args.length || unknown) {
      writeErr(
        `Usage: ${cli} ${command} <provider> [provider...]\nChoose from ${registered.map(item => item.name).join(', ')}.`
      );

      return 1;
    }
    await changeSelection(store, defaults, args, command === 'enable');
    writeOut(`${command === 'enable' ? 'Enabled' : 'Disabled'} ${[...new Set(args)].join(', ')}.`);
    if (command === 'enable') {
      for (const item of registered.filter(item => args.includes(item.name))) {
        if (item.setup) writeOut(item.setup.replaceAll('gezellig ', `${cli} `));
      }
      writeOut(`Run ${cli} doctor to check the connection.`);
    }

    return 0;
  }

  const gateway =
    command === 'serve' || command === 'connect'
      ? (await hostnameStatus(io.lookup)).loopback
        ? PUBLIC_URL
        : `http://127.0.0.1:${PORT}/v1`
      : undefined;
  const token = command === 'run' ? randomUUID() : env.GEZELLIG_TOKEN;
  const app = createServer({
    store,
    env,
    providers: registered,
    defaults,
    token,
    allowLoopbackAddress: true,
    codexOnly: command === 'run' && args[0] === 'codex'
  });
  try {
    if (command === 'serve') {
      const url = gateway;
      if (url !== PUBLIC_URL) writeErr(`${HOSTNAME} does not resolve to loopback. Using 127.0.0.1.`);
      await listen(app);
      writeOut(url);
      await new Promise(function waitForShutdown(resolve) {
        function stop() {
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
          io.signal?.removeEventListener('abort', stop);
          resolve();
        }
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        io.signal?.addEventListener('abort', stop, { once: true });
        if (io.signal?.aborted) stop();
        else io.ready?.(app);
      });

      return 0;
    }
    if (command === 'setup' || command === 'route') {
      return await configureRoute({
        command, args, store, defaults, registered, enabled, writeErr, output, cli
      });
    }
    if (command === 'ask') {
      const prompt =
        parsed.stdin && !io.stdin.isTTY
          ? typeof io.stdin === 'string'
            ? io.stdin
            : await text(io.stdin)
          : args.slice(1).join(' ');
      if (!args[0] || !prompt.trim()) {
        writeErr(`Usage: ${cli} ask <provider/model> "prompt" or ${cli} ask <provider/model> --stdin`);

        return 1;
      }
      const result = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: {
          host: HOSTNAME,
          ...(env.GEZELLIG_TOKEN && { authorization: `Bearer ${env.GEZELLIG_TOKEN}` })
        },
        payload: { model: args[0], messages: [{ role: 'user', content: prompt }] }
      });
      const body = result.json();
      if (result.statusCode !== 200 || !body.choices?.[0]?.message) {
        writeErr(body.error?.message || `No assistant message. Run ${cli} doctor.`);

        return 1;
      }
      const target = result.headers['x-gezellig-model'];
      if (!parsed.json) writeErr(`Model: ${target}`);
      output({ target, ...body }, body.choices[0].message.content ?? '');

      return 0;
    }
    if (command === 'doctor' && parsed.live) {
      return await verifyAccounts({ app, enabled, names: args, token, output, writeErr });
    }
    if (command === 'doctor' || command === 'models') {
      const { catalog, states } = await app.gezellig.catalogReport();
      if (command === 'doctor') {
        const nodeOk = nodeVersionOk();
        const host = await hostnameStatus(io.lookup);
        const lines = [
          ['node', nodeOk, 'v' + process.versions.node],
          [
            'hostname',
            host.loopback || !host.addresses.length,
            host.loopback
              ? `${HOSTNAME} → ${host.addresses.join(', ')}`
              : `Use http://127.0.0.1:${PORT}/v1 from ${cli} connect.`
          ]
        ];
        const storage = await store.status();
        const keys = await Promise.all(
          enabled.map(async function storedKey(item) {
            if (!item.acceptsKey) return '';

            return (await store.status(item.name)).exists ? item.name + ' key stored' : '';
          })
        );
        lines.push([
          'storage',
          true,
          [storage.backend ?? 'uninitialized', ...keys, storage.warning].filter(Boolean).join(', ')
        ]);
        let ready = 0;
        for (const state of states) {
          const provider = enabled.find(item => item.name === state.name);
          const count = catalog.filter(item => splitModel(item.id)?.name === state.name).length;
          const status = state.configured && provider.status ? await provider.status() : null;
          state.models = count;
          state.ready = count > 0 && (!status || status.available === true);
          if (state.ready) ready++;
          if (status) state.available = status.available;
          const skipped = count > 0 && status?.available === false;
          const detail =
            state.error ||
            (!state.configured
              ? provider.setup?.replaceAll('gezellig ', `${cli} `)
              : [
                  `${count} model${count === 1 ? '' : 's'}`,
                  status?.detail,
                  skipped ? 'exhausted' : status?.available === null ? 'quota unknown' : ''
                ]
                  .filter(Boolean)
                  .join(', '));
          lines.push([state.name, skipped ? null : state.ready, detail || 'Check provider settings.']);
        }
        if (!states.length)
          lines.push([
            '',
            null,
            `No providers enabled. Run ${cli} providers, then ${cli} enable <provider>.`
          ]);
        const ok = nodeOk && (host.loopback || !host.addresses.length) && ready > 0;
        const checks = lines.map(([name, ok, detail]) =>
          name ? `${name.padEnd(10)} ${ok === null ? 'skip' : ok ? 'ok  ' : 'fail'}  ${detail}` : detail
        );
        output({ ok, checks, providers: states }, checks.join('\n'));

        return ok ? 0 : 1;
      }
      const errors = states.filter(state => state.error);
      if (!parsed.json) for (const state of errors) writeErr(`${state.name}: ${state.error}`);
      const lines = catalog.map(entry => entry.id + '\n  ' + modelDescription(entry, '\n  '));
      const snapshot = catalog.find(entry => entry.benchmarks)?.benchmarks;
      if (snapshot) lines.push('\nTerminal-Bench results checked ' + snapshot.checked + '. Higher is better.');
      output({ models: catalog, providers: states }, lines.join('\n') || `No models. Run ${cli} providers and ${cli} doctor.`);

      return !catalog.length && errors.length ? 1 : 0;
    }
    if (command === 'run' || command === 'connect') {
      const launching = command === 'run';
      const client = Object.hasOwn(clientCommands, args[0]) || (!launching && args[0] === 'openai')
        ? args.shift()
        : undefined;
      if ((launching && !client) || (launching && args.length > 1)) {
        writeErr(`Usage: ${cli} run <${Object.keys(clientCommands).join('|')}> [provider/model] [-- client arguments]`);

        return 1;
      }
      if (parsed.install && client !== 'codex') {
        writeErr(`Use --install with ${cli} connect codex.`);

        return 1;
      }
      if (
        args.length > 1 ||
        (args.length && !(splitModel(args[0]) && /^[a-zA-Z0-9._:/@+,=\[\]-]+$/.test(args[0])))
      ) {
        writeErr(`Use a provider/model ID from ${cli} models.`);

        return 1;
      }
      if (args[0] && args[0] !== AUTO) {
        const name = splitModel(args[0]).name;
        const account = enabled.find(item => item.name === name);
        if (!account) {
          writeErr(
            `No enabled route for ${args[0]}. Run ${cli} setup or choose a model from ${cli} models.`
          );

          return 1;
        }
        if (client === 'codex' && account.billing === 'platform') {
          writeErr('Codex cannot use the OpenAI Platform allowance. Choose an available subscription model.');

          return 1;
        }
        if (client === 'codex' && !(await supportsClientTools(account).catch(() => false))) {
          writeErr(`Codex needs a model with tools. Check ${cli} providers.`);

          return 1;
        }
      }
      if (launching) {
        return await launchSession({
          app,
          desktop,
          store,
          cli,
          client,
          model: args[0],
          args: forwarded,
          env,
          token,
          enabled,
          shortcut,
          firstUse,
          stdin: io.stdin ?? process.stdin,
          stderr,
          writeErr
        });
      }
      const report = await app.gezellig.usage();
      const codexReport = client === 'codex' || !client ? await app.gezellig.usage(true) : null;
      let model = args[0] || (report.route.length ? AUTO : undefined);
      if (!model) {
        const account = report.providers.find(
          item =>
            item.billing === 'subscription' &&
            item.configured &&
            item.available &&
            item.models?.length &&
            (client !== 'codex' || item.tools)
        );
        if (account) model = account.name + '/' + account.models[0];
      }
      if ((client && !model) || (model === AUTO && !report.route.length)) {
        writeErr(`Run ${cli} setup or pass a provider/model ID from ${cli} models.`);

        return 1;
      }
      const account = enabled.find(item => item.name === splitModel(model)?.name);
      const next = client === 'codex' ? codexReport?.next.tools : report?.next.text;
      if (model === AUTO && !next && client === 'codex' && !codexReport.route.length) {
        writeErr(`No confirmed subscription model with tools. Run ${cli} usage and ${cli} doctor.`);

        return 1;
      }
      if (model === AUTO && !next && !parsed.json) {
        writeErr(
          `No confirmed allowance is available on this route. Run ${cli} usage and ${cli} doctor.`
        );
      }
      const url = gateway;
      model ||= '<provider>/<model-id>';
      const config = snippets(url, model, Boolean(env.GEZELLIG_TOKEN));
      if (parsed.install) {
        const entry = model === AUTO ? { id: AUTO } : (await account.list([])).find(item => item.id === model);
        if (!entry) {
          writeErr(`Choose a listed model from ${cli} models before installing a profile.`);

          return 1;
        }
        const files = await installCodex(config.codex, model, env, entry.description, store);
        output(
          files,
          `${files.created ? 'Created' : 'Already installed'} ${files.path} and ${files.catalog}.\nStart ${cli} serve, then run codex --profile gezellig.`
        );
      } else if (client) {
        const target = model === AUTO ? next : model;
        const billing = report.providers.find(item => item.name === splitModel(target)?.name)?.billing;
        if (!parsed.json && target) writeErr('Model: ' + target + (billing ? ' (' + billing + ')' : ''));
        output({ url, model, client, target, billing, config: config[client] }, config[client]);
      } else {
        const text = [
          ...report.providers.flatMap(item =>
            item.billing === 'platform' && item.afterCodex
              ? [item.name + ' (' + item.billing + ') after confirmed Codex cap → ' + item.afterCodex]
              : []
          ),
          'Public URL\n' + url,
          ...(config.codex && (model === AUTO ? codexReport.next.tools : account?.billing !== 'platform')
            ? ['Codex (~/.codex/gezellig.config.toml)\n' + config.codex]
            : []),
          'Claude Code\n' + config.claude,
          'Grok Build (~/.grok/config.toml)\n' + config.grok,
          'OpenAI-compatible clients\n' + config.openai,
          `These snippets are not written into editor configuration. Run ${cli} serve first.`
        ].join('\n\n');
        output(
          {
            url,
            model,
            providers: report.providers,
            config: {
              ...config,
              codex: model === AUTO && !codexReport?.next.tools ? null : config.codex
            }
          },
          text
        );
      }

      return 0;
    }
    const report = await app.gezellig.usage();
    if (command === 'usage') return showUsage(report, output, stdout.isTTY, registered, cli);
    const inventory = registered.map(function describe(provider) {
      const state = report.providers.find(item => item.name === provider.name);

      return {
        name: provider.name,
        label: providerLabel(provider),
        enabled: Boolean(state),
        billing: provider.billing,
        ...state,
        setup: provider.setup,
        tools: state?.tools ?? (provider.supportsTools === true || provider.supportsTools == null)
      };
    });
    const lines = inventory.map(function line(item) {
      const state = !item.enabled
        ? 'disabled'
        : !item.configured
          ? 'setup needed'
          : item.available === false
            ? 'exhausted'
            : item.available === null
              ? 'quota unknown'
              : 'enabled';
      const detail = item.enabled && !item.configured
        ? item.error || item.setup?.replaceAll('gezellig ', `${cli} `)
        : item.billing;

      return `${item.name.padEnd(10)} ${state.padEnd(14)} ${detail || ''}${item.tools ? '' : ' (text only)'}`;
    });
    if (command === 'providers') {
      output(
        inventory,
        lines.join('\n') + `\n\nUse ${cli} enable <provider> or ${cli} disable <provider>.`
      );

      return 0;
    }
    writeErr(`Unknown command: ${command}. Run ${cli} --help.`);

    return 1;
  } finally {
    await app.close();
  }
}

function writeLine(stream, text) {
  const value = String(text);
  stream.write(value.endsWith('\n') ? value : `${value}\n`);
}

const entry = process.argv[1];
let direct = false;
if (entry) {
  try {
    direct = import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    direct = import.meta.url === pathToFileURL(entry).href;
  }
}
if (direct) {
  main()
    .then(function finish(code) {
      if (code) process.exitCode = code;
    })
    .catch(function report(error) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    });
}
