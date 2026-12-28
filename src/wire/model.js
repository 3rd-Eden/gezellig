import { GatewayError } from '../errors.js';

/** Read the requested model ID or reject a request without a model. */
export function parseModel(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new GatewayError('Expected a JSON object.');
  }
  const value = body.model;
  if (typeof value === 'string' && value.length > 0) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of ['id', 'slug', 'model']) {
      if (typeof value[key] === 'string' && value[key].length > 0) return value[key];
    }
  }
  if (value == null && typeof body.model_id === 'string' && body.model_id.length > 0) {
    return body.model_id;
  }
  throw new GatewayError('model is required.');
}

/** Validate the messages required by Chat Completions and Messages. */
export function requireMessages(body) {
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new GatewayError('messages is required.');
  }
}
