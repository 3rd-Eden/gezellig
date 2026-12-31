import { accounts } from './accounts.js';
import { chatProvider } from './chat.js';
import { createCodex } from './codex.js';
import { createCopilot } from './copilot.js';
import { plans } from './credits.js';
import { createCursor } from './cursor.js';
import { free } from './free.js';
import { createGrok } from './grok.js';
import { supportsClientTools } from './interface.js';
import { createLiteLLM } from './litellm.js';
import { createOpenAI } from './openai.js';
import { puter } from './puter.js';
import { createRetail } from './retail.js';

export const AUTO = 'gezellig/auto';

/** Register provider factories without starting a CLI or opening a credential. */
export function defaultProviders(options = {}) {
  return [
    createCodex(options),
    createOpenAI(options),
    createGrok(options),
    createCopilot(options),
    ...[...free, ...accounts, ...plans, puter].map(spec => chatProvider(spec, options)),
    createCursor({ ...options, sdk: options.sdk ?? (() => import('@cursor/sdk')) }),
    createRetail(options),
    createLiteLLM(options)
  ];
}

/** Preserve existing key-based installations until the first explicit selection. */
export async function selection(store, providers, defaults) {
  const saved = await store?.get?.('enabled');
  const enabled = Array.isArray(saved) ? saved : defaults;

  return providers.filter(provider => enabled.includes(provider.name));
}

/** Change the selection under one storage lease so concurrent CLI calls compose. */
export async function changeSelection(store, defaults, names, enable) {
  return store.lock('enabled', async function select(lease) {
    const saved = await lease.get();
    const enabled = new Set(Array.isArray(saved) ? saved : defaults);
    for (const name of names) {
      if (enable) enabled.add(name);
      else enabled.delete(name);
    }
    await lease.set([...enabled]);
  });
}

/** Keep the named models. Try usable allowances in order of their next reset. */
export async function readRoute(store, providers, route) {
  const saved = route ?? await store?.get?.('route');
  const reset = saved?.strategy === 'reset';
  const ids = reset || saved?.strategy === 'fixed' ? saved.models : saved;
  if (!Array.isArray(ids)) return [];
  const subscriptions = new Map();
  for (const item of providers) {
    if (item.billing === 'subscription') subscriptions.set(item.name, item);
  }
  const name = id => id.slice(0, id.indexOf('/'));
  // Provider names follow the same verified default model as setup. A full ID stays pinned.
  const named = [...subscriptions.values()].filter(item => ids.includes(item.name));
  const defaults = new Map((await discoverSubscriptions(named)).map(item => [item.name, item.model]));
  const targets = new Set();
  for (const value of ids) {
    const id = defaults.get(value) ?? value;
    if (typeof id === 'string' && id.includes('/') && !id.endsWith('/') && subscriptions.has(name(id)))
      targets.add(id);
  }
  const order = [...targets];
  const platform = providers.find(item => item.name === 'openai' && item.billing === 'platform');
  const afterCodex = order.some(id => name(id) === 'codex') ? await platform?.afterCodex?.() : null;
  if (!reset) {
    if (afterCodex) order.splice(order.findIndex(id => name(id) === 'codex') + 1, 0, afterCodex);

    return order;
  }

  const scores = new Map();
  const accounts = new Map();
  await Promise.all([...new Set(order.map(name))].map(async function scoreAccount(key) {
    let score = Infinity;
    try {
      const account = await subscriptions.get(key).status();
      accounts.set(key, account);
      if (account.available) {
        const times = account.windows?.map(window => Date.parse(window.resetsAt)) ?? [];
        score = Math.min(Number.MAX_SAFE_INTEGER, ...times.filter(time => time > Date.now()));
      }
    } catch {
      // Retain unavailable providers for diagnostics and subsequent recovery.
    }
    scores.set(key, score);
  }));

  order.sort((a, b) => scores.get(name(a)) - scores.get(name(b)));
  if (afterCodex) {
    const codex = order.find(id => name(id) === 'codex');
    const account = accounts.get('codex');
    if (account?.cappedModels?.includes(codex.slice('codex/'.length)) &&
        (!account.cappedUntil || account.cappedUntil > Date.now())) {
      order.splice(order.indexOf(codex), 1);
      order.unshift(codex);
    }
    order.splice(order.indexOf(codex) + 1, 0, afterCodex);
  }

  return order;
}

/** Check the selected subscriptions without sending a prompt. */
export async function discoverSubscriptions(providers) {
  return Promise.all(providers.filter(item => item.billing === 'subscription').map(async function discover(provider) {
    const { name, setup } = provider;
    try {
      const account = await provider.status();
      const model = account.models.find(item => item.default) ?? account.models[0];
      if (!account.configured || account.available == null || !model) {
        return { name, error: account.configured ? 'No confirmed allowance or model. Run gezellig usage.' : setup };
      }

      return {
        name, model: name + '/' + model.id, available: account.available, overage: account.overage,
        tools: await supportsClientTools(provider)
      };
    } catch {
      return { name, error: setup || 'Check the account and run gezellig doctor.' };
    }
  }));
}
