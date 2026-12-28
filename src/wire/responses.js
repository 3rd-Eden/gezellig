import { GatewayError } from '../errors.js';
import { emptyCollected, iterateEvents } from './events.js';
import { parseModel } from './model.js';
import { id, limitText, parseArgs, sse, stringifyArgs, textOf, usageCounts } from './text.js';
import { toolDefinition, toolMembers } from './tools.js';

/** Resolve prior conversation state and normalize Responses input and tools. */
export function parseResponses(body, memory) {
  const model = parseModel(body);

  const messages = [];
  if (body.previous_response_id != null) {
    if (typeof body.previous_response_id !== 'string' || body.previous_response_id.length === 0) {
      throw new GatewayError('previous_response_id is invalid.');
    }
    const prior = memory.get(body.previous_response_id);
    const incoming = normalizeInput(body.input);
    if (!prior && !incoming.some(message => message.role === 'tool')) {
      throw new GatewayError(`Unknown response: ${body.previous_response_id}`, {
        status: 404,
        code: 'response_not_found'
      });
    }
    if (prior) messages.push(...prior.messages);
    messages.push(...incoming);
  } else {
    messages.push(...normalizeInput(body.input));
  }

  const instructions = typeof body.instructions === 'string' ? body.instructions : '';
  if (
    instructions &&
    !messages.some(message => message.role === 'system' && message.content === instructions)
  ) {
    messages.unshift({ role: 'system', content: instructions });
  }
  if (!messages.some(message => message.role !== 'system')) {
    throw new GatewayError('input is required.');
  }

  const { tools, namespaces, customTools } = responseTools(body.tools);

  return {
    model,
    messages,
    tools,
    namespaces,
    customTools,
    toolChoice: parseToolChoice(body.tool_choice, tools, namespaces, customTools),
    maxOutputTokens: parseMaxOutputTokens(body.max_output_tokens),
    stream: body.stream === true || body.stream === 'true',
    previousResponseId: body.previous_response_id || null,
    instructions: instructions || null
  };
}

function normalizeInput(input) {
  if (input == null) return [];
  if (typeof input === 'string') return [{ role: 'user', content: input }];
  if (!Array.isArray(input)) throw new GatewayError('input must be a string or array.');
  const messages = [];
  for (const item of input) {
    if (typeof item === 'string') {
      messages.push({ role: 'user', content: item });
      continue;
    }
    if (!item || typeof item !== 'object') throw new GatewayError('Invalid input item.');
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      if (typeof item.call_id !== 'string' || !item.call_id) throw new GatewayError('call_id is required.');
      messages.push({
        role: 'tool',
        toolCallId: item.call_id,
        content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''),
        isError: item.is_error === true
      });
      continue;
    }
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      messages.push({
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: item.call_id,
            name: item.name,
            arguments: item.type === 'custom_tool_call' ? { input: item.input } : parseArgs(item.arguments)
          }
        ]
      });
      continue;
    }
    if (item.type === 'input_text') {
      messages.push({ role: 'user', content: item.text || '' });
      continue;
    }
    if (item.type === 'reasoning') continue;
    const role =
      item.role === 'assistant'
        ? 'assistant'
        : item.role === 'system' || item.role === 'developer'
          ? 'system'
          : 'user';
    messages.push({ role, content: textOf(item.content ?? item.text ?? '') });
  }

  return messages;
}

function parseMaxOutputTokens(value) {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new GatewayError('max_output_tokens is invalid.');
  }

  return value;
}

function parseToolChoice(choice, tools, namespaces, customTools) {
  if (choice == null) return { mode: 'auto' };
  if (typeof choice === 'string') {
    if (choice === 'auto' || choice === 'none' || choice === 'required') return { mode: choice };
    if (choice.length === 0) throw new GatewayError('tool_choice is invalid.');

    return functionChoice(choice, tools);
  }
  if (typeof choice === 'object' && !Array.isArray(choice) && ['function', 'custom'].includes(choice.type)) {
    const name = typeof choice.name === 'string' ? choice.name : choice.function?.name;
    if (typeof name !== 'string' || name.length === 0) throw new GatewayError('tool_choice is invalid.');

    if (choice.namespace) {
      for (const [alias, scope] of namespaces) {
        if (scope === choice.namespace && alias === name)
          return functionChoice(alias, tools, customTools, choice.type);
        if (scope.namespace === choice.namespace && scope.name === name)
          return functionChoice(alias, tools, customTools, choice.type);
      }
      throw new GatewayError('Unknown tool in the selected namespace.');
    }

    return functionChoice(name, tools, customTools, choice.type);
  }
  throw new GatewayError('tool_choice is invalid.');
}

function functionChoice(name, tools, customTools, type) {
  if (!tools.some(tool => tool.name === name)) throw new GatewayError(`Unknown tool: ${name}.`);
  if (type && (customTools.has(name) ? 'custom' : 'function') !== type) {
    throw new GatewayError(`Unknown ${type} tool: ${name}.`);
  }

  return { mode: 'function', name };
}

function responseTools(tools) {
  const entries = [];
  const counts = new Map();
  const flat = [];
  const aliases = new Set();
  const namespaces = new Map();
  const customTools = new Set();
  for (const group of Array.isArray(tools) ? tools : []) {
    const namespace = group?.type === 'namespace' ? group.name : null;
    for (const tool of namespace ? toolMembers(group) : [group]) {
      const parsed = toolDefinition(tool, 'responses');
      if (!parsed) continue;
      counts.set(parsed.name, (counts.get(parsed.name) ?? 0) + 1);
      entries.push({ parsed, namespace, custom: tool.type === 'custom' });
    }
  }

  // Two connectors can both expose a function such as get_profile.
  // Supply an unambiguous name to providers with a flat tool catalog.
  for (const { parsed, namespace, custom } of entries) {
    const name = parsed.name;
    if (namespace && counts.get(name) > 1) {
      parsed.name = namespace + '__' + name;
      namespaces.set(parsed.name, { name, namespace });
    } else if (namespace) namespaces.set(name, namespace);
    if (aliases.has(parsed.name)) {
      throw new GatewayError('Use unique tool names within each namespace.', { code: 'invalid_tool' });
    }
    aliases.add(parsed.name);
    if (custom) customTools.add(parsed.name);
    flat.push(parsed);
  }

  return { tools: flat, namespaces, customTools };
}

function toolItem(call, context, itemId, status) {
  const { name, namespace } = namedCall(call.name, context.namespaces);
  const custom = context.customTools?.has(call.name);
  const item = {
    type: custom ? 'custom_tool_call' : 'function_call',
    id: itemId || id(custom ? 'ctc_' : 'fc_'),
    call_id: call.id,
    name,
    ...(namespace && { namespace }),
    status
  };
  if (custom) {
    const input = parseArgs(call.arguments).input;
    if (typeof input !== 'string') throw new GatewayError('Invalid custom tool input.', { status: 502 });
    item.input = input;
  } else item.arguments = stringifyArgs(call.arguments);

  return item;
}

function namedCall(name, namespaces) {
  if (typeof name !== 'string') return { name };
  const qualified = namespaces?.get(name);
  if (qualified?.namespace) return qualified;
  const direct = namespaceFor(namespaces, name);
  if (direct) return { name, namespace: direct };
  const flattened = flattenedCall(name, namespaces);
  if (flattened) return flattened;

  return { name };
}

function flattenedCall(name, namespaces) {
  if (!name.includes('__')) return null;
  const parts = name.split('_');
  parts.shift();
  while (parts[0] === '') parts.shift();
  const candidate = parts.join('_');
  if (!candidate || candidate === name) return null;
  const namespace = namespaceFor(namespaces, candidate);
  if (!namespace) return null;

  return { name: candidate, namespace };
}

function namespaceFor(namespaces, name) {
  if (!namespaces || typeof name !== 'string' || !name) return '';
  const value = namespaces.get(name);

  return typeof value === 'string' ? value : '';
}

/** Build the public Responses object with text and client tool calls. */
export function responseObject(collected, context) {
  const raw = collected.text || '';
  const text = outputText(collected, context.maxOutputTokens);
  const failed = collected.finish === 'error' && !raw && collected.toolCalls.length === 0;
  const incomplete = context.nativeLimit && collected.finish === 'length';
  collected.text = text;
  const output = [];
  if (collected.reasoning) {
    output.push({
      type: 'reasoning',
      id: id('rs_'),
      summary: [{ type: 'summary_text', text: collected.reasoning }]
    });
  }
  if (text || collected.toolCalls.length === 0) {
    output.push({
      type: 'message',
      id: id('msg_'),
      role: 'assistant',
      status: 'completed',
      content: [
        {
          type: 'output_text',
          text,
          annotations: []
        }
      ]
    });
  }
  for (const call of collected.toolCalls) {
    output.push(toolItem(call, context, null, 'completed'));
  }

  const counts = usageCounts(collected.usage);

  return {
    id: context.id || id('resp_'),
    object: 'response',
    created_at: context.createdAt || Math.floor(Date.now() / 1000),
    status: failed ? 'failed' : incomplete ? 'incomplete' : 'completed',
    incomplete_details: incomplete ? { reason: 'max_output_tokens' } : null,
    error: failed ? { message: 'Provider run failed', code: 'api_error' } : null,
    model: context.model,
    instructions: context.instructions,
    previous_response_id: context.previousResponseId,
    output,
    usage: {
      input_tokens: counts.input_tokens,
      output_tokens: counts.output_tokens,
      total_tokens: counts.total_tokens
    }
  };
}

function shell(context, status, output = []) {
  return {
    id: context.id,
    object: 'response',
    created_at: context.createdAt,
    status,
    error: null,
    model: context.model,
    instructions: context.instructions,
    previous_response_id: context.previousResponseId,
    output
  };
}

/** Stream a Responses turn and preserve the same output IDs through completion. */
export async function* responseChunks(events, context) {
  const collected = emptyCollected();
  const items = [];
  let sequence = 0;
  const chunk = (name, data) => {
    if (name === 'response.output_item.added') items.push(data.item);

    return sse(name, { ...data, sequence_number: (sequence += 1) });
  };
  yield chunk('response.created', {
    type: 'response.created',
    response: shell(context, 'in_progress')
  });
  yield chunk('response.in_progress', {
    type: 'response.in_progress',
    response: shell(context, 'in_progress')
  });

  let textIndex = -1;
  let textId = '';
  let reasoningIndex = -1;
  let outputIndex = -1;
  let streamed = '';
  const cap = context.maxOutputTokens ?? null;
  let tokenStop = false;

  const visibleDelta = final => {
    const next = limitText(final ? stripThink(collected.text) : visiblePrefix(collected.text), cap);
    if (!next.startsWith(streamed)) return '';
    const delta = next.slice(streamed.length);
    streamed = next;

    return delta;
  };

  function* emitText(delta) {
    if (!delta) return;
    if (textIndex === -1) {
      outputIndex += 1;
      textIndex = outputIndex;
      textId = id('msg_');
      yield chunk('response.output_item.added', {
        type: 'response.output_item.added',
        output_index: textIndex,
        item: {
          type: 'message',
          id: textId,
          role: 'assistant',
          status: 'in_progress',
          content: []
        }
      });
      yield chunk('response.content_part.added', {
        type: 'response.content_part.added',
        item_id: textId,
        output_index: textIndex,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] }
      });
    }
    yield chunk('response.output_text.delta', {
      type: 'response.output_text.delta',
      item_id: textId,
      output_index: textIndex,
      content_index: 0,
      delta
    });
  }

  for await (const { event } of iterateEvents(events)) {
    if (event.type === 'reasoning' && event.text) {
      collected.reasoning += event.text;
      if (reasoningIndex === -1) {
        outputIndex += 1;
        reasoningIndex = outputIndex;
        yield chunk('response.output_item.added', {
          type: 'response.output_item.added',
          output_index: reasoningIndex,
          item: { type: 'reasoning', id: id('rs_'), summary: [] }
        });
      }
      yield chunk('response.reasoning_summary_text.delta', {
        type: 'response.reasoning_summary_text.delta',
        output_index: reasoningIndex,
        delta: event.text
      });
    } else if (event.type === 'text' && event.text) {
      if (tokenStop) continue;
      collected.text += event.text;
      yield* emitText(visibleDelta(false));
    } else if (event.type === 'tool_call') {
      collected.toolCalls.push(event);
      outputIndex += 1;
      const item = toolItem(event, context, null, 'in_progress');
      const custom = item.type === 'custom_tool_call';
      const key = custom ? 'input' : 'arguments';
      const prefix = custom ? 'response.custom_tool_call_input' : 'response.function_call_arguments';
      const info = { item_id: item.id, output_index: outputIndex };
      yield chunk('response.output_item.added', {
        type: 'response.output_item.added',
        output_index: outputIndex,
        item: { ...item, [key]: '' }
      });
      yield chunk(prefix + '.delta', { type: prefix + '.delta', ...info, delta: item[key] });
      yield chunk(prefix + '.done', { type: prefix + '.done', ...info, [key]: item[key] });
    } else if (event.type === 'usage') {
      collected.usage = event;
      if (cap != null && Number(event.output_tokens) >= cap) tokenStop = true;
    } else if (event.type === 'done') {
      collected.finish = event.finish_reason || 'stop';
    }
  }

  yield* emitText(visibleDelta(true));
  const revealed = outputText(collected, cap);
  if (revealed.startsWith(streamed)) yield* emitText(revealed.slice(streamed.length));

  const body = responseObject(collected, context);
  // Keep the IDs and order from output_item.added through retrieval.
  const key = item => item.type + '/' + (item.call_id || '');
  const completed = new Map(body.output.map(item => [key(item), item]));
  body.output = items.map(start => ({ ...completed.get(key(start)), id: start.id }));
  context.onComplete?.(body, collected);
  if (textIndex !== -1) {
    yield chunk('response.output_text.done', {
      type: 'response.output_text.done',
      item_id: textId,
      output_index: textIndex,
      content_index: 0,
      text: collected.text
    });
    yield chunk('response.content_part.done', {
      type: 'response.content_part.done',
      item_id: textId,
      output_index: textIndex,
      content_index: 0,
      part: { type: 'output_text', text: collected.text, annotations: [] }
    });
  }
  for (const [index, item] of body.output.entries()) {
    yield chunk('response.output_item.done', {
      type: 'response.output_item.done',
      output_index: index,
      item
    });
  }
  const finalEvent = body.status === 'incomplete' ? 'response.incomplete' : 'response.completed';
  yield chunk(finalEvent, { type: finalEvent, response: body });

  return body;
}

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

function outputText(collected, cap = null) {
  const text = limitText(stripThink(collected.text || ''), cap);
  if (text) return text;
  if (collected.toolCalls.length > 0) return '';
  if (collected.reasoning) return limitText(collected.reasoning, cap);
  if (collected.finish === 'error') return '';
  if (cap === 0) return '';

  return ' ';
}

function stripThink(text) {
  return text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '');
}

function visiblePrefix(text) {
  const raw = text || '';
  let kept = '';
  let index = 0;
  while (index < raw.length) {
    const open = findTag(raw, THINK_OPEN, index);
    if (open === -1) {
      const rest = raw.slice(index);
      const hold = holdPrefix(rest, THINK_OPEN);
      kept += rest.slice(0, rest.length - hold);
      break;
    }
    kept += raw.slice(index, open);
    const close = findTag(raw, THINK_CLOSE, open + THINK_OPEN.length);
    if (close === -1) break;
    index = close + THINK_CLOSE.length;
  }

  return kept;
}

function findTag(text, tag, from) {
  const pattern = tag === THINK_CLOSE ? /<\/think>/i : /<think>/i;
  const match = pattern.exec(text.slice(from));

  return match ? from + match.index : -1;
}

function holdPrefix(text, tag) {
  const max = Math.min(tag.length - 1, text.length);
  for (let size = max; size > 0; size -= 1) {
    if (text.slice(-size).toLowerCase() === tag.slice(0, size)) return size;
  }

  return 0;
}
