import { signedOut } from './subscription.js';

// A missing limit must not make a coding plan eligible for automatic routing.
function unknown(plan) {
  return {
    configured: true,
    available: null,
    windows: [],
    detail: 'Could not verify the ' + plan.label + ' allowance. ' + plan.setup
  };
}

function validTime(value) {
  return Number.isSafeInteger(value) && value > 0 && Number.isFinite(new Date(value).getTime());
}

function measured(plan, windows, allowed = true) {
  const available = allowed && windows.every(item => item.remaining > 0);

  return { configured: true, available, windows, detail: plan.label, overage: plan.overage };
}

const glm = {
  name: 'glm',
  label: 'Z.ai GLM Coding Plan',
  billing: 'subscription',
  setup: 'Run gezellig glm key with an international Z.ai GLM Coding Plan key.',
  baseURL: 'https://api.z.ai/api/coding/paas/v4',
  quotaURL: 'https://api.z.ai/api/monitor/usage/quota/limit',
  rawQuotaKey: true,
  models: [
    { id: 'glm-5.3-flash', description: 'Fast code edits and tool use.' },
    { id: 'glm-5.4', description: 'Complex coding and agent tasks.' },
    { id: 'glm-5.3', description: 'Reasoning and multi-file code changes.' }
  ],
  async allowance(client, signal) {
    const { data, success } = await client.get(this.quotaURL, { signal });
    if (success === false) return signedOut(this.setup);
    // Z.ai reports used percentages. TIME_LIMIT measures MCP tools separately.
    const limits = data?.limits?.filter(item => ['TOKENS_LIMIT', 'CREDIT_LIMIT'].includes(item.type));
    if (limits?.length !== 2 || limits[0].type !== limits[1].type) return unknown(this);

    const windows = [];
    for (const { unit, number, percentage, remaining, nextResetTime } of limits) {
      const minutes = unit === 3 && number === 5 ? 300 : unit === 6 ? 10080 : 0;
      if (!minutes || !Number.isFinite(percentage) || percentage < 0 || percentage > 100)
        return unknown(this);
      if (remaining != null && (!Number.isFinite(remaining) || remaining < 0)) return unknown(this);
      const left = remaining === 0 ? 0 : 100 - percentage;
      if (nextResetTime == null && percentage === 0) windows.push({ minutes, remaining: left });
      else if (validTime(nextResetTime) && nextResetTime > Date.now())
        windows.push({ minutes, remaining: left, resetsAt: new Date(nextResetTime).toISOString() });
      else return unknown(this);
    }

    return windows[0].minutes === windows[1].minutes ? unknown(this) : measured(this, windows);
  }
};

const minimax = {
  name: 'minimax',
  label: 'MiniMax M Plan',
  setup: 'Run gezellig minimax key with a MiniMax international M Plan key.',
  baseURL: 'https://api.minimax.io/v1',
  quotaURL: 'https://api.minimax.io/backend/account/token_plan/remains_percent',
  billing: 'subscription',
  overage: 'credits',
  note: 'Overages can use purchased credits',
  models: [{ id: 'MiniMax-M4', description: 'MiniMax M Plan model for coding and agent work.' }],
  async allowance(client, signal) {
    // M4 uses the weekly pool only, even on plans with an additional five-hour limit.
    const report = await client.get(this.quotaURL, { signal });
    if (report?.base_resp?.status_code === 1016) return signedOut(this.setup);
    const row = report?.model_remains?.find(item => item.model_name === 'general');
    const used = row?.current_weekly_used_percent;
    const reset = row?.weekly_end_time;
    if (
      report?.base_resp?.status_code !== 0 ||
      ![1, 2].includes(row?.current_weekly_status) ||
      typeof used !== 'string' ||
      !/^\d+(?:\.\d+)?%$/.test(used) ||
      row.current_weekly_total_percent !== '100%' ||
      !validTime(reset) ||
      reset <= Date.now()
    )
      return unknown(this);
    const remaining = 100 - Number(used.slice(0, -1));
    if (remaining < 0) return unknown(this);

    return measured(
      this,
      [{ minutes: 10080, remaining, resetsAt: new Date(reset).toISOString() }],
      row.current_weekly_status === 1
    );
  }
};

const stepfun = {
  name: 'stepfun',
  label: 'StepFun Step Plan',
  setup: 'Run gezellig stepfun key with a StepFun International Step Plan key.',
  baseURL: 'https://api.stepfun.ai/step_plan/v1',
  billing: 'subscription',
  models: [
    { id: 'step-5', description: 'StepFun flagship model for coding and reasoning.' },
    { id: 'step-3.7-flash', description: 'Faster StepFun model for everyday coding.' },
    { id: 'step-3.5-flash', description: 'Light StepFun model for short coding tasks.' }
  ],
  async allowance(client, signal) {
    const { schema_version, scope, plan, quota } = await client.get('/usage', { signal });
    const expiry = plan?.subscription?.expires_at_ms;
    const buckets = quota?.credit_buckets;
    const bucket = buckets?.[0];
    // Multiple buckets can include a paid booster. Do not spend it automatically.
    if (
      schema_version !== 1 ||
      scope !== 'personal_account' ||
      plan?.state !== 'known' ||
      !validTime(expiry) ||
      quota?.state !== 'known' ||
      typeof quota.allowed !== 'boolean' ||
      !Array.isArray(quota.windows) ||
      quota.windows.length ||
      !Array.isArray(buckets) ||
      buckets.length !== 1 ||
      bucket?.type !== 'subscription' ||
      !validTime(bucket.expires_at_ms)
    )
      return unknown(this);

    const { total, remaining, used_percent: used } = bucket;
    const reset = bucket.resets_at_ms;
    if (
      typeof total !== 'string' ||
      typeof remaining !== 'string' ||
      !/^\d+$/.test(total) ||
      !/^\d+$/.test(remaining) ||
      !Number.isFinite(Number(total)) ||
      Number(total) <= 0 ||
      Number(remaining) > Number(total) ||
      !Number.isFinite(used) ||
      used < 0 ||
      used > 100 ||
      (reset != null && !validTime(reset))
    )
      return unknown(this);

    const allowed =
      quota.allowed && used < 100 && Math.min(expiry, bucket.expires_at_ms, reset ?? Infinity) > Date.now();
    const window = { minutes: 43200, remaining: 100 * (Number(remaining) / Number(total)) };
    if (reset) window.resetsAt = new Date(reset).toISOString();

    return measured(this, [window], allowed);
  }
};

/** Dedicated coding plans with measurable limits. */
export const plans = [glm, minimax, stepfun];
