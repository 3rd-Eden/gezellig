import { stripVTControlCharacters } from 'node:util';
import { GatewayError } from '../errors.js';
import { chatTurn } from './chat-turn.js';
import { compatibleClient } from './compatible.js';
import { checkAllowance, signedOut, subscription } from './subscription.js';

/** Bind a built-in model policy to the shared catalog, editor tools and account checks. */
export function chatProvider(spec, settings) {
  const { name, label, setup, billing, models, catalog, preferred, options, complete } = spec;
  const { store, fetch = globalThis.fetch, interactiveModel, inspectPlans } = settings;
  const acceptsKey = !spec.anonymous;
  const valid = spec.valid ?? (id => models.some(model => model.id === id));

  async function account(signal, previous) {
    if (billing === 'interactive' && !inspectPlans && !interactiveModel?.startsWith(name + '/'))
      return { status: signedOut(setup) };
    const record = acceptsKey ? await store?.get(name) : null;
    const key = record?.apiKey;
    if (previous && (previous.apiKey !== key || previous.accountId !== record?.accountId)) {
      throw new GatewayError('The provider account changed. Start a new turn.', { code: 'account_changed' });
    }
    if (acceptsKey && (typeof key !== 'string' || !key || (spec.keyPattern && !spec.keyPattern.test(key))))
      return { status: signedOut(setup) };
    if (spec.accountId && (typeof record.accountId !== 'string' || !spec.accountId.test(record.accountId)))
      return { status: signedOut(setup) };

    const baseURL = spec.accountId ? spec.baseURL.replace('{account}', record.accountId) : spec.baseURL;
    const catalogURL = catalog?.startsWith('../') ? new URL(catalog, baseURL + '/').href : undefined;
    const client = spec.connect
      ? await spec.connect(key)
      : await compatibleClient(baseURL, key, fetch, {
          readURL: catalogURL ?? spec.quotaURL,
          rawQuotaKey: spec.rawQuotaKey
        });
    const status = spec.allowance
      ? await spec.allowance(client, signal)
      : { configured: true, available: null, windows: [], detail: spec.note };
    if (!status.configured) return { status };
    signal.throwIfAborted();

    let entries = status.models ?? models;
    if (catalog) {
      const { data } = await client.get(catalogURL ?? catalog, { signal });
      if (!Array.isArray(data)) throw new Error('Missing model catalog.');
      const active = data.filter(
        item => typeof item?.id === 'string' && item.active !== false && valid(item.id)
      );
      entries = models
        ? models.filter(model => active.some(item => item.id === model.id))
        : active.filter(spec.accepts);
    }
    status.models = [];
    for (const item of entries) {
      const text = stripVTControlCharacters(item.description || '')
        .replace(/\s+/gu, ' ')
        .trim();
      const model = {
        id: item.id,
        name: stripVTControlCharacters(item.name || item.id)
          .replace(/\s+/gu, ' ')
          .trim(),
        description: [label, spec.note, text.split(/(?<=\.) /, 1)[0].slice(0, 240)]
          .filter(Boolean)
          .join(' · ')
      };
      if (item.id === preferred) status.models.unshift(model);
      else status.models.push(model);
    }

    return { status, client, record };
  }

  // Only a failed lookup can release this turn to the next subscription.
  // Once a prompt was sent, keep the provider's error and stop.
  function lookupFailed(error) {
    if (error instanceof GatewayError) throw error;
    const problem = failure(error, label, setup);
    if (billing === 'subscription')
      problem.code = problem.statusCode === 401 ? 'provider_not_configured' : 'quota_unknown';
    throw problem;
  }

  async function inspect(signal) {
    return (await account(signal).catch(lookupFailed)).status;
  }

  async function run(request) {
    if (billing === 'interactive' && interactiveModel !== name + '/' + request.model)
      throw new GatewayError(setup, { status: 403, code: 'interactive_only' });
    if (!valid(request.model)) throw unknownModel(label);
    let active;
    try {
      await chatTurn(request, async function authorize() {
        const { status, client, record } = await account(request.signal, active).catch(lookupFailed);
        active = record;
        if (!status.configured || spec.allowance || request.automatic)
          checkAllowance(label, status, request.model, settings.policy);
        else if (!status.models.some(model => model.id === request.model)) throw unknownModel(label);

        return { client, options, complete };
      });
    } catch (error) {
      throw failure(error, label, setup);
    }
  }

  return {
    ...subscription(
      { name, label, setup, inspect, run },
      { ...settings, scratchDir: false, limitOutput: false }
    ),
    acceptsKey,
    billing,
    accountId: spec.accountId,
    keyPattern: spec.keyPattern,
    summary: spec.anonymous ? 'Anonymous free models. The remaining allowance is unknown.' : setup
  };
}

function unknownModel(label) {
  return new GatewayError('Choose a listed ' + label + ' model from gezellig models.', {
    status: 404,
    code: 'model_not_found'
  });
}

function failure(error, label, setup) {
  if (error instanceof GatewayError) return error;
  if (error?.status === 401 || error?.status === 403 || error?.code === 'auth_required')
    return new GatewayError(label + ' refused access. ' + setup, {
      status: 401,
      type: 'authentication_error'
    });
  if (error?.status === 402 || error?.code === 'insufficient_funds')
    return new GatewayError(label + ' has no usable balance. Check gezellig usage.', {
      status: 402,
      type: 'api_error',
      code: 'insufficient_funds'
    });
  if (error?.status === 429 || error?.code === 'upstream_rate_limited') {
    const capped = error.code === 'PROMOTION_MODEL_LIMIT_REACHED';
    const message = capped ? ' reached its anonymous request limit.' : ' is rate limited. Try again later.';

    return new GatewayError(label + message, {
      status: 429,
      type: 'rate_limit_error',
      code: capped ? 'quota_exhausted' : 'rate_limited'
    });
  }

  return new GatewayError(label + ' request failed. Check gezellig doctor.', {
    status: 502,
    type: 'api_error'
  });
}
