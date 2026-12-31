// These accounts can also have metered access. Only send prompts to an explicitly selected ID.
const groq = {
  name: 'groq',
  label: 'GroqCloud',
  billing: 'account',
  setup: 'Run gezellig groq key with a Free plan key. Paid organizations can incur API charges.',
  baseURL: 'https://api.groq.com/openai/v1',
  catalog: '/models',
  note: 'Plan unknown. Paid organizations incur API charges',
  models: [
    { id: 'openai/gpt-oss-120b', description: 'Complex reasoning and code generation.' },
    { id: 'openai/gpt-oss-20b', description: 'Fast tool calls and short coding tasks.' }
  ]
};

const cloudflare = {
  name: 'cloudflare',
  label: 'Cloudflare Workers AI',
  billing: 'account',
  setup: 'Run gezellig cloudflare key <account-id> with a Workers AI token. Use a Workers Free account.',
  accountId: /^[a-f0-9]{32}$/i,
  baseURL: 'https://api.cloudflare.com/client/v4/accounts/{account}/ai/v1',
  catalog: '../models/search?format=openrouter&search=gemma-4-26b-a4b-it',
  note: 'Plan unknown. Workers Paid bills excess usage',
  models: [{ id: '@cf/google/gemma-4-26b-a4b-it', description: 'Instruction following and function calls.' }]
};

const zro = {
  name: 'zro',
  label: 'Zro',
  billing: 'account',
  setup:
    'Run gezellig zro key with a Free plan key. Paid balances can be spent. Free prompts may be retained.',
  baseURL: 'https://zro.moonmath.ai/v1',
  catalog: '/models',
  note: 'May use paid credits. Free prompts may be retained',
  models: [{ id: 'deepseek-v4.1-flash', description: 'Fast coding and reasoning with tools.' }]
};

const kimi = {
  name: 'kimi',
  label: 'Kimi Code',
  billing: 'account',
  setup: 'Run gezellig kimi key with a Kimi Code international key. Disable Extra Usage first.',
  baseURL: 'https://api.kimi.ai/coding/v1',
  catalog: '/models',
  note: 'Quota unknown. Disable Extra Usage to avoid charges',
  models: [
    { id: 'k3.2-flash', description: 'Fast coding and long-context reasoning.' },
    { id: 'k3.1-pro', description: 'Multi-step agent tasks and complex code changes.' },
    { id: 'k3.1-pro-highspeed', description: 'Faster K3.1 Pro at higher quota usage.' },
    { id: 'k3', description: 'Agentic coding with long context.' },
    { id: 'k3-256k', description: 'K3 with a 256K context window.' },
    { id: 'kimi-for-coding', description: 'Kimi Code compatibility model.' },
    { id: 'kimi-for-coding-highspeed', description: 'Fast Kimi Code compatibility model.' }
  ]
};

const bailian = {
  name: 'bailian',
  label: 'Bailian Token Plan',
  billing: 'interactive',
  setup:
    'Run gezellig bailian key with a Beijing Token Plan key. Use an interactive session such as gezellig run codex bailian/qwen4-max.',
  baseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
  keyPattern: /^sk-sp-[a-zA-Z0-9_-]+$/,
  note: 'Interactive coding sessions only. Key unverified until use. Personal plan prompts may be used for training',
  models: [
    { id: 'qwen4-max', description: 'Complex coding and tool use.' },
    { id: 'qwen3.8-flash', description: 'Fast interactive edits.' }
  ]
};

/** Built-in accounts that require an explicit model. */
export const accounts = [groq, cloudflare, zro, kimi, bailian];
