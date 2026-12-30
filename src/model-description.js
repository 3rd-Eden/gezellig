import { stripVTControlCharacters } from 'node:util';
import { readLeaderboard, snapshot } from './terminal-bench.js';
import bundled from './terminal-bench.json' with { type: 'json' };

/** Share a daily refresh between CLI commands and gateways using the same profile. */
export async function benchmarks(ids, store, env) {
  if (!store?.lock || !ids.some(id => /^(?:(?:codex|openai)\/gpt-|grok\/grok-|(?:copilot|cursor)\/)/.test(id)))
    return bundled;
  let latest = bundled;
  try {
    return await store.lock(
      'terminal-bench-4.1',
      async function refresh(lease) {
        const record = await lease.get();
        const saved = snapshot.safeParse(record);
        if (saved.success && saved.data.checked >= bundled.checked) latest = saved.data;
        if (env.GEZELLIG_BENCHMARKS === 'offline') return latest;
        if (saved.success && record.refreshAfter > Date.now()) return latest;

        let delay = 24 * 60 * 60 * 1000;
        try {
          latest = await readLeaderboard();
        } catch {
          // Keep the last complete board and avoid repeated delays when offline.
          delay = 60 * 60 * 1000;
        }
        await lease.set({ ...latest, refreshAfter: Date.now() + delay });

        return latest;
      },
      { timeout: 5000 }
    );
  } catch {
    // A read-only profile or a busy cache must not prevent model selection.
    return latest;
  }
}

// Describe tasks in place of product slogans. Grok Build lists IDs only.
// See https://cursor.com/grok, https://cursor.com/composer and https://cursor.com/blog.
const summaries = new Map([
  ['gpt-6.3-astra', 'Complex coding, debugging and analysis.'],
  ['grok-4.7', 'Code edits, research and review.'],
  ['grok-4.6', 'Web development, interactive prototypes and performance tuning.'],
  ['grok-4.5', 'General coding, research and data analysis.'],
  ['composer-2.5', 'Fast code edits and multi-step changes across files.']
]);

const routes = new Map([
  ['openai', 'Uses your OpenAI Platform API budget. Charges can apply.'],
  ['codex', 'Uses your ChatGPT subscription through Codex.'],
  ['copilot', 'Uses your GitHub Copilot premium allowance.'],
  ['grok', 'Uses the shared Grok Build and Cursor allowance.'],
  ['cursor', 'Uses your Cursor SDK key. API charges can apply.'],
  ['litellm', 'Routes requests through your configured LiteLLM proxy.'],
  ['retail', 'Text chat through a retail relay. No tool calls.']
]);

/** Describe a route and attach published scores only for exact model IDs from known catalogs. */
export function modelDetails(id, supplied, board) {
  if (id === 'gezellig/auto')
    return { description: 'Use the first model on your saved route with allowance left.' };
  const provider = id.slice(0, id.indexOf('/'));
  const model = id.slice(provider.length + 1);
  // A proxy can give a different model the same name.
  const known =
    provider === 'copilot' ||
    provider === 'cursor' ||
    (provider === 'grok' && (model.startsWith('grok-') || model.startsWith('composer-'))) ||
    (['codex', 'openai'].includes(provider) && model.startsWith('gpt-'));
  const line =
    typeof supplied === 'string' ? stripVTControlCharacters(supplied).replace(/\s+/gu, ' ').trim() : '';
  const summary = known && provider !== 'openai' && summaries.get(model);
  const useSummary = !line || line === id || id === 'codex/gpt-6.3-astra';
  const description =
    (useSummary ? summary : line) || routes.get(provider) || 'Routes requests to ' + provider + '.';
  const row = known && Object.hasOwn(board.models, model) && board.models[model];
  if (!row) return { description, benchmarks: undefined };

  return {
    description,
    benchmarks: {
      source: 'https://www.tbench.ai/?efforts=all&version=4.1',
      checked: board.checked,
      agent: row.agent,
      effort: row.effort,
      scores: { 'Terminal-Bench 4.1': row.accuracy }
    }
  };
}

/** Format the same benchmark snapshot for a picker subtitle or a separate CLI line. */
export function modelDescription({ description, benchmarks }, separator = ' ') {
  if (!benchmarks) return description;
  const scores = Object.entries(benchmarks.scores).map(([name, value]) => name + ' ' + value + '%');

  return (
    description +
    separator +
    scores.join(' · ') +
    ' (' +
    benchmarks.agent +
    ', ' +
    benchmarks.effort +
    ' effort)'
  );
}
