import { GatewayError } from '../errors.js';

/**
 * Stream one authorized Chat Completions conversation and park editor tools.
 * `authorize()` returns `{ client, options, complete? }`. When `complete` is
 * set, it receives `(client, body, turn, signal)` and returns the first choice
 * as `{ message, finish_reason, usage? }`, writing streamed text through `turn`.
 */
export async function chatTurn({ model, messages, tools, toolChoice, turn, signal }, authorize) {
  const history = messages.map(chatMessage);
  const definitions = tools.map(tool => ({ type: 'function', function: tool }));
  let choice =
    toolChoice?.mode === 'function'
      ? { type: 'function', function: { name: toolChoice.name } }
      : (toolChoice?.mode ?? 'auto');
  for (;;) {
    signal.throwIfAborted();
    const { client, options, complete } = await authorize();
    if (turn.cap === 0) {
      turn.truncated = true;

      return;
    }
    const body = {
      ...options,
      model,
      messages: history,
      ...(definitions.length ? { tools: definitions, tool_choice: choice } : {}),
      ...(turn.cap != null ? { max_tokens: turn.cap } : {})
    };
    let message;
    let reason;
    let usage;
    let reasoning = '';
    if (typeof complete === 'function') {
      const result = await complete(client, body, turn, signal);
      message = result?.message;
      reason = result?.finish_reason;
      usage = result?.usage;
    } else {
      const stream = client.chat.completions
        .stream(body, { signal })
        .on('content', delta => turn.write(delta))
        .on('chunk', function rememberReasoning(chunk) {
          const delta = chunk.choices?.[0]?.delta?.reasoning_content;
          if (typeof delta === 'string') reasoning += delta;
        });
      const completion = await stream.finalChatCompletion();
      if (!Array.isArray(completion.choices) || !completion.choices[0])
        throw fail('Provider returned no completion.');
      ({ message, finish_reason: reason } = completion.choices[0]);
      usage = completion.usage;
    }
    if (!message || typeof message !== 'object') throw fail('Provider returned no completion.');
    if (usage) {
      turn.tokens({
        input_tokens: usage.prompt_tokens,
        output_tokens: usage.completion_tokens
      });
    }
    if (reason === 'length') {
      turn.truncated = true;

      return;
    }
    if (reason !== 'stop' && reason !== 'tool_calls') throw fail('Provider returned an unsupported finish.');
    if (message.tool_calls != null && !Array.isArray(message.tool_calls))
      throw fail('Provider returned invalid tool calls.');
    if (!message.tool_calls?.length) {
      if (reason === 'tool_calls') throw fail('Provider returned no tool calls.');
      if (!message.content) throw fail('Provider returned an empty result.');

      return;
    }
    // Validate the entire batch before exposing any of it to the editor.
    const ids = new Set();
    const calls = message.tool_calls.map(function readCall(call) {
      const { type, id, function: fn, extra_content: extra } = call ?? {};
      if (typeof id !== 'string' || !id || ids.has(id))
        throw fail('Provider returned an invalid tool call ID.');
      if (type !== 'function' || !tools.some(tool => tool.name === fn?.name))
        throw fail('Provider requested an unavailable tool.');
      ids.add(id);
      if (typeof fn.arguments !== 'string') throw fail('Provider returned invalid tool arguments.');
      let args;
      try {
        args = JSON.parse(fn.arguments);
      } catch {
        throw fail('Provider returned invalid tool arguments.');
      }
      if (!args || typeof args !== 'object' || Array.isArray(args))
        throw fail('Provider returned invalid tool arguments.');

      return {
        id,
        name: fn.name,
        arguments: args,
        ...(extra && typeof extra === 'object' && !Array.isArray(extra) ? { extra } : {})
      };
    });
    const results = await Promise.all(calls.map(call => turn.call(call.name, call.arguments, call.id)));
    const reply = chatMessage({ role: 'assistant', content: message.content, toolCalls: calls });
    // Keep continuation state between the selected provider and this parked turn.
    if (reasoning || typeof message.reasoning_content === 'string')
      reply.reasoning_content = reasoning || message.reasoning_content;
    if (message.reasoning_details?.length) reply.reasoning_details = message.reasoning_details;
    history.push(reply);
    history.push(...results.map(chatMessage));
    choice = 'auto';
  }
}

function fail(message) {
  return new GatewayError(message, { status: 502, type: 'api_error' });
}

function chatMessage({ role, content, toolCalls, toolCallId, isError }) {
  if (role === 'tool')
    return { role, tool_call_id: toolCallId, content: isError ? 'Tool error: ' + content : content };
  if (role !== 'assistant' || !toolCalls?.length) return { role, content };

  return {
    role,
    content: content || null,
    tool_calls: toolCalls.map(call => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      ...(call.extra ? { extra_content: call.extra } : {})
    }))
  };
}
