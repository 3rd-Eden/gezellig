import { addAbortListener } from 'node:events';
import { signedOut } from './subscription.js';

const models = [
  { id: 'gpt-5.4-nano', provider: 'openai-completion', description: 'Short coding tasks and tool calls.' },
  {
    id: 'gpt-4o-mini',
    provider: 'openai-completion',
    description: 'Fast text generation and summarization.'
  },
  { id: 'gpt-5.4-mini', provider: 'openai-responses', description: 'Code changes and multi-step tasks.' },
  { id: 'gemini-3.1-flash-lite', provider: 'gemini', description: 'Fast text processing and extraction.' },
  { id: 'gemini-2.5-flash', provider: 'gemini', description: 'Long-context analysis and tool calls.' }
];

/** Use Puter's monthly account credit through the Node SDK. Its OpenAI endpoint requires a paid plan. */
export const puter = {
  name: 'puter',
  label: 'Puter',
  setup:
    'Run gezellig puter key with an API token from puter.com/dashboard#account. This uses monthly Puter credits.',
  billing: 'account',
  note: 'Uses Puter account credits',
  models,
  async connect(key) {
    const { init } = await import('@heyputer/puter.js/src/init.cjs');
    const client = init();
    if (client.APIOrigin !== 'https://api.puter.com') throw new Error('Invalid Puter origin.');
    client.setAuthToken(key);

    return client;
  },
  async allowance(client, signal) {
    signal.throwIfAborted();
    const [usage, catalog] = await Promise.all([client.auth.getMonthlyUsage(), client.ai.listModels()]);
    signal.throwIfAborted();
    const { monthUsageAllowance: total, remaining: left } = usage.allowanceInfo ?? {};
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(left) || left < 0 || left > total)
      return signedOut('Could not confirm monthly credits. ' + this.setup);

    const supported = models.filter(model =>
      catalog.some(
        item =>
          model.id === item.id &&
          model.provider === item.provider &&
          item.tool_call === true &&
          item.modalities?.input?.includes('text') &&
          item.modalities?.output?.includes('text')
      )
    );

    return {
      configured: true,
      available: left > 0,
      windows: [{ remaining: 100 * (left / total), minutes: 43200 }],
      detail: 'Monthly account credits, explicit model only',
      models: supported
    };
  },
  async complete(client, { tool_choice: choice, ...body }, turn, signal) {
    // The high-level SDK drops fallback. Its driver accepts the same arguments with fallback disabled.
    signal.throwIfAborted();
    const stream = await client.drivers.call('puter-chat-completion', 'complete', {
      ...body,
      provider: models.find(model => model.id === body.model).provider,
      stream: true,
      fallback: false,
      refusalFallback: false,
      normalize: true,
      tool_choice:
        choice?.type === 'function'
          ? { type: 'tool', name: choice.function.name }
          : choice && { type: choice === 'required' ? 'any' : choice }
    });
    if (!stream?.[Symbol.asyncIterator]) throw stream?.error ?? new Error('Puter declined the request.');
    const abort = addAbortListener(signal, function cancel() {
      stream.return?.().catch(function alreadyClosed() {});
    });
    const message = { role: 'assistant', content: '', tool_calls: [], reasoning_details: [] };
    let finish;
    let usage;
    try {
      for await (const chunk of stream) {
        signal.throwIfAborted();
        if (chunk.type === 'error') throw chunk.error ?? chunk;
        if (chunk.type === 'text') {
          message.content += chunk.text;
          turn.write(chunk.text);
        }
        if (chunk.type === 'reasoning_detail') message.reasoning_details.push(chunk.detail);
        if (chunk.type === 'tool_use') {
          message.tool_calls.push({
            type: 'function',
            id: chunk.id,
            function: { name: chunk.name, arguments: JSON.stringify(chunk.input) },
            extra_content: chunk.extra_content
          });
        }
        if (chunk.type === 'usage') {
          finish = chunk.finish_reason;
          const totals = chunk.usageDetails;
          usage = totals
            ? {
                prompt_tokens: totals.inputTokens + (totals.cacheReadTokens ?? 0),
                completion_tokens: totals.outputTokens
              }
            : chunk.usage;
        }
      }
    } finally {
      abort[Symbol.dispose]();
    }
    signal.throwIfAborted();

    return { message, finish_reason: finish, usage };
  }
};
