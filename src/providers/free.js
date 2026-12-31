import * as z from 'zod/mini';
import { signedOut } from './subscription.js';

// Exclude routers, floating aliases, trial-only endpoints and paid model variants.
const namedFree = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*:free$/i;
// ScaleDown Toolcall never returns text. NVIDIA's free endpoints are trial-only.
const excluded = /^(?:nvidia|openrouter|kilo-auto)\/|-latest:free$|^scaledown\/toolcall:free$/i;
const routewayFree = /^[a-z0-9][a-z0-9._-]*:free$/i;
const vercelFree = new Set(['recursive/flint-v1.1', 'nvidia/nemotron-3.5-lightning-free']);
const zero = z.literal([0, '0']);
const tokenPrice = z.strictObject({ unit: z.literal('1M tokens'), price_per_million_t: zero });
const routewayPrice = z.strictObject({
  input: tokenPrice,
  output: tokenPrice,
  caching: z.strictObject({ read: tokenPrice })
});
const vercelPrice = z.strictObject({ input: zero, output: zero });

const openrouter = {
  name: 'openrouter',
  label: 'OpenRouter Free',
  baseURL: 'https://openrouter.ai/api/v1',
  setup: 'Run gezellig openrouter key with a dedicated free-tier key. Disable paid add-ons and BYOK.',
  billing: 'subscription',
  catalog: '/models/user',
  note: 'May train on prompts',
  valid: namedFreeModel,
  accepts: freeMetadata,
  async allowance(client, signal) {
    const { data } = await client.get('/key', { signal });
    if (data?.is_free_tier !== true || data.is_management_key || data.is_provisioning_key)
      return signedOut('Use an OpenRouter free-tier inference key. ' + openrouter.setup);

    // The free request counter resets at midnight UTC. Dollar credits are separate.
    const { limit, remaining } = data.free_model_daily_requests ?? {};
    if (
      !Number.isSafeInteger(limit) ||
      limit <= 0 ||
      !Number.isSafeInteger(remaining) ||
      remaining < 0 ||
      remaining > limit
    )
      return { configured: true, available: null, windows: [], detail: 'Free request count unavailable' };

    const reset = new Date();
    reset.setUTCHours(24, 0, 0, 0);

    return {
      configured: true,
      available: remaining > 0,
      detail: remaining + ' of ' + limit + ' free requests left today',
      windows: [{
        period: 'daily', remaining: (100 * remaining) / limit, minutes: 1440,
        resetsAt: reset.toISOString(), requests: { remaining, limit }
      }]
    };
  },
  options: {
    provider: { allow_fallbacks: false, max_price: { prompt: 0, completion: 0, request: 0 } },
    plugins: ['web', 'fusion', 'armor'].map(id => ({ id, enabled: false }))
  }
};

const kilo = {
  name: 'kilo',
  label: 'Kilo Free',
  baseURL: 'https://ai-gateway.kilo.ai/api/v1',
  setup: 'Choose a kilo/ model from gezellig models. No key needed. Providers may train on prompts.',
  billing: 'free',
  catalog: '/models',
  note: 'May train on prompts',
  anonymous: true,
  preferred: 'liquid/lfm-3-1.7b:free',
  valid: namedFreeModel,
  accepts: freeMetadata
};

const routeway = {
  name: 'routeway',
  label: 'Routeway Free',
  baseURL: 'https://api.routeway.ai/v1',
  setup: 'Run gezellig routeway key with a Routeway API key.',
  billing: 'free',
  catalog: '/models',
  note: 'May train on prompts',
  valid: id => routewayFree.test(id) && !/-latest:free$/i.test(id),
  accepts: routewayModel
};

const vercel = {
  name: 'vercel',
  label: 'Vercel AI Gateway',
  baseURL: 'https://ai-gateway.vercel.sh/v1',
  setup: 'Run gezellig vercel key with a Vercel AI Gateway key. Account add-ons can incur charges.',
  billing: 'account',
  catalog: '/models',
  note: 'May train on prompts',
  preferred: 'recursive/flint-v1.1',
  valid: id => vercelFree.has(id),
  accepts: vercelModel
};

/** Named free-model provider specs. A shared factory builds the live providers. */
export const free = [openrouter, kilo, routeway, vercel];

function namedFreeModel(id) {
  return namedFree.test(id) && !excluded.test(id);
}

function freeMetadata({ pricing, supported_parameters: parameters, architecture, isFree }) {
  return (
    isFree !== false &&
    pricing?.prompt != null &&
    pricing.completion != null &&
    Object.values(pricing).every(value => value === 0 || value === '0') &&
    architecture?.input_modalities?.includes('text') &&
    architecture.output_modalities?.includes('text') &&
    parameters?.includes('tools') &&
    parameters.includes('tool_choice')
  );
}

function routewayModel({ available, endpoints, supported_parameters: parameters, capabilities, pricing }) {
  return (
    available === true &&
    endpoints?.includes('/v1/chat/completions') &&
    parameters?.includes('tools') &&
    parameters.includes('tool_choice') &&
    capabilities?.function_call === true &&
    routewayPrice.safeParse(pricing).success
  );
}

function vercelModel({ type, modalities, supported_parameters: parameters, pricing, billing }) {
  return (
    type === 'language' &&
    modalities?.input?.includes('text') &&
    modalities.output?.includes('text') &&
    parameters?.includes('tools') &&
    parameters.includes('tool_choice') &&
    vercelPrice.safeParse(pricing).success &&
    billing == null
  );
}
