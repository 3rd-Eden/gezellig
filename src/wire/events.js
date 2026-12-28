import { GatewayError } from '../errors.js';

/** Start a new event accumulator for one assistant turn. */
export function emptyCollected() {
  return {
    text: '',
    reasoning: '',
    toolCalls: [],
    usage: null,
    finish: 'stop'
  };
}

/** Read a provider stream into a single assistant reply. */
export async function collectEvents(events) {
  let collected = emptyCollected();
  for await (const entry of iterateEvents(events)) collected = entry.collected;

  return collected;
}

/** Yield each provider event with the reply accumulated so far. */
export async function* iterateEvents(events) {
  const collected = emptyCollected();
  for await (const event of events) {
    if (event && typeof event === 'object') {
      if (event.type === 'text') collected.text += event.text || '';
      else if (event.type === 'reasoning') collected.reasoning += event.text || '';
      else if (event.type === 'tool_call') collected.toolCalls.push(event);
      else if (event.type === 'usage') collected.usage = event;
      else if (event.type === 'done') collected.finish = event.finish_reason || 'stop';
    }
    yield { event, collected };
  }
  if (collected.finish === 'error' && !collected.text && collected.toolCalls.length === 0) {
    throw new GatewayError('Provider run failed', { status: 502, type: 'api_error' });
  }
}
