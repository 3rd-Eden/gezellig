import { GatewayError } from '../errors.js';

/** Project an account status into the configured check and public model catalog. */
export function accountCatalog(name, status) {
  return {
    async configured() {
      return (await status()).configured;
    },
    async list(catalog = []) {
      const account = await status();
      for (const model of account.models) {
        catalog.push({
          id: name + '/' + model.id,
          object: 'model',
          owned_by: name,
          display_name: model.name || model.id
        });
      }

      return catalog;
    }
  };
}

/** Register named hooks and keep failed provider calls inside the router timeout. */
export function registerProvider(router, provider) {
  const name = provider?.name;
  if (!name || typeof name !== 'string') throw new Error('Provider name is required.');
  if (typeof provider.configured !== 'function') throw new Error(`Provider ${name} has no configured check.`);
  if (typeof provider.list !== 'function' ||
      (typeof provider.infer !== 'function' && typeof provider.forward !== 'function')) {
    throw new Error(`Provider ${name} is incomplete.`);
  }
  for (const [hook, method] of [['models', 'list'], ['infer', 'infer']]) {
    if (!provider[method]) continue;
    router.add(hook, name, async function invoke(input, meta) {
      try {
        return { value: await provider[method](input, meta) };
      } catch (error) {
        // shrubbery clears its timer when the hook resolves.
        return { error };
      }
    }, { timeout: hook === 'models' ? '20 seconds' : '15 minutes' });
  }
}

/** Check each account independently so a broken sign-in cannot hide other providers. */
export async function providerStates(registered) {
  return Promise.all(registered.map(async function inspect(provider) {
    try {
      return { name: provider.name, configured: Boolean(await provider.configured()) };
    } catch (error) {
      return { name: provider.name, configured: false, error: detail(error) };
    }
  }));
}

/** Combine independent catalogs in registry order. */
export async function configuredCatalog(router, registered) {
  const states = await providerStates(registered);
  const catalogs = await Promise.all(states.map(async function list(state) {
    if (!state.configured) return [];
    try {
      const { value, error } = await router.exec('models', state.name, []);
      if (error) throw error;

      return value.filter(entry => entry?.id?.startsWith(state.name + '/'));
    } catch (error) {
      state.error = detail(error);

      return [];
    }
  }));

  return { catalog: catalogs.flat(), states };
}

function detail(error) {
  return error instanceof GatewayError ? error.message : 'Provider check failed. Run gezellig doctor.';
}

/** Check dynamic client tool support without assuming a registration exists. */
export async function supportsClientTools(provider) {
  if (typeof provider.supportsTools === 'function') return provider.supportsTools();

  return provider.supportsTools !== false;
}

/** Report remaining allowances without including account identifiers. */
export async function usage(providers) {
  return Promise.all(providers.map(async function inspect(provider) {
    const entry = { name: provider.name, billing: provider.billing ?? 'external', tools: provider.supportsTools !== false && typeof provider.supportsTools !== 'function' };
    try {
      if (!provider.status) return { ...entry, configured: Boolean(await provider.configured()) };
      const { configured, available, windows, detail, overage, models, cappedModels, cappedUntil, credit, afterCodex } = await provider.status();

      return { ...entry, tools: await supportsClientTools(provider), configured, available, windows, detail, overage,
        models: models.map(item => item.id), cappedModels: cappedUntil && cappedUntil <= Date.now() ? [] : cappedModels, credit, afterCodex };
    } catch (error) {
      return { ...entry, configured: false, error: detail(error) };
    }
  }));
}

/** Report missing account settings without exposing credential data. */
export function providerNotConfigured(name) {
  return new GatewayError(`Provider is not configured: ${name}. Run gezellig doctor.`, {
    status: 503,
    type: 'api_error',
    code: 'provider_not_configured'
  });
}
