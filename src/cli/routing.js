import { percentLeft, windowLabel } from '../model-description.js';
import { providerLabel } from './help.js';
import { usesSignIn } from '../providers/interface.js';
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
  output,
  route
}) {
  if (route && command === 'route' && args.length) {
    writeErr('Edit auto in the configuration file or remove it before saving a route.');

    return 1;
  }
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
        ? subscriptions.filter(usesSignIn)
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
    kept = Boolean(route) || await store.lock('route', async function update(lease) {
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
    order = await readRoute(store, await selection(store, registered, defaults), route);
    if (route) lines.push('Kept the route from the configuration file.');
    else if (kept) lines.push(`Kept your route. Run ${cli} route auto to choose models again.`);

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
    } else order = await readRoute(store, enabled, route);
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
export function showUsage(report, output, terminal, registered, cli, filtered, route) {
  const lines = [];
  if (!filtered && report.route.length) {
    const policy = report.strategy === 'reset' ? 'earliest reset first' : 'fixed order';
    lines.push(
      AUTO + ' (' + policy + ')',
      '  Text   ' + (report.next.text || 'no available model'),
      '  Tools  ' + (report.next.tools || 'no available model')
    );
  }
  for (const account of report.providers) {
    const status = account.error || account.plan || account.detail || (account.configured ? '' : 'setup needed');
    const label = providerLabel(registered.find(provider => provider.name === account.name) || account);
    if (lines.length) lines.push('');
    lines.push(
      [
        [label, ...(account.aliases ?? []).map(name => providerLabel({ name }))].join(' / ').padEnd(16),
        account.billing ? '(' + account.billing + ')' : '',
        status.replaceAll('gezellig ', `${cli} `),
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
      const label = windowLabel(window.minutes, account.name);
      const balance = percentLeft(window.remaining);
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
        '  ' + label.padEnd(8) + bar + balance.padEnd(12) + (reset ? ' resets ' + reset : '')
      );
    }
    if (account.available == null && !account.credit)
      lines.push('  Allowance unknown. Automatic routing will skip this account.');
    const warning = overageWarning(account);
    if (warning) lines.push('  ' + warning);
  }
  if (!lines.length) lines.push(`No allowances enabled. Run ${cli} setup.`);
  else if (!filtered && !report.route.length && route)
    lines.push('', `No active models on the configured route. Check auto and ${cli} providers.`);
  else if (!filtered && !report.route.length)
    lines.push('', `No automatic route. Run ${cli} setup or ${cli} help route.`);
  output(report, lines.join('\n'));

  return report.providers.some(item => item.error) ? 1 : 0;
}

/** Explain provider settings that can permit extra spending. */
export function overageWarning(account) {
  if (account.overage == null) {
    if (account.available !== true || (account.billing && account.billing !== 'subscription')) return '';

    return 'Paid overage settings are unknown. Check the provider spending limit.';
  }
  if (account.overage === 'unlimited')
    return 'The provider reports no overage cap. Check your balance and spending settings.';

  return account.overage === true || (account.overage && !['disabled', 'off'].includes(account.overage))
    ? 'Paid overage may apply. Check the provider spending limit.'
    : '';
}
