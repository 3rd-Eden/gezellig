import { splitModel } from '../server.js';

const prefix = 'claude-desktop/';

/** Give Claude Desktop a stable gateway ID. The picker shows the original provider and model. */
export function claudeModelId(model) {
  if (/\/claude-/i.test(model)) return model;

  return prefix + Buffer.from(model).toString('base64url');
}

/** Resolve only complete desktop IDs before the gateway checks the provider and route. */
export function resolveClaudeModel(id) {
  if (typeof id !== 'string' || !id.startsWith(prefix)) return id;
  const model = Buffer.from(id.slice(prefix.length), 'base64url').toString('utf8');

  return splitModel(model) && claudeModelId(model) === id ? model : id;
}
