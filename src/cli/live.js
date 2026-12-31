import { randomUUID } from 'node:crypto';
import { HOSTNAME } from '../constants.js';
import { readyForPrompt } from '../providers/interface.js';

/**
 * Check each selected allowance through the same HTTP handlers as an editor.
 * The marker is available only in the tool result when tools are supported.
 */
export async function verifyAccounts({ app, enabled, token, output, cli }) {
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

  let catalog;
  for (const account of providers) {
    const { name, models, tools } = account;
    if (!readyForPrompt(account) || !models?.length) {
      const detail =
        account.error ||
        (account.available === false
          ? 'No allowance left.'
          : account.configured
            ? 'Unknown allowance or no models.'
            : account.detail || enabled.find(item => item.name === name)?.setup);
      results.push({ name, status: 'skip', detail });
      continue;
    }

    const model =
      route.find(id => id.startsWith(name + '/') && models.includes(id.slice(name.length + 1))) ||
      name + '/' + models[0];
    const marker = 'marker-' + randomUUID().slice(0, 8);
    try {
      catalog ??= (await app.inject({ url: '/v1/models', headers })).json().data;
      const listed = catalog?.find(item => item.id === model && item.owned_by === name);
      if (!listed?.description) throw new Error('The model is not listed with a description.');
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
  const text = lines.join('\n') || 'No enabled subscriptions or free providers. Run gezellig providers.';
  output({ ok, results }, text.replaceAll('gezellig ', `${cli} `));

  return ok ? 0 : 1;
}
