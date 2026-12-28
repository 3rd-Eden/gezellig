import { encode } from 'eventsource-encoder';
import * as z from 'zod/mini';
import { GatewayError } from '../errors.js';
import { emptyCollected, iterateEvents } from './events.js';
import { parseModel, requireMessages } from './model.js';
import { CHARS_PER_TOKEN, id, parseArgs, sse, stringifyArgs, textOf, usageCounts } from './text.js';
import { toolDefinition, toolMembers } from './tools.js';

/** Normalize a Chat Completions request and check its controls and tool choice. */
export function parseChat(body) {
  const model = parseModel(body);
  requireMessages(body);

  const tools = [];
  for (const tool of Array.isArray(body.tools) ? body.tools : []) {
    for (const member of tool?.type === 'namespace' ? toolMembers(tool) : [tool]) {
      const parsed = toolDefinition(member, 'chat');
      if (parsed) tools.push(parsed);
    }
  }

  const choice = body.tool_choice;
  let toolChoice;
  if (choice === 'none' || choice === 'auto' || choice === 'required') toolChoice = choice;
  else if (choice != null) {
    const name = typeof choice === 'string'
      ? choice
      : choice && typeof choice === 'object' && !Array.isArray(choice) &&
          (choice.type == null || choice.type === 'function')
        ? choice.function?.name ?? choice.name
        : '';
    if (typeof name !== 'string' || !name) throw new GatewayError('tool_choice is invalid.');
    if (!tools.some(tool => tool.name === name)) throw new GatewayError(`Unknown tool: ${name}.`);
    toolChoice = { type: 'function', function: { name } };
  }

  const request = {
    model,
    messages: body.messages.flatMap(function flattenMessage(message) {
      if (!message || typeof message !== 'object') throw new GatewayError('Invalid message.');
      const role = message.role === 'developer' ? 'system' : message.role;
      if (!['system', 'user', 'assistant', 'tool'].includes(role)) {
        throw new GatewayError(`Unsupported message role: ${message.role}`);
      }
      if (role === 'tool') {
        if (typeof message.tool_call_id !== 'string' || message.tool_call_id.length === 0) {
          throw new GatewayError('tool_call_id is required.');
        }

        return [
          {
            role: 'tool',
            toolCallId: message.tool_call_id,
            content: textOf(message.content),
            isError: message.is_error === true
          }
        ];
      }

      const toolCalls = Array.isArray(message.tool_calls)
        ? message.tool_calls.flatMap(function readCall(call) {
            const name = call.function?.name;

            return name ? [{ id: call.id, name, arguments: parseArgs(call.function?.arguments) }] : [];
          })
        : [];

      return [{ role, content: textOf(message.content), toolCalls }];
    }),
    tools: toolChoice === 'none'
      ? []
      : toolChoice?.type === 'function'
        ? tools.filter(tool => tool.name === toolChoice.function.name)
        : tools,
    stream: body.stream === true || body.stream === 'true'
  };
  for (const [key, schema] of chatControls) {
    const value = body[key];
    if (value == null) continue;
    if (!z.safeParse(schema, value).success) throw new GatewayError(`${key} is invalid.`);
    request[key] = key === 'stop' && Array.isArray(value) ? value.slice() : value;
  }
  if (toolChoice !== undefined) request.tool_choice = toolChoice;

  return request;
}


const number = z.number();
const positiveInteger = z.int().check(z.gte(1));
const string = z.string();
const stop = z.union([string, z.array(string)]);
const object = z.custom(value => typeof value === 'object' && !Array.isArray(value));
const chatControls = [
  ['temperature', number],
  ['top_p', number],
  ['n', number],
  ['stop', stop],
  ['seed', number],
  ['user', string],
  ['max_tokens', positiveInteger],
  ['max_completion_tokens', positiveInteger],
  ['presence_penalty', number],
  ['frequency_penalty', number],
  ['response_format', object],
  ['stream_options', object]
];

/** Apply the smaller Chat Completions output limit without cutting tool results. */
export async function* limitAssistantText(events, request) {
  const caps = [request?.max_tokens, request?.max_completion_tokens].filter(
    value => Number.isSafeInteger(value) && value > 0
  );
  const limit = caps.length ? Math.min(...caps) * CHARS_PER_TOKEN : undefined;
  if (limit == null) {
    yield* events;

    return;
  }

  let remaining = limit;
  let truncated = false;
  let sawDone = false;
  for await (const event of events) {
    if (event?.type === 'text' && event.text) {
      if (remaining <= 0) {
        truncated = true;
        continue;
      }
      if (event.text.length > remaining) {
        const text = event.text.slice(0, remaining);
        remaining = 0;
        truncated = true;
        yield { ...event, text };
        continue;
      }
      remaining -= event.text.length;
      yield event;
      continue;
    }
    if (event?.type === 'done') {
      sawDone = true;
      if (truncated && event.finish_reason !== 'tool_calls' && event.finish_reason !== 'error') {
        yield { ...event, finish_reason: 'length' };
      } else {
        yield event;
      }
      continue;
    }
    yield event;
  }
  if (truncated && !sawDone) yield { type: 'done', finish_reason: 'length' };
}

function finishReason(finish) {
  if (finish === 'tool_calls') return 'tool_calls';
  if (finish === 'length') return 'length';

  return 'stop';
}

/** Build a Chat Completions reply from the completed provider events. */
export function chatCompletion(collected, model) {
  const created = Math.floor(Date.now() / 1000);
  const message = {
    role: 'assistant',
    content: collected.text ? collected.text : null
  };
  if (collected.reasoning) message.reasoning_content = collected.reasoning;
  if (collected.toolCalls.length) {
    message.tool_calls = collected.toolCalls.map(call => ({
      id: call.id,
      type: 'function',
      function: {
        name: call.name,
        arguments: stringifyArgs(call.arguments)
      }
    }));
  }
  const counts = usageCounts(collected.usage);

  return {
    id: id('chatcmpl-'),
    object: 'chat.completion',
    created,
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishReason(collected.finish)
      }
    ],
    usage: {
      prompt_tokens: counts.input_tokens,
      completion_tokens: counts.output_tokens,
      total_tokens: counts.total_tokens
    }
  };
}

/** Stream Chat Completions chunks with tool indexes and a final usage count. */
export async function* chatChunks(events, model) {
  const completion = id('chatcmpl-');
  const created = Math.floor(Date.now() / 1000);
  let collected = emptyCollected();
  let roleSent = false;
  let toolIndex = 0;

  const chunk = (delta, finish = null, extra) =>
    sse(null, {
      id: completion,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...extra
    });

  for await (const entry of iterateEvents(events)) {
    const { event } = entry;
    collected = entry.collected;
    if (event.type === 'text' && event.text) {
      if (!roleSent) {
        yield chunk({ role: 'assistant' });
        roleSent = true;
      }
      yield chunk({ content: event.text });
    } else if (event.type === 'reasoning' && event.text) {
      if (!roleSent) {
        yield chunk({ role: 'assistant' });
        roleSent = true;
      }
      yield chunk({ reasoning_content: event.text });
    } else if (event.type === 'tool_call') {
      if (!roleSent) {
        yield chunk({ role: 'assistant' });
        roleSent = true;
      }
      yield chunk({
        tool_calls: [
          {
            index: toolIndex,
            id: event.id,
            type: 'function',
            function: {
              name: event.name,
              arguments: stringifyArgs(event.arguments)
            }
          }
        ]
      });
      toolIndex += 1;
    }
  }

  if (!roleSent) yield chunk({ role: 'assistant' });
  const counts = usageCounts(collected.usage);
  yield chunk({}, finishReason(collected.finish), {
    usage: {
      prompt_tokens: counts.input_tokens,
      completion_tokens: counts.output_tokens,
      total_tokens: counts.total_tokens
    }
  });
  yield encode({ data: '[DONE]' });
}
