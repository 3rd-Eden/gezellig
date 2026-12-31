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
import { configuration } from './cli/config.js';
import { assignmentPolicy, runAssignment } from './cli/assignment.js';
import pkg from '../package.json' with { type: 'json' };
import { HOSTNAME, PORT, PUBLIC_URL } from './constants.js';
import { installCodex, snippets } from './connect.js';
import { hostnameStatus, hostsBlock, removeHostsBlock } from './hosts.js';
import { modelDescription } from './model-description.js';
import { configureRoute, showUsage } from './cli/routing.js';
import { verifyAccounts } from './cli/live.js';
import { readyForPrompt, supportsClientTools, usesAllowance, usesSignIn } from './providers/interface.js';
import { AUTO, changeSelection, defaultProviders, selection } from './providers/registry.js';
import { createServer, listen, splitModel } from './server.js';

const options = {
  config: { type: 'string' },
  provider: { type: 'string', multiple: true },
  model: { type: 'string' },
  reserve: { type: 'string' },
  optional: { type: 'boolean' },
  read: { type: 'string', multiple: true },
  write: { type: 'string', multiple: true },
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
  // Flags after a client shortcut belong to the client, including its own --config.
  const prefix = input.splice(0, input[0] === '--config' ? 2 : input[0]?.startsWith('--config=') ? 1 : 0);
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
  let tokens;
  let assignment = input[0] === 'run' && input.includes('--stdin');
  function reject(reason, selected) {
    const json = parsed ? parsed.json : input.includes('--json') || input.includes('-j');
    if (assignment) writeOut(json ? JSON.stringify({ status: 'failed', ...selected, reason }) : reason);
    else writeErr(reason);

    return assignment ? 2 : 1;
  }

  try {
    ({ values: parsed, positionals, tokens } = parseArgs({
      args: [...prefix, ...input], options, allowPositionals: true, tokens: true
    }));
  } catch {
    return reject(`Unknown option. Run ${cli} --help. Use -- before a value that starts with a dash.`);
  }
  const [command, ...args] = positionals;
  assignment = command === 'run' && parsed.stdin && !parsed.help;
  const hostsOptions = { ...io.hosts, lookup: io.lookup };
  const output = (value, text) => writeOut(parsed.json ? JSON.stringify(value, null, 2) : text);
  if (parsed.version && !assignment) {
    writeOut(pkg.version);

    return 0;
  }
  if (
    (parsed.background && command !== 'serve') ||
    (parsed.remove && command !== 'hosts') ||
    (parsed.install && command !== 'connect') ||
    (parsed.json && !baseCommands[command]?.flags?.['--json']) ||
    (parsed.live && command !== 'doctor') ||
    (parsed.provider && command !== 'usage' && !assignment) ||
    (!assignment && (parsed.model !== undefined || parsed.reserve !== undefined || parsed.optional || parsed.read ||
      parsed.write || (command === 'run' && parsed.json))) ||
    (assignment && (args.length || forwarded.length || parsed.version || (parsed.model !== undefined && parsed.provider) ||
      ['model', 'reserve', 'config'].some(name => tokens.filter(item => item.name === name).length > 1))) ||
    (!parsed.live && command === 'doctor' && args.length) ||
    (args.length && ['providers', 'models', 'usage', 'hosts', 'serve', 'stop', 'status'].includes(command))
  ) {
    return reject(`Invalid arguments. Run ${cli} help ${command || ''}.`);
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

  let policy, settings, store;
  try {
    if (assignment) policy = assignmentPolicy(parsed, env);
    settings = await configuration(parsed.config, env, io);
    store = io.store || new Storage(settings.storage);
  } catch (error) {
    if (!assignment) throw error;

    return reject(error.message);
  }
  // Interactive plans are confined to one foreground client, without batch commands or forwarded flags.
  const interactiveModel =
    command === 'run' && !shortcut && !forwarded.length && args.length === 2 &&
    (io.stdin ?? process.stdin).isTTY && stdout.isTTY && stderr.isTTY && !env.CI
      ? args[1]
      : undefined;
  const providers =
    io.providers ??
    defaultProviders({
      env,
      store,
      policy,
      interactiveModel,
      inspectPlans: !parsed.live && ['providers', 'usage', 'doctor', 'models'].includes(command),
      sdk: io.sdk,
      fetch: io.fetch,
      parkTimeoutMs: io.parkTimeoutMs,
      scratchDir: io.scratchDir
    });
  // Only allowance names can be shared. Full model IDs and key commands stay explicit.
  const aliases = new Map();
  for (const provider of providers) {
    for (const alias of provider.allowanceAliases ?? []) aliases.set(alias, provider.name);
  }
  const allowance = name => aliases.get(name) ?? name;
  if (settings.route) {
    settings.route.models = [...new Set(settings.route.models.map(allowance))];
    const names = providers.flatMap(item => item.billing === 'subscription' ? [item.name] : []);
    if (settings.route.models.some(id => !names.includes(id.split('/')[0]))) {
      return reject(`Invalid auto entry. Use a provider or full model ID from ${names.join(', ')}.`);
    }
  }
  const requested = parsed.provider && new Set(
    parsed.provider.flatMap(value => value.split(/\s*,\s*/).map(allowance))
  );
  if (requested && [...requested].some(name => !providers.some(item => item.name === name))) {
    return reject(`Unknown provider. Use --provider with a name from ${cli} providers.`);
  }
  // Filter before checking legacy credentials or scoring reset times.
  const firstUse = shortcut && !settings.route && (await store.get('route')) == null;
  let registered = providers;
  if (assignment) {
    registered = providers.filter(item => item.billing === 'subscription' &&
      (!requested || requested.has(item.name)) && (!parsed.model || parsed.model.startsWith(item.name + '/')));
  } else if (command === 'usage') {
    registered = providers.filter(item => requested ? requested.has(item.name) : !aliases.has(item.name));
  } else if (desktop || firstUse) registered = providers.filter(desktop ? usesSignIn : usesAllowance);
  const defaults = [];
  for (const provider of registered) {
    if (
      (firstUse && usesSignIn(provider)) ||
      io.providers ||
      provider.legacy ||
      (provider.acceptsKey && !usesAllowance(provider) && (await store.status?.(provider.name))?.exists)
    ) {
      defaults.push(provider.name);
    }
  }
  let enabled;
  try {
    enabled = await selection(store, registered, defaults);
  } catch (error) {
    if (!assignment) throw error;

    return reject(error.message);
  }
  const configurable = registered.filter(item => item.acceptsKey || item.login);
  const commands = commandTable(configurable.filter(provider => enabled.includes(provider)));
  const specific = command === 'help' ? args[0] : command;
  const provider = configurable.find(item => item.name === specific);
  if (provider && !enabled.includes(provider) && !parsed.help && command !== 'help') {
    if (!provider.acceptsKey || usesAllowance(provider) || Array.isArray(await store.get?.('enabled'))) {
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
        `\nAvailable providers: ${registered.map(item => item.name).join(', ')}\nStart with ${cli} codex, ${cli} claude, ${cli} grok or ${cli} opencode.\nUse ${cli} --config <file> <command> for a trusted JavaScript configuration.`
      );

    return command || parsed.help ? 0 : 1;
  }
  if (!Object.hasOwn(commands, command)) {
    writeErr(`Unknown command: ${command}. Run ${cli} --help.`);

    return 1;
  }
  if (parsed.stdin && !assignment) {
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
    const state = await background(store, command, env, settings);
    const message = command === 'stop' ? 'Stopped the background gateway.' : state.url;
    output(state, state.running ? message : 'No background gateway is running.');

    return 0;
  }
  if (provider) {
    const readInput = async () =>
      io.stdin == null || io.stdin.isTTY ? undefined : typeof io.stdin === 'string' ? io.stdin : await text(io.stdin);
    const accountId = provider.accountId && args[0] === 'key' ? args[1] : undefined;
    if (provider.accountId && (!accountId || !provider.accountId.test(accountId))) {
      writeErr(`Run ${cli} ${provider.name} key <account-id> with the 32-character account ID.`);

      return 1;
    }
    if (provider.acceptsKey && usesAllowance(provider) && args[0] === 'key' && args.length > (accountId ? 2 : 1)) {
      writeErr('Enter the key at the masked prompt or pipe it with --stdin.');

      return 1;
    }
    if (provider.name !== 'openai' && (positionals.length > 3 || (parsed.stdin && !accountId && positionals.length > 2))) {
      writeErr('Supply one value or use --stdin.');

      return 1;
    }
    let key;
    if (provider.acceptsKey && args[0] === 'key' && provider.name !== 'openai') {
      const stdin = io.stdin;
      if (!accountId && positionals.length > 2) key = positionals[2];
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
    const keyCommand = `${cli} ${provider.name} key` + (provider.accountId ? ' <account-id>' : '');
    const usage = `Usage: ${keyCommand} or ${keyCommand} --stdin`;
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
    if (!apiKey || /[\r\n]/.test(apiKey)) {
      writeErr(!apiKey ? `${label} API key is empty.` : 'Supply one key on one line.');

      return 1;
    }
    if (provider.keyPattern && !provider.keyPattern.test(apiKey)) {
      writeErr(provider.setup.replaceAll('gezellig ', `${cli} `));

      return 1;
    }
    await store.set(provider.name, accountId ? { apiKey, accountId } : { apiKey });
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
  // Limit discovery as well as inference. Unrelated accounts and key helpers must stay idle.
  const live = parsed.live && enabled.filter(function eligible(item) {
    if (!usesAllowance(item) || item.billing === 'interactive') return false;

    return args.length ? args.includes(item.name) : item.billing !== 'account';
  });
  const excluded = live ? args.find(name => !live.some(item => item.name === name)) : undefined;
  if (excluded !== undefined) {
    const plan = enabled.find(item => item.name === excluded && item.billing === 'interactive');
    const hint = plan
      ? plan.setup.replaceAll('gezellig ', `${cli} `)
      : `Choose an enabled subscription, free model or named account. Run ${cli} providers.`;
    writeErr(hint + ' No prompts were sent.');

    return 1;
  }
  const app = createServer({
    store,
    env,
    providers: live || registered,
    route: settings.route,
    defaults,
    token,
    allowLoopbackAddress: true,
    codexOnly: assignment || (command === 'run' && args[0] === 'codex')
  });
  try {
    if (assignment) {
      return await runAssignment({
        app, settings, store, enabled, token, policy, output, reject, writeErr, options: parsed,
        stdin: io.stdin ?? process.stdin, signal: io.signal
      });
    }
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
        command, args: command === 'setup' ? args.map(allowance) : args,
        store, defaults, registered, enabled, writeErr, output, cli, route: settings.route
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
        writeErr(body.error?.message?.replaceAll('gezellig ', `${cli} `) || `No assistant message. Run ${cli} doctor.`);

        return 1;
      }
      const target = result.headers['x-gezellig-model'];
      if (!parsed.json) writeErr(`Model: ${target}`);
      output({ target, ...body }, body.choices[0].message.content ?? '');

      return 0;
    }
    if (live) return await verifyAccounts({ app, enabled: live, token, output, cli });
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
          state.ready = count > 0 && (!status || readyForPrompt(status, provider.billing));
          if (state.ready) ready++;
          if (status) state.available = status.available;
          const exhausted = count > 0 && status?.available === false;
          const skipped = exhausted || (state.configured && provider.billing === 'interactive');
          const detail =
            state.error ||
            (!state.configured
              ? provider.setup?.replaceAll('gezellig ', `${cli} `)
              : [
                  `${count} model${count === 1 ? '' : 's'}`,
                  status?.detail,
                  exhausted ? 'exhausted' : status?.available === null ? 'quota unknown' : ''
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
        output({ ok, checks, providers: states, storage }, checks.join('\n'));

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
        writeErr(`Usage: ${cli} run <${Object.keys(clientCommands).join('|')}> [provider/model] [-- client arguments]\n` +
          `       ${cli} run --stdin [--json] [--optional] [--model provider/model]`);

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
        if (account.billing === 'interactive' &&
            (interactiveModel !== args[0] || !(await account.list()).some(entry => entry.id === args[0]))) {
          writeErr(account.setup.replaceAll('gezellig ', `${cli} `));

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
          settings,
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
      if (!model && !settings.route) {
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
    if (command === 'usage') {
      if (requested) {
        report.providers = registered.map(item => report.providers.find(account => account.name === item.name) ?? {
          name: item.name, aliases: item.allowanceAliases, billing: item.billing, configured: false, enabled: false,
          detail: `Disabled. Run gezellig enable ${item.name}.`
        });
      }

      return showUsage(report, output, stdout.isTTY, registered, cli, Boolean(requested), settings.route);
    }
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
