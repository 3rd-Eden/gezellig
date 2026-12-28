import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INFER_TIMEOUT_MS } from '../constants.js';
import { GatewayError } from '../errors.js';
import { limitText } from '../wire/text.js';

const instructions = 'Answer the user directly. Use only tools supplied for this conversation.';

/**
 * Keep the provider run alive while the editor executes a tool. Each HTTP
 * request gets its own output stream and cancellation signal.
 */
export function agentTurns(run, { parkTimeoutMs = INFER_TIMEOUT_MS, scratchDir, limitOutput = true } = {}) {
  const active = new Set();

  function pendingRun({ messages, model }) {
    const ids = [];
    for (const message of messages) {
      if (message.role === 'tool') ids.push(message.toolCallId);
    }

    return (
      ids.length &&
      [...active].find(session => session.model === model && ids.some(id => session.pending.get(id)?.sent))
    );
  }

  async function infer(request, { signal, scope } = {}) {
    const { messages, model } = request;
    const cap = request.maxOutputTokens;
    if (cap != null && (!Number.isSafeInteger(cap) || cap < 0))
      throw new GatewayError('max_output_tokens is invalid.');
    const previous = pendingRun(request);
    if (previous) {
      const results = messages.filter(
        item => item.role === 'tool' && previous.pending.get(item.toolCallId)?.sent
      );
      const sent = [...previous.pending.values()].filter(call => call.sent).length;
      if (
        previous.output ||
        results.length !== sent ||
        new Set(results.map(item => item.toolCallId)).size !== sent
      ) {
        throw new GatewayError('Send all pending tool results together.');
      }
      const stream = previous.attach(signal, cap);
      for (const result of results) {
        previous.pending.get(result.toolCallId)?.resolve(result);
        previous.pending.delete(result.toolCallId);
      }
      if (previous.calls.length) setImmediate(() => previous.park());

      return stream;
    }

    const prompt = promptFrom(messages);
    if (!model || !prompt.trim()) throw new GatewayError('messages is required.');
    let tools = Array.isArray(request.tools) ? request.tools : [];
    const choice = request.toolChoice;
    if (choice?.mode === 'none') tools = [];
    else if (choice?.mode === 'function') {
      tools = tools.filter(tool => tool?.name === choice.name);
      if (!choice.name || !tools.length) throw new GatewayError(`Unknown tool: ${choice.name}.`);
    } else if (choice?.mode != null && !['auto', 'required'].includes(choice.mode)) {
      throw new GatewayError('tool_choice is invalid.');
    }
    const systemParts = [];
    for (const message of messages) {
      if (message.role === 'system' && message.content) systemParts.push(message.content);
    }
    let system = systemParts.join('\n\n') || instructions;
    if (['required', 'function'].includes(request.toolChoice?.mode)) {
      if (!tools.length) throw new GatewayError('A required tool choice needs at least one tool.');
      system += '\n\nCall one of the supplied tools before giving a final answer.';
    }
    const session = new Turn(model, parkTimeoutMs);
    session.scope = scope ? { ...scope } : undefined;
    session.limitOutput = limitOutput;
    const stream = session.attach(signal, cap);
    active.add(session);
    session.task = execute(session, {
      model,
      tools,
      system,
      prompt,
      messages,
      toolChoice: request.toolChoice,
      automatic: request.automatic,
      customTools: request.customTools,
      namespaces: request.namespaces,
      scope: session.scope
    });

    return stream;
  }

  async function execute(session, request) {
    let cwd;
    try {
      session.signal.throwIfAborted();
      cwd = scratchDir === false ? null : scratchDir ? await scratchDir() : await mkdtemp(join(tmpdir(), 'gezellig-'));
      session.signal.throwIfAborted();
      await run({ ...request, cwd, turn: session, signal: session.signal });
      session.finish();
    } catch (error) {
      session.abort(
        error instanceof GatewayError
          ? error
          : new GatewayError('Provider request failed. Run gezellig doctor.', {
              status: 502,
              type: 'api_error'
            })
      );
    } finally {
      if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      active.delete(session);
    }
  }

  async function dispose() {
    await Promise.all(
      [...active].map(function stop(session) {
        session.abort(new GatewayError('Gateway closed.', { status: 503 }));

        return session.task;
      })
    );
  }

  return { infer, dispose, pendingRun };
}

class Turn {
  pending = new Map();
  calls = [];
  controller = new AbortController();
  signal = this.controller.signal;

  constructor(model, timeout) {
    this.model = model;
    this.timeout = timeout;
  }

  attach(signal, cap) {
    clearTimeout(this.timer);
    this.cap = cap;
    this.text = '';
    this.count = 0;
    this.truncated = false;
    this.usage = null;
    const stream = new ReadableStream({
      start: output => {
        this.output = output;
      },
      cancel: () => this.abort()
    });
    const abort = () => this.abort();
    this.detach = () => signal?.removeEventListener('abort', abort);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });

    return stream;
  }

  write(text) {
    if (!this.output || !text) return;
    if (this.limitOutput && this.cap != null && this.count >= this.cap) {
      this.truncated = true;

      return;
    }
    const next =
      !this.limitOutput || this.cap == null
        ? text
        : limitText(this.text + text, this.cap).slice(this.text.length);
    if (next.length < text.length) this.truncated = true;
    if (!next) return;
    this.text += next;
    this.output.enqueue({ type: 'text', text: next });
  }

  tokens(usage) {
    if (!usage) return;
    this.usage = {
      type: 'usage',
      input_tokens: Number(usage.inputTokens ?? usage.input_tokens) || 0,
      output_tokens: Number(usage.outputTokens ?? usage.output_tokens) || 0
    };
  }

  call(name, args, id = 'call_' + randomUUID()) {
    this.signal.throwIfAborted();
    if (this.pending.has(id)) throw new GatewayError('Duplicate provider tool call.', { status: 502 });
    const result = Promise.withResolvers();
    this.pending.set(id, result);
    this.calls.push({ type: 'tool_call', id, name, arguments: args });
    if (this.calls.length === 1) setImmediate(() => this.park());

    return result.promise;
  }

  park() {
    if (!this.output || !this.calls.length) return;
    for (const call of this.calls) {
      this.pending.get(call.id).sent = true;
      this.output.enqueue(call);
    }
    this.calls.length = 0;
    this.finish('tool_calls');
    this.timer = setTimeout(() => this.abort(), this.timeout);
    this.timer.unref();
  }

  finish(reason = this.truncated ? 'length' : 'stop') {
    if (!this.output) return;
    this.detach();
    if (this.usage) this.output.enqueue(this.usage);
    this.output.enqueue({ type: 'done', finish_reason: reason });
    this.output.close();
    this.output = null;
  }

  abort(error = new GatewayError('Request aborted.', { status: 499, type: 'api_error' })) {
    if (this.signal.aborted) return;
    this.detach();
    clearTimeout(this.timer);
    this.controller.abort(error);
    for (const result of this.pending.values()) result.reject(error);
    this.pending.clear();
    this.output?.error(error);
    this.output = null;
  }
}

function promptFrom(messages) {
  const turns = messages.filter(message => message.role !== 'system');
  if (turns.length === 1 && turns[0].role === 'user' && !turns[0].toolCalls?.length) {
    return turns[0].content || '';
  }

  return turns.map(renderTurn).filter(Boolean).join('\n\n');
}

function renderTurn(message) {
  if (message.role === 'tool') {
    const kind = message.isError ? 'Tool error result' : 'Tool result';

    return `${kind} (${message.toolCallId}):\n${message.content}`;
  }
  if (message.role === 'assistant') {
    const calls = (message.toolCalls || []).map(
      call => `Tool call ${call.id} ${call.name} ${JSON.stringify(call.arguments ?? {})}`
    );

    return ['Assistant:', message.content, ...calls].filter(Boolean).join('\n');
  }

  return `User:\n${message.content}`;
}
