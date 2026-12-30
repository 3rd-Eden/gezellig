import help from 'send-help';
import pkg from '../../package.json' with { type: 'json' };
import { PUBLIC_URL } from '../constants.js';

const jsonFlag = { '--json': ['Write JSON for scripts.'] };
export const clientCommands = {
  codex: {
    description: [
      'Launch the bundled Codex CLI with a private gateway and model catalog.',
      'Pass Codex arguments directly. Use gezellig codex -- --help for Codex help.',
      'To sign in separately, run gezellig enable codex and then gezellig codex login.'
    ],
    examples: ['gezellig codex', 'gezellig codex --desktop', 'gezellig codex resume --last', 'gezellig codex exec "Summarize this project"'],
    flags: { '--desktop': ['Open Codex on macOS. Optionally add --model provider/model.'] }
  },
  claude: {
    description: ['Launch Claude Code with a private gateway. Pass Claude Code arguments directly.'],
    examples: ['gezellig claude', 'gezellig claude --desktop', 'gezellig claude --continue', 'gezellig claude -p "Summarize this project"'],
    flags: { '--desktop': ['Open Claude Desktop on macOS. Optionally add --model provider/model.'] }
  },
  grok: {
    description: [
      'Launch Grok Build with a private gateway. Pass Grok arguments directly.',
      'Grok keeps your local history. Use --continue for the latest session or --resume with a session ID.',
      'To use Grok as a subscription, run gezellig enable grok and then gezellig grok login.'
    ],
    examples: ['gezellig grok', 'gezellig grok --continue', 'gezellig grok sessions list'],
    flags: {}
  },
  opencode: {
    description: ['Launch OpenCode with a private gateway. Pass OpenCode arguments directly.'],
    examples: ['gezellig opencode', 'gezellig opencode --continue', 'gezellig opencode run "Summarize this project"'],
    flags: {}
  }
};

export const baseCommands = {
  ...clientCommands,
  setup: {
    description: [
      'Find signed-in subscriptions and route by the next reset.',
      'Name providers to limit discovery. Keep any manual route.'
    ],
    examples: ['gezellig setup', 'gezellig setup codex grok'],
    flags: jsonFlag
  },
  providers: {
    description: ['Show each provider, its billing method and its sign-in status.'],
    examples: ['gezellig providers'],
    flags: jsonFlag
  },
  enable: {
    description: ['Enable one or more providers. Keep their saved settings.'],
    examples: ['gezellig enable <provider> [provider...]'],
    flags: {}
  },
  disable: {
    description: ['Stop new requests to a provider. Keep its saved settings.'],
    examples: ['gezellig disable <provider> [provider...]'],
    flags: {}
  },
  forget: {
    description: [
      'Delete one provider’s saved gateway settings, including its key.',
      'This leaves provider sign-ins and environment variables unchanged.'
    ],
    examples: ['gezellig forget <provider>'],
    flags: {}
  },
  doctor: {
    description: ['Check storage, loopback and enabled accounts.'],
    examples: ['gezellig doctor', 'gezellig doctor --live', 'gezellig doctor --live codex grok'],
    flags: {
      ...jsonFlag,
      '--live': ['Send a test prompt to each selected subscription. This uses allowance.']
    }
  },
  models: {
    description: ['Show model IDs, descriptions, remaining budgets and published coding scores where available.'],
    examples: ['gezellig models', 'gezellig models --json'],
    flags: jsonFlag
  },
  usage: {
    description: ['Check available subscription usage and reset times.'],
    examples: ['gezellig usage'],
    flags: jsonFlag
  },
  route: {
    description: [
      'Set or show the order for gezellig/auto.',
      'Use auto to try the allowance that resets first. Use clear to turn off automatic routing.'
    ],
    examples: [
      'gezellig route auto',
      'gezellig route <provider/model> [provider/model...]',
      'gezellig route clear'
    ],
    flags: jsonFlag
  },
  ask: {
    description: ['Send one prompt using the selected account.'],
    examples: ['gezellig ask <provider/model> "Say hello"', 'gezellig ask gezellig/auto --stdin'],
    flags: { '--stdin': ['Read the prompt from stdin.'], ...jsonFlag }
  },
  run: {
    description: [
      'Launch a client with a saved route or a specific model.',
      'Use the automatic route or give a provider/model ID. Put client options after --.'
    ],
    examples: ['gezellig run codex', 'gezellig run claude -- -p "Hello"', 'gezellig run grok', 'gezellig run opencode'],
    flags: {}
  },
  serve: {
    description: [`Listen on ${PUBLIC_URL}.`],
    examples: ['gezellig serve', 'gezellig serve --background'],
    debug: 'gezellig:*',
    flags: { '--background': ['Start or reuse the private desktop gateway.'] }
  },
  status: {
    description: ['Show the state of the background gateway.'],
    examples: ['gezellig status'],
    flags: jsonFlag
  },
  stop: {
    description: ['Stop the background gateway. Leave the desktop apps open.'],
    examples: ['gezellig stop'],
    flags: {}
  },
  connect: {
    description: ['Print editor settings with an optional model ID.'],
    examples: [
      'gezellig connect',
      'gezellig connect <provider/model>',
      'gezellig connect codex --install',
      'gezellig connect claude',
      'gezellig connect grok',
      'gezellig connect openai',
      'gezellig connect opencode'
    ],
    flags: { ...jsonFlag, '--install': ['Create a separate Codex profile and model catalog.'] }
  },
  hosts: {
    description: ['Print the gezellig.localhost hosts block.'],
    examples: ['gezellig hosts', 'gezellig hosts --remove'],
    flags: { '--remove': ['Remove only the marked block from /etc/hosts.'] }
  }
};

/** List commands for active providers without opening their credentials. */
export function commandTable(providers) {
  const commands = { ...baseCommands };
  for (const provider of providers) {
    if (!provider?.name || commands[provider.name] || provider.name === 'hosts' || provider.name === 'help')
      continue;
    commands[provider.name] = providerCommand(provider);
  }

  return commands;
}

/** Describe the provider-specific credential operation. */
export function providerCommand(provider) {
  if (provider.help) return provider.help;
  if (!provider.acceptsKey && !provider.login) {
    return {
      description: [provider.summary || provider.setup, provider.setup].filter(Boolean),
      examples: [],
      flags: {}
    };
  }
  if (!provider.acceptsKey) {
    return { description: [provider.setup], examples: ['gezellig ' + provider.name + ' login'], flags: {} };
  }
  const label = providerLabel(provider);
  const summary =
    typeof provider.summary === 'string' && provider.summary.trim()
      ? provider.summary.trim()
      : `Save the ${label} API key.`;

  return {
    description: [
      summary,
      ...(provider.login
        ? [`gezellig ${provider.name} login opens a browser to create an expiring API key.`]
        : []),
      `gezellig ${provider.name} key stores { apiKey } in the ${provider.name} record. Enter it at the masked prompt or pipe it with --stdin.`,
      'Legacy positional keys can remain in shell history.'
    ],
    examples: [`gezellig ${provider.name} key`, `gezellig ${provider.name} key --stdin`],
    flags: { '--stdin': ['Read the secret from stdin.'] }
  };
}

/** Use the provider label or derive one from its ID. */
export function providerLabel(provider) {
  if (typeof provider.label === 'string' && provider.label.trim()) return provider.label.trim();
  const name = provider.name;

  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** Render command help with colors only on a terminal. */
export function renderHelp(stdout, specific, commands, cli = 'gezellig') {
  const width = Math.max(...Object.keys(commands).map(name => name.length));
  let visible = commands;
  if (!specific) {
    visible = Object.fromEntries(
      Object.entries(commands).map(([name, command]) => [name.padEnd(width), { ...command, flags: {} }])
    );
  } else if (cli !== 'gezellig') {
    const command = { ...commands[specific] };
    for (const field of ['description', 'examples']) {
      command[field] = command[field]?.map(line => line.replaceAll('gezellig ', `${cli} `));
    }
    visible = { ...commands, [specific]: command };
  }

  return help(visible, {
    name: cli,
    version: pkg.version,
    description: 'Local inference gateway at http://gezellig.localhost:8787/v1.',
    color: Boolean(stdout?.isTTY),
    accent: '#FFA500',
    subtle: '#696969',
    ...(specific ? { specific } : {})
  });
}
