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
          display_name: model.name || model.id,
          description: model.description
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
  const catalogs = await Promise.allSettled(states.map(async function list(state) {
    if (!state.configured) return [];
    const { value, error } = await router.exec('models', state.name, []);
    if (error) throw error;

    return value.filter(entry => entry?.id?.startsWith(state.name + '/'));
  }));
  const catalog = catalogs.flatMap(function collect(result, index) {
    if (result.status === 'fulfilled') return result.value;
    states[index].error = detail(result.reason);

    return [];
  });

  return { catalog, states };
}

function detail(error) {
  return error instanceof GatewayError ? error.message : 'Provider check failed. Run gezellig doctor.';
}

/** Check dynamic client tool support without assuming a registration exists. */
export async function supportsClientTools(provider) {
  if (typeof provider.supportsTools === 'function') return provider.supportsTools();

  return provider.supportsTools !== false;
}

/** Keep key-based accounts out of legacy key discovery and sign-in shortcuts. */
export function usesAllowance({ billing }) {
  return billing === 'subscription' || billing === 'free' || billing === 'account' || billing === 'interactive';
}

/** Desktop launch and account discovery use only the provider's own sign-in. */
export function usesSignIn({ billing, acceptsKey }) {
  return billing === 'subscription' && !acceptsKey;
}

/** Explicit selections may have no quota API. Automatic routes always require a verified balance. */
export function readyForPrompt(account, billing = account.billing) {
  return account.configured && (account.available === true ||
    (['free', 'account'].includes(billing) && account.available === null));
}

/** Report remaining allowances without including account identifiers. */
export async function usage(providers) {
  const checks = await Promise.allSettled(providers.map(async function inspect(provider) {
    if (!provider.status) return { configured: Boolean(await provider.configured()) };
    const { configured, available, plan, windows, modelWindows, detail, overage, models, cappedModels, cappedUntil, credit, afterCodex } =
      await provider.status();

    return {
      tools: await supportsClientTools(provider),
      configured, available, plan, windows, modelWindows, detail, overage,
      descriptions: Object.fromEntries(models.flatMap(item =>
        typeof item.description === 'string' ? [[item.id, item.description]] : [])),
      models: models.map(item => item.id),
      cappedModels: cappedUntil && cappedUntil <= Date.now() ? [] : cappedModels,
      credit, afterCodex
    };
  }));

  return checks.map(function report(check, index) {
    const { name, billing, supportsTools, allowanceAliases } = providers[index];
    const entry = {
      name,
      enabled: true,
      ...(allowanceAliases && { aliases: allowanceAliases }),
      billing: billing ?? 'external',
      tools: supportsTools !== false && typeof supportsTools !== 'function'
    };
    if (check.status === 'rejected') return { ...entry, configured: false, error: detail(check.reason) };

    return { ...entry, ...check.value };
  });
}

/** Report missing account settings without exposing credential data. */
export function providerNotConfigured(name) {
  return new GatewayError(`Provider is not configured: ${name}. Run gezellig doctor.`, {
    status: 503,
    type: 'api_error',
    code: 'provider_not_configured'
  });
}
