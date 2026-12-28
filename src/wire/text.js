import { encode } from 'eventsource-encoder';
import yeast from 'yeast';

/** Collect public text from a string or a sequence of content blocks. */
export function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (typeof content === 'number' || typeof content === 'boolean') return String(content);
  if (Array.isArray(content)) return content.map(textOf).join('');
  if (typeof content === 'object') {
    if (typeof content.text === 'string' && content.type !== 'tool_use') return content.text;
    if (typeof content.content === 'string') return content.content;
    if (typeof content.output === 'string') return content.output;
    if (typeof content.thinking === 'string' && content.type === 'thinking') return '';
  }

  return '';
}

/** Read tool arguments and preserve unstructured input as text. */
export function parseArgs(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      return { input: value };
    }
  }

  return {};
}

/** Encode a tool argument object once, preserving existing JSON strings. */
export function stringifyArgs(value) {
  if (typeof value === 'string') return value;

  return JSON.stringify(value ?? {});
}

/** Generate an identifier with the requested wire format prefix. */
export function id(prefix) {
  return `${prefix}${yeast()}`;
}

/** Encode an optional event name and JSON payload as a server-sent event. */
export function sse(event, data) {
  return encode({ event, data: String(JSON.stringify(data)) });
}

/** Normalize provider input, output and total token counts. */
export function usageCounts(usage) {
  const input = usage?.input_tokens || 0;
  const output = usage?.output_tokens || 0;

  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: input + output
  };
}

export const CHARS_PER_TOKEN = 4;

/** Estimate a token limit in characters when the provider lacks a token cap. */
export function limitText(text, cap) {
  if (cap == null) return text;
  const room = cap * CHARS_PER_TOKEN;
  if (room <= 0) return '';
  if (text.length <= room) return text;

  return text.slice(0, room);
}
