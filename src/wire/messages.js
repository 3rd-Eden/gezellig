import { GatewayError } from '../errors.js';
import { emptyCollected, iterateEvents } from './events.js';
import { parseModel, requireMessages } from './model.js';
import { id, parseArgs, sse, textOf, usageCounts } from './text.js';
import { toolDefinition } from './tools.js';

/** Normalize Anthropic text, tool use and tool results for the selected provider. */
export function parseMessages(body) {
  const model = parseModel(body);
  requireMessages(body);

  const messages = [];
  if (body.system != null && body.system !== '') {
    messages.push({ role: 'system', content: textOf(body.system) });
  }
  for (const message of body.messages) messages.push(...flatten(message));
  if (!messages.some(message => message.role !== 'system')) {
    throw new GatewayError('messages is required.');
  }

  const tools = [];
  for (const tool of Array.isArray(body.tools) ? body.tools : []) {
    const definition = toolDefinition(tool, 'messages');
    if (definition) tools.push(definition);
  }
  const choice = body.tool_choice;
  let toolChoice;
  if (choice?.type === 'none') toolChoice = { mode: 'none' };
  else if (choice?.type === 'any') toolChoice = { mode: 'required' };
  else if (choice?.type === 'tool' && tools.some(tool => tool.name === choice.name)) {
    toolChoice = { mode: 'function', name: choice.name };
  } else if (choice != null && choice.type !== 'auto') throw new GatewayError('tool_choice is invalid.');
  if (body.max_tokens != null && (!Number.isSafeInteger(body.max_tokens) || body.max_tokens < 1)) {
    throw new GatewayError('max_tokens is invalid.');
  }

  return {
    model,
    messages,
    tools,
    toolChoice,
    maxOutputTokens: body.max_tokens,
    stream: body.stream === true || body.stream === 'true'
  };
}

function flatten(message) {
  if (!message || typeof message !== 'object') throw new GatewayError('Invalid message.');
  // Claude Code also sends reminders after a user message.
  if (message.role === 'system') {
    if (Array.isArray(message.content) && message.content.some(block => block?.type !== 'text')) {
      throw new GatewayError('Only text is supported in system messages.');
    }

    return [{ role: 'system', content: textOf(message.content) }];
  }
  if (message.role !== 'user' && message.role !== 'assistant') {
    throw new GatewayError(`Unsupported message role: ${message.role}`);
  }
  if (!Array.isArray(message.content)) {
    return [{ role: message.role, content: textOf(message.content) }];
  }

  const text = [];
  const toolCalls = [];
  const results = [];
  for (const block of message.content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') text.push(block.text || '');
    else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id,
        name: block.name,
        arguments: parseArgs(block.input)
      });
    } else if (block.type === 'tool_result') {
      results.push({
        role: 'tool',
        toolCallId: block.tool_use_id,
        content: textOf(block.content),
        isError: block.is_error === true
      });
    }
  }

  const messages = [];
  if (message.role === 'assistant' || text.length || toolCalls.length) {
    messages.push({
      role: message.role,
      content: text.join(''),
      toolCalls
    });
  }
  messages.push(...results);

  return messages;
}

function stopReason(finish) {
  if (finish === 'tool_calls') return 'tool_use';
  if (finish === 'length') return 'max_tokens';

  return 'end_turn';
}

function contentBlocks(collected) {
  const blocks = [];
  if (collected.reasoning) blocks.push({ type: 'thinking', thinking: collected.reasoning });
  if (collected.text || (blocks.length === 0 && collected.toolCalls.length === 0)) {
    blocks.push({ type: 'text', text: collected.text });
  }
  for (const call of collected.toolCalls) {
    blocks.push({
      type: 'tool_use',
      id: call.id,
      name: call.name,
      input: parseArgs(call.arguments)
    });
  }

  return blocks;
}

/** Build an Anthropic Messages reply with usage and a terminal stop reason. */
export function messageObject(collected, model, messageId = id('msg_')) {
  const counts = usageCounts(collected.usage);

  return {
    id: messageId,
    type: 'message',
    role: 'assistant',
    model,
    content: contentBlocks(collected),
    stop_reason: stopReason(collected.finish),
    stop_sequence: null,
    usage: {
      input_tokens: counts.input_tokens,
      output_tokens: counts.output_tokens
    }
  };
}

/** Stream Anthropic content blocks, tool requests and the stop reason. */
export async function* messageChunks(events, model) {
  const messageId = id('msg_');
  let collected = emptyCollected();
  yield sse('message_start', {
    type: 'message_start',
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 }
    }
  });

  let index = -1;
  let open = null;

  for await (const entry of iterateEvents(events)) {
    const { event } = entry;
    collected = entry.collected;
    if ((event.type === 'reasoning' || event.type === 'text') && event.text) {
      const kind = event.type === 'reasoning' ? 'thinking' : 'text';
      if (open !== kind) {
        if (open) yield sse('content_block_stop', { type: 'content_block_stop', index });
        index += 1;
        open = kind;
        const content_block = kind === 'thinking' ? { type: kind, thinking: '' } : { type: kind, text: '' };
        yield sse('content_block_start', { type: 'content_block_start', index, content_block });
      }
      const delta =
        kind === 'thinking'
          ? { type: 'thinking_delta', thinking: event.text }
          : { type: 'text_delta', text: event.text };
      yield sse('content_block_delta', { type: 'content_block_delta', index, delta });
    } else if (event.type === 'tool_call') {
      if (open) yield sse('content_block_stop', { type: 'content_block_stop', index });
      index += 1;
      open = 'tool';
      yield sse('content_block_start', {
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id: event.id, name: event.name, input: {} }
      });
      yield sse('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(parseArgs(event.arguments)) }
      });
    }
  }

  if (open) {
    yield sse('content_block_stop', { type: 'content_block_stop', index });
  } else if (index === -1) {
    yield sse('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' }
    });
    yield sse('content_block_stop', { type: 'content_block_stop', index: 0 });
  }

  const counts = usageCounts(collected.usage);
  yield sse('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason(collected.finish), stop_sequence: null },
    usage: { output_tokens: counts.output_tokens, input_tokens: counts.input_tokens }
  });
  yield sse('message_stop', { type: 'message_stop' });
}
