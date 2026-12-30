import { z } from 'zod';

const agents = new Map([
  ['OpenAI', 'Codex'],
  ['xAI', 'Grok Build'],
  ['Anthropic', 'Claude Code'],
  ['Google', 'Antigravity CLI'],
  ['Cursor', 'Cursor']
]);

const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const modelId = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,99}$/);
const result = z.object({
  agent: z.enum([...agents.values()]),
  effort: z.enum(efforts),
  accuracy: z.number().min(0).max(100)
});

/** Validate stored benchmark data before using it in a terminal or a desktop picker. */
export const snapshot = z.object({
  checked: z.iso.date(),
  models: z.record(modelId, result).refine(models => Object.keys(models).length > 0)
});

/** Read the complete public leaderboard without sending any local model or account data. */
export async function readLeaderboard() {
  // https://docs.harborframework.com/harbor-hub/leaderboards
  const signal = AbortSignal.timeout(4000);
  const board = { package: 'terminal-bench/terminal-bench', name: '4-1-0' };
  const models = {};
  const seen = new Set();
  let total;
  for (let page = 1; ; page++) {
    const response = await fetch('https://api.harborframework.com/functions/v1/leaderboard-read', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...board, page, page_size: 100 }),
      redirect: 'error',
      signal
    });
    if (!response.ok) throw new Error('Harbor returned HTTP ' + response.status);
    const { leaderboard, rows, pagination } = await response.json();
    total ??= pagination.total;
    if (
      leaderboard.package !== board.package ||
      leaderboard.name !== board.name ||
      pagination.page !== page ||
      pagination.total !== total ||
      !Number.isSafeInteger(total) ||
      !Array.isArray(rows) ||
      !rows.length ||
      seen.size + rows.length > total
    ) {
      throw new Error('Invalid Terminal-Bench page.');
    }

    for (const { id, status, metadata, metrics } of rows) {
      if (!id || seen.has(id)) throw new Error('Invalid Terminal-Bench row.');
      seen.add(id);
      if (status !== 'display' || metadata.is_router) continue;
      const vendor = metadata.model_org.label;
      const agent = metadata.agent_display.label;
      if (agents.get(vendor) !== agent) continue;
      const label = metadata.model_display.label.toLowerCase().replaceAll(' ', '-');
      const model = vendor === 'Anthropic' && !label.startsWith('claude-') ? 'claude-' + label : label;
      const effort = metadata.reasoning_effort;
      if (!modelId.safeParse(model).success || !efforts.includes(effort)) continue;
      const score = result.parse({ agent, effort, accuracy: metrics.accuracy });

      // Use the highest tested effort, even when a lower setting scored better.
      if (!Object.hasOwn(models, model) || efforts.indexOf(effort) > efforts.indexOf(models[model].effort)) {
        models[model] = score;
      }
    }
    if (page === pagination.total_pages) break;
    if (
      !Number.isSafeInteger(pagination.total_pages) ||
      pagination.total_pages < page ||
      seen.size === total
    ) {
      throw new Error('Invalid Terminal-Bench pagination.');
    }
  }
  if (seen.size !== total) throw new Error('Incomplete Terminal-Bench results.');

  return snapshot.parse({ checked: new Date().toISOString().slice(0, 10), models });
}
