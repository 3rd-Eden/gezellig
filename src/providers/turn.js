import { GatewayError } from '../errors.js';
import { providerNotConfigured, supportsClientTools } from './interface.js';
import { PlatformPreflightError } from './openai.js';
import { checkAllowance } from './subscription.js';

/** Tell a client how to find a routable model. */
export function unknownModel(model) {
  return new GatewayError(`Unknown model: ${model}. Run gezellig models and use a provider/model ID.`, {
    status: 404,
    code: 'model_not_found'
  });
}

/**
 * Commit to a provider on its first event. A retry after that point can
 * duplicate a tool call or send part of a conversation to the wrong account.
 */
export async function startTurn(routes, candidates, parsed, signal, automatic, previous) {
  const input = {
    messages: parsed.messages,
    tools: parsed.tools,
    namespaces: parsed.namespaces,
    customTools: parsed.customTools,
    toolChoice: parsed.toolChoice,
    maxOutputTokens: parsed.maxOutputTokens
  };
  if (parsed.tool_choice) {
    input.toolChoice =
      typeof parsed.tool_choice === 'string'
        ? { mode: parsed.tool_choice }
        : { mode: 'function', name: parsed.tool_choice.function.name };
  }
  if (parsed.max_tokens || parsed.max_completion_tokens) {
    input.maxOutputTokens = Math.min(parsed.max_tokens ?? Infinity, parsed.max_completion_tokens ?? Infinity);
  }
  const names = new Set();
  for (const tool of input.tools) {
    if (typeof tool.name !== 'string' || /[\s\u0000-\u001f]/u.test(tool.name) || names.has(tool.name)) {
      throw new GatewayError('Use a unique tool name without spaces or control characters.', {
        code: 'invalid_tool'
      });
    }
    names.add(tool.name);
  }
  const pending = candidates.filter(({ provider, upstream }) =>
    provider.pendingRun?.({ ...input, model: upstream })
  );
  if (pending.length > 1 || (automatic && !pending.length && parsed.messages.at(-1)?.role === 'tool')) {
    throw new GatewayError('No matching tool call for this route. Start a new turn.', {
      status: 400,
      code: 'tool_session_missing'
    });
  }
  const resumed = pending.length > 0;
  let failure;
  let codexCapped = false;
  for (const candidate of resumed ? pending : candidates) {
    signal.throwIfAborted();
    const { provider, name, upstream } = candidate;
    if (automatic && provider.billing === 'platform' && !previous?.target && !resumed && !codexCapped)
      continue;

    const scope = previous?.scope ?? {};
    const stream = new ProviderStream();
    try {
      await stream.open(routes, candidate, input, { automatic, resumed, signal, scope });
    } catch (error) {
      // The client can leave while a shared account check is still running.
      if (!stream.dispatched) signal.throwIfAborted();
      if (name === 'codex' && error instanceof GatewayError && error.code === 'codex_usage_limit')
        codexCapped = true;
      if (!automatic || previous?.target || resumed || signal.aborted || !(error instanceof GatewayError))
        throw error;

      const localRefusal = provider.billing === 'platform' && error instanceof PlatformPreflightError;
      const retryable = [
        'provider_not_configured',
        'quota_exhausted',
        'quota_unknown',
        'model_not_found',
        'tools_unsupported',
        'codex_usage_limit'
      ];
      if (!localRefusal && !retryable.includes(error.code) && (stream.dispatched || error.statusCode !== 503))
        throw error;
      if (!failure || failure.code === 'tools_unsupported' || error.statusCode === 429) failure = error;
      continue;
    }

    return {
      events: stream.events(),
      target: name + '/' + upstream,
      scope,
      billing: provider.billing ?? 'external',
      nativeLimit: provider.nativeLimit ?? (provider.billing === 'platform'),
      resumed
    };
  }
  throw failure ?? unknownModel(parsed.model);
}

class ProviderStream {
  dispatched = false;

  async open(routes, { provider, name, upstream }, input, { automatic, resumed, signal, scope }) {
    if (!resumed) {
      if (input.tools.length && input.toolChoice?.mode !== 'none' && !(await supportsClientTools(provider))) {
        throw new GatewayError(`${name} accepts text only. Choose a tool-capable model.`, {
          code: 'tools_unsupported'
        });
      }
      if (provider.status && automatic && provider.billing !== 'platform')
        checkAllowance(name, await provider.status(), upstream);
      else if (!provider.status && !(await provider.configured())) throw providerNotConfigured(name);
    }

    signal.throwIfAborted();
    this.dispatched = true;
    const { value, error } = await routes.exec(
      'infer',
      name,
      { ...input, model: upstream, automatic },
      { signal, scope }
    );
    if (error) throw error;
    this.iterator = value?.[Symbol.asyncIterator]?.();
    this.first = await this.iterator?.next();
    if (!this.first || this.first.done)
      throw new GatewayError('Provider returned no stream.', { status: 502, type: 'api_error' });
  }

  async *events() {
    try {
      yield this.first.value;
      for (;;) {
        const next = await this.iterator.next();
        if (next.done) return;
        yield next.value;
      }
    } finally {
      await this.iterator.return?.();
    }
  }
}
