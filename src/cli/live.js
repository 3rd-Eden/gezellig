import { randomUUID } from 'node:crypto';
import { HOSTNAME } from '../constants.js';

/**
 * Check each selected subscription through the same HTTP handlers as an editor.
 * The marker is available only in the tool result when tools are supported.
 */
export async function verifyAccounts({ app, enabled, names, token, output, writeErr }) {
  const subscriptions = enabled.filter(item => item.billing === 'subscription');
  if (names.some(name => !subscriptions.some(provider => provider.name === name))) {
    writeErr('Choose an enabled subscription. Run gezellig providers. No prompts were sent.');

    return 1;
  }

  const { providers, route } = await app.gezellig.usage();
  const results = [];
  const headers = { host: HOSTNAME };
  if (token) headers.authorization = 'Bearer ' + token;
  async function send(url, payload) {
    const response = await app.inject({ method: 'POST', url, headers, payload });
    const body = response.json();
    if (response.statusCode !== 200) throw new Error(body.error?.message || 'HTTP ' + response.statusCode);
    if (response.headers['x-gezellig-model'] !== encodeURI(payload.model))
      throw new Error('Unexpected provider or model.');

    return body;
  }

  for (const account of providers) {
    const { name, models, tools } = account;
    if (account.billing !== 'subscription' || (names.length && !names.includes(name))) continue;
    if (!account.available || !models?.length) {
      const detail =
        account.error ||
        (account.available === false
          ? 'No allowance left.'
          : account.configured
            ? 'Unknown allowance or no models.'
            : 'Sign in with gezellig ' + name + ' login.');
      results.push({ name, status: 'skip', detail });
      continue;
    }

    const model =
      route.find(id => id.startsWith(name + '/') && models.includes(id.slice(name.length + 1))) ||
      name + '/' + models[0];
    const marker = 'marker-' + randomUUID().slice(0, 8);
    try {
      let text;
      if (tools) {
        const request = {
          model,
          max_tokens: 256,
          messages: [
            { role: 'user', content: 'Call read_marker once. Reply with the exact word it returns.' }
          ],
          tools: [
            {
              name: 'read_marker',
              description: 'Get the test word.',
              input_schema: { type: 'object', properties: {} }
            }
          ]
        };
        const url = '/v1/messages';
        const reply = await send(url, { ...request, tool_choice: { type: 'tool', name: 'read_marker' } });
        const calls = reply.content.filter(block => block.type === 'tool_use');
        if (calls.length !== 1 || !calls[0].id || calls[0].name !== 'read_marker') {
          throw new Error('Expected one read_marker tool call.');
        }
        request.messages.push(
          { role: 'assistant', content: reply.content },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: calls[0].id, content: marker }]
          }
        );
        const answer = await send(url, request);
        text = answer.content.map(block => block.text).join('');
      } else {
        const answer = await send('/v1/chat/completions', {
          model,
          messages: [{ role: 'user', content: 'Repeat this word exactly. ' + marker }]
        });
        text = answer.choices[0].message.content;
      }
      if (!text?.includes(marker)) throw new Error('The reply did not contain the test word.');
      results.push({ name, model, status: 'ok', detail: tools ? 'Tool call and result.' : 'Text reply.' });
    } catch (error) {
      results.push({ name, model, status: 'fail', detail: error.message });
    }
  }

  const ok = results.some(item => item.status === 'ok') && !results.some(item => item.status === 'fail');
  const lines = results.map(item => [item.status.padEnd(5), item.model || item.name, item.detail].join('  '));
  output({ ok, results }, lines.join('\n') || 'No enabled subscriptions. Run gezellig setup.');

  return ok ? 0 : 1;
}
