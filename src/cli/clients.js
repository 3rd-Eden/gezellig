import { parseArgs } from 'node:util';
import { confirm, isCancel, isCI, select } from '@clack/prompts';
import { discover } from 'discover-ai';
import { runClient } from '../connect.js';
import { launch } from '../launch.js';
import { AUTO, discoverSubscriptions, readRoute } from '../providers/registry.js';
import { splitModel } from '../server.js';
import { overageWarning } from './routing.js';

const packages = {
  claude: '@anthropic-ai/claude-code',
  grok: '@xai-official/grok',
  opencode: 'opencode-ai'
};

/** Start a private client session without changing the saved route or provider selection. */
export async function launchSession({
  app,
  cli,
  client,
  model = AUTO,
  args,
  env,
  token,
  enabled,
  shortcut,
  firstUse,
  stdin,
  stderr,
  writeErr
}) {
  const interactive = stdin.isTTY && stderr.isTTY && !isCI();
  const streams = { input: stdin, output: stderr };
  const info =
    ['--help', '-h', '--version', client === 'codex' ? '-V' : '-v'].includes(args.at(-1)) &&
    !args.includes('--');
  // Read only the native model option. The client still parses the original argument list.
  const { values } = parseArgs({
    args,
    strict: false,
    options: { model: client === 'claude' ? { type: 'string' } : { type: 'string', short: 'm' } }
  });
  const override = typeof values.model === 'string' ? values.model : undefined;
  const requested = client === 'opencode' ? override?.replace(/^gezellig\//, '') : override;
  // Only inspect installed commands. The user's OPENAI_BASE_URL does not select a gateway here.
  const installed = new Set();
  if (shortcut) {
    for (const route of discover(undefined, { client: { baseURL: '' } }).routes) installed.add(route.command);
  }
  let npmPackage;
  if (shortcut && packages[client] && !installed.has(client)) {
    if (!interactive) {
      const name = client === 'grok' ? 'Grok Build (grok)' : client;
      writeErr(`Install ${name} on PATH or run ${cli} ${client} in a terminal to use npx.`);

      return 1;
    }
    npmPackage = packages[client];
    const accepted = await confirm({
      ...streams,
      message: 'No ' + client + ' on PATH. Use npx to download and run ' + npmPackage + '?'
    });
    if (accepted !== true) return 1;
  }

  // Browsing saved sessions needs the client's usual profile, even offline.
  const history =
    (client === 'grok' && ['sessions', 'usage', 'export'].includes(args[0])) ||
    (client === 'opencode' && ['session', 'export'].includes(args[0]));
  if (shortcut && (history || (client !== 'codex' && info && args.length === 1))) {
    return launch(client, args, env, npmPackage);
  }

  let target = model;
  const catalog = [];
  if (model === AUTO && !(shortcut && info)) {
    if (firstUse && !enabled.length) {
      writeErr(
        `No enabled subscription. Run ${cli} enable codex or choose a provider with ${cli} help setup.`
      );

      return 1;
    }
    if (stderr.isTTY) writeErr('Checking subscription allowances…');
    let report = await app.gezellig.usage(client === 'codex');
    if (!firstUse && !report.route.length && !requested) {
      writeErr(
        shortcut
          ? `No active models on your saved route. Check ${cli} providers or run ${cli} route auto.`
          : `Run ${cli} setup or pass a provider/model ID from ${cli} models.`
      );

      return 1;
    }

    const ready =
      firstUse || requested
        ? report.providers.some(item => item.available && item.tools && item.models?.length)
        : report.next.tools;
    const options = [];
    if (shortcut && !ready) {
      for (const provider of enabled) {
        if (provider.billing !== 'subscription' || !provider.login) continue;
        if (!firstUse && !report.route.some(id => splitModel(id).name === provider.name)) continue;
        if (provider.name !== 'codex' && !installed.has(provider.name)) continue;
        const account = report.providers.find(item => item.name === provider.name);
        if (!account?.configured) {
          options.push({
            value: provider,
            label: provider.name === 'codex' ? 'ChatGPT via Codex' : provider.label
          });
        }
      }
      if (options.length && interactive) {
        const provider = await select({
          ...streams,
          message: 'Sign in to a subscription to continue',
          options
        });
        if (isCancel(provider)) return 1;
        const code = await provider.login();
        if (code) return code;
        report = await app.gezellig.usage(client === 'codex');
      }
    }

    for (const account of report.providers) {
      if (account.billing !== 'subscription' || !account.available || !account.tools) continue;
      for (const id of account.models) catalog.push(account.name + '/' + id);
    }

    if (requested && catalog.includes(requested)) {
      model = requested;
      target = requested;
    } else if (firstUse) {
      const accounts = await discoverSubscriptions(enabled);
      const models = accounts.flatMap(item => (item.available && item.tools ? [item.model] : []));
      if (!models.length) {
        for (const account of accounts) {
          if (!report.providers.find(item => item.name === account.name)?.configured) continue;
          const detail = account.error || (account.available ? 'Text only.' : 'Allowance exhausted.');
          writeErr(account.name + ': ' + detail);
        }
        if (options.length && !interactive) {
          const name = options[0].value.name;
          writeErr(`Run ${cli} ${client} in a terminal to sign in.`);
          writeErr(`For manual sign-in, run ${cli} enable ${name} and then ${cli} ${name} login.`);
        } else {
          writeErr(`No verified subscription with tools. Run ${cli} setup to check your accounts.`);
        }

        return 1;
      }
      // Only a saved route authorizes automatic switches between accounts.
      [model] = await readRoute(null, enabled, { strategy: 'reset', models });
      target = model;
    } else {
      target = client === 'codex' || shortcut ? report.next.tools : report.next.text;
      if (!target) {
        writeErr(
          `No verified allowance for this client on your route. Run ${cli} usage and ${cli} doctor.`
        );

        return 1;
      }
    }
    if (!requested || requested === model) {
      const account = report.providers.find(item => item.name === splitModel(target).name);
      const warning = account && overageWarning(account);
      if (warning) writeErr(warning);
    }
  }

  if (!info && (!requested || requested === model) && (stderr.isTTY || firstUse)) {
    const billing = enabled.find(item => item.name === splitModel(target).name)?.billing;
    writeErr('Model: ' + target + ' (' + billing + ')');
  }
  const address = await app.listen({ host: '127.0.0.1', port: 0 });

  const code = await runClient({
    client,
    model,
    modelFlag: values.model !== undefined,
    catalog: [...new Set([model, ...catalog])],
    url: address + '/v1',
    token,
    args,
    env,
    npmPackage
  });
  if (code === 0 && interactive && shortcut && !args.length && cli === 'npx gezellig') {
    const resume = client === 'codex' ? 'resume --last' : '--continue';
    writeErr(`Resume the latest session in this project with\n  ${cli} ${client} ${resume}`);
  }

  return code;
}
