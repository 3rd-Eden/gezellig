import { providerLabel } from './help.js';
import { AUTO, changeSelection, discoverSubscriptions, readRoute, selection } from '../providers/registry.js';
import { splitModel } from '../server.js';

/** Save an explicit order or discover models for routing by reset time. */
export async function configureRoute({
  cli,
  command,
  args,
  store,
  defaults,
  registered,
  enabled,
  writeErr,
  output
}) {
  let order;
  let accounts;
  let kept;
  const lines = [];
  if (command === 'setup' || (command === 'route' && args.length === 1 && args[0] === 'auto')) {
    const setup = command === 'setup';
    const subscriptions = registered.filter(item => item.billing === 'subscription');
    const names = setup ? args : [];
    if (names.some(name => !subscriptions.some(provider => provider.name === name))) {
      writeErr('Choose a subscription from ' + subscriptions.map(item => item.name).join(', ') + '.');

      return 1;
    }
    const selected = names.length
      ? subscriptions.filter(provider => names.includes(provider.name))
      : setup && !Array.isArray(await store.get('enabled'))
        ? subscriptions
        : enabled;
    accounts = await discoverSubscriptions(selected);
    const verified = accounts.filter(account => account.model);
    lines.push(
      ...accounts.map(account =>
        account.error
          ? account.name +
            '  ' +
            (!enabled.some(item => item.name === account.name)
              ? `Run ${cli} enable ${account.name} first. `
              : '') +
            account.error.replaceAll('gezellig ', `${cli} `)
          : [account.model, account.available ? 'ready' : 'exhausted', overageWarning(account)]
              .filter(Boolean)
              .join('  ')
      )
    );
    if (!verified.length) {
      const message = accounts.length
        ? `No verified subscriptions. Sign in, then run ${cli} setup <provider>.`
        : `No subscriptions selected. Run ${cli} setup ` +
          subscriptions.map(item => item.name).join(' ') +
          '.';
      output({ accounts, error: message }, [...lines, message].join('\n'));

      return 1;
    }
    if (setup)
      await changeSelection(
        store,
        defaults,
        verified.map(item => item.name),
        true
      );
    const policy = { strategy: 'reset', models: verified.map(item => item.model) };
    kept = await store.lock('route', async function update(lease) {
      const current = await lease.get();
      if (setup && Array.isArray(current)) return true;
      if (setup && current?.strategy === 'reset' && Array.isArray(current.models)) {
        for (const id of current.models) {
          if (!verified.some(item => splitModel(id)?.name === item.name)) policy.models.push(id);
        }
      }
      await lease.set(policy);

      return false;
    });
    order = await readRoute(store, await selection(store, registered, defaults));
    if (kept) lines.push(`Kept your route. Run ${cli} route auto to choose models again.`);

    if (order.some(id => verified.some(account => account.available && account.model === id))) {
      lines.push(`Try ${cli} ask gezellig/auto "Hello".`);
      if (
        order.some(id => verified.some(account => account.model === id && account.available && account.tools))
      ) {
        lines.push(`Launch an editor with ${cli} codex, ${cli} claude, ${cli} grok or ${cli} opencode.`);
      }
    } else lines.push(`Run ${cli} usage to check your allowances.`);
  } else {
    if (args.length) {
      order = args.length === 1 && args[0] === 'clear' ? [] : [...new Set(args)];
      for (const id of order) {
        const split = splitModel(id);
        const item = enabled.find(
          provider => provider.name === split?.name && provider.billing === 'subscription'
        );
        if (!item || !(await item.status()).models.some(model => model.id === split.upstream)) {
          writeErr(`Choose an enabled subscription model from ${cli} models. Cannot use ${id}.`);

          return 1;
        }
      }
      await store.set('route', order);
      order = await readRoute(store, enabled);
    } else order = await readRoute(store, enabled);
  }
  if (order.length) {
    lines.splice(
      accounts ? accounts.length + (kept ? 1 : 0) : 0,
      0,
      AUTO +
        ' → ' +
        order
          .map(id =>
            id.startsWith('openai/') ? id + ' (after confirmed Codex cap; Platform API billing)' : id
          )
          .join(' → ')
    );
  } else if (!accounts) lines.push(`No automatic route. Run ${cli} help route.`);
  output(accounts ? { accounts, route: order, kept } : order, lines.join('\n'));

  return 0;
}

/** Report the next reset and flag provider-controlled overage charges. */
export function showUsage(report, output, terminal, registered, cli) {
  const lines = [];
  if (report.route.length) {
    const policy = report.strategy === 'reset' ? 'earliest reset first' : 'fixed order';
    lines.push(
      AUTO + ' (' + policy + ')',
      '  Text   ' + (report.next.text || 'no available model'),
      '  Tools  ' + (report.next.tools || 'no available model')
    );
  }
  for (const account of report.providers) {
    const status =
      account.error ||
      (!account.configured ? account.detail || 'setup needed' : account.detail || account.billing);
    if (lines.length) lines.push('');
    lines.push(
      [
        providerLabel(registered.find(provider => provider.name === account.name) || account).padEnd(16),
        account.billing ? '(' + account.billing + ')' : '',
        status,
        account.available === false ? '(exhausted)' : ''
      ]
        .filter(Boolean)
        .join(' ')
    );
    if (account.error || !account.configured) continue;
    if (account.credit) {
      const { remainingUsd, limitUsd, heldUsd, expiresAt } = account.credit;
      lines.push(
        '  Local estimate $' +
          remainingUsd.toFixed(2) +
          ' of $' +
          limitUsd.toFixed(2) +
          ', $' +
          heldUsd.toFixed(2) +
          ' reserved, expires ' +
          expiresAt +
          ' (Platform API billing)'
      );
    }
    if (account.afterCodex)
      lines.push('  After confirmed Codex cap → ' + account.afterCodex + ' (Platform API billing)');
    for (const window of account.windows ?? []) {
      const label =
        window.minutes === 10080 ? 'weekly' : window.minutes ? window.minutes / 60 + 'h' : 'monthly';
      const percent =
        window.remaining > 0 && window.remaining < 0.01 ? '<0.01' : Number(window.remaining.toFixed(2));
      const filled = Math.max(0, Math.min(12, Math.round((12 * window.remaining) / 100)));
      const bar = terminal ? '█'.repeat(filled) + '░'.repeat(12 - filled) + '  ' : '';
      let reset = window.resetsAt;
      if (terminal && Number.isFinite(Date.parse(reset))) {
        reset = new Date(reset).toLocaleString(undefined, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          timeZoneName: 'short'
        });
      }
      lines.push(
        '  ' + label.padEnd(8) + bar + (percent + '% left').padEnd(12) + (reset ? ' resets ' + reset : '')
      );
    }
    if (account.available === null)
      lines.push('  Allowance unknown. Automatic routing will skip this account.');
    const warning = overageWarning(account);
    if (warning) lines.push('  ' + warning);
  }
  if (!lines.length) lines.push(`No providers enabled. Run ${cli} setup.`);
  else if (!report.route.length)
    lines.push('', `No automatic route. Run ${cli} setup or ${cli} help route.`);
  output(report, lines.join('\n'));

  return report.providers.some(item => item.error) ? 1 : 0;
}

/** Explain provider settings that can permit extra spending. */
export function overageWarning(account) {
  if (account.overage === 'unlimited')
    return 'Unlimited paid overage is on. Check the provider spending limit.';

  return account.overage === true || (account.overage && !['disabled', 'off'].includes(account.overage))
    ? 'Paid overage may apply. Check the provider spending limit.'
    : '';
}
