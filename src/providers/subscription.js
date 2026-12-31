import { GatewayError } from '../errors.js';
import { agentTurns } from './agent.js';
import { accountCatalog } from './interface.js';

/**
 * Share a single account check across health and catalog reads. Providers
 * verify the current entitlement again in the process that runs the turn.
 */
export function subscription({ name, label, setup, login, inspect, run, supportsTools = true, statusTimeout = 15000 }, options) {
  const lifetime = new AbortController();
  let snapshot;
  let pending;
  let expires = 0;
  function invalidateStatus() {
    expires = 0;
    snapshot = undefined;
    pending = undefined;
  }

  const turns = agentTurns(async function runTurn(request) {
    try {
      await run(request);
    } finally {
      // Recheck the account after a turn, including a rejected request.
      invalidateStatus();
    }
  }, options);
  async function status() {
    if (pending) return pending;
    if (!snapshot || expires <= Date.now()) {
      const current = inspect(AbortSignal.any([lifetime.signal, AbortSignal.timeout(statusTimeout)])).then(function limitSnapshot(account) {
        if (pending === current) {
          snapshot = account;
          expires = Math.min(Date.now() + 15000, account.cappedUntil || Infinity);
        }

        return account;
      }).catch(
        function checkFailed(error) {
          if (pending === current) {
            snapshot = current;
            expires = Date.now() + 3000;
          }
          if (error instanceof GatewayError) throw error;
          throw new GatewayError(`Could not check ${label}. ${setup}`, { status: 503, type: 'api_error' });
        }
      ).finally(function complete() {
        if (pending === current) pending = undefined;
      });
      pending = current;

      return current;
    }

    return snapshot;
  }

  return {
    name,
    label,
    setup,
    login: login && async function signIn() {
      const code = await login();
      // The launcher checks the same account again immediately after sign-in.
      invalidateStatus();

      return code;
    },
    supportsTools,
    nativeLimit: options?.limitOutput === false,
    billing: 'subscription',
    status,
    ...accountCatalog(name, status),
    infer: turns.infer,
    pendingRun: turns.pendingRun,
    async dispose() {
      lifetime.abort();
      invalidateStatus();
      await turns.dispose();
    }
  };
}

/** Report a missing subscription sign-in during inspection or reject an active turn. */
export function signedOut(setup, turn) {
  if (turn) throw new GatewayError(setup, { status: 401, type: 'authentication_error' });

  return { configured: false, models: [], detail: setup };
}

/** Refuse a request before the provider can draw from a paid fallback. */
export function checkAllowance(label, account, model, policy) {
  if (!account.configured) {
    throw new GatewayError(account.detail, {
      status: 503,
      type: 'api_error',
      code: 'provider_not_configured'
    });
  }
  if (!account.models.some(item => item.id === model)) {
    throw new GatewayError(`Unknown ${label} subscription model. Run gezellig models.`, {
      status: 404,
      code: 'model_not_found'
    });
  }
  if (account.available === false) {
    if (account.cappedModels?.includes(model) && (!account.cappedUntil || account.cappedUntil > Date.now())) {
      throw new GatewayError(`${label} reached its included usage limit. Check gezellig usage.`, {
        status: 429, type: 'rate_limit_error', code: 'codex_usage_limit'
      });
    }
    throw new GatewayError(`${label} has no included usage left. Check gezellig usage.`, {
      status: 429,
      type: 'rate_limit_error',
      code: 'quota_exhausted'
    });
  }
  if (account.available !== true) {
    throw new GatewayError(`Could not verify the ${label} allowance. Check gezellig usage.`, {
      status: 503,
      type: 'api_error',
      code: 'quota_unknown'
    });
  }
  policy?.(account, model);
}
