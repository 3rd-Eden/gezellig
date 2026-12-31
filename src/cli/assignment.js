import { isUtf8 } from 'node:buffer';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { text } from 'node:stream/consumers';
import { isDeepStrictEqual } from 'node:util';
import { runClient } from '../connect.js';
import { GatewayError } from '../errors.js';
import { supportsClientTools } from '../providers/interface.js';
import { AUTO, readRoute } from '../providers/registry.js';
import { checkAllowance } from '../providers/subscription.js';
import { splitModel } from '../server.js';
import { overageWarning } from './routing.js';

/** Apply the same spending limits at selection and inside the provider before each prompt. */
export function assignmentPolicy({ model, reserve }, env) {
  const value = reserve ?? env.SUBSCRIPTION_RESERVE ?? '0';
  if (!/^\d+(?:\.\d+)?$/.test(value) || Number(value) > 100)
    throw Error('Use a reserve percentage from 0 to 100.');
  if (model !== undefined && (model === AUTO || !splitModel(model) || /\s/.test(model)))
    throw Error('Use --model with a fixed provider/model ID.');
  const floor = Number(value);

  return function check(account, id) {
    if (account.standardSpeed === false || /fast|(?:^|\/)(auto|default|router|fusion)(?:$|[-_.:])/i.test(id))
      throw new GatewayError('Choose a fixed standard-speed model.');
    const windows =
      account.modelWindows && Object.hasOwn(account.modelWindows, id)
        ? account.modelWindows[id]
        : account.windows;
    if (!Array.isArray(windows) || !windows.length) throw new GatewayError('Unknown quota.');
    const now = Date.now();
    for (const { remaining, resetsAt } of windows) {
      if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100 || !(Date.parse(resetsAt) > now))
        throw new GatewayError('Unknown or stale quota.');
      if (remaining === 0) throw new GatewayError('No included usage left.');
      if (remaining <= floor) throw new GatewayError('At or below the ' + floor + '% reserve.');
    }
  };
}

// Check the original file again before copying back an edit. A local change takes precedence.
async function contents(path) {
  const stat = await lstat(path).catch(function missing(error) {
    if (error.code !== 'ENOENT') throw error;
  });
  const check = stat ? path : dirname(path);
  if ((stat && (!stat.isFile() || stat.nlink !== 1)) || (await realpath(check)) !== check)
    throw Error('Use regular workspace files without links.');
  if (!stat) return null;
  const bytes = await readFile(path);
  if (!isUtf8(bytes) || bytes.includes(0)) throw Error('Use UTF-8 text files.');

  return bytes.toString();
}

/** Run exactly one assignment. Route changes can stop it but never redirect it after launch. */
export async function runAssignment({
  app,
  settings,
  store,
  enabled,
  token,
  policy,
  output,
  reject,
  writeErr,
  options,
  stdin,
  signal
}) {
  let selected;
  let refusal;
  let workspace;
  try {
    const task = stdin.isTTY ? '' : (typeof stdin === 'string' ? stdin : await text(stdin)).trim();
    if (!task) throw Error('Supply the assignment on stdin.');

    // A grant never includes a directory, a link or repository metadata.
    const { read = [], write = [] } = options;
    const targets = new Set(write.map(path => resolve(path)));
    const sources = new Set(read.map(path => resolve(path)));
    const files = new Set([...sources, ...targets]);
    const inputs = await Promise.all(
      Array.from(files, async function input(path) {
        const local = relative(process.cwd(), path);
        if (
          !local ||
          isAbsolute(local) ||
          local.split(sep).some(part => part === '..' || part.toLowerCase() === '.git') ||
          /[\x00-\x1f*?\[\]]/.test(path)
        )
          throw Error('Use individual workspace files.');
        const content = await contents(path);
        if (content === null && sources.has(path)) throw Error('Missing input file: ' + local);

        return { path: local, writable: targets.has(path), content };
      })
    );

    const writes = targets.size > 0;
    const pin = options.model;
    const automatic = !pin || options.optional;
    const route = automatic ? (settings.route ?? (await store.get('route')) ?? []) : [pin];
    const reasons = [];
    for (const model of await readRoute(store, enabled, route)) {
      if (pin && pin !== model) continue;
      const { name, upstream } = splitModel(model);
      const provider = enabled.find(item => item.name === name);
      if (!provider?.status || provider.billing !== 'subscription') continue;
      try {
        const account = await provider.status();
        checkAllowance(name, account, upstream, policy);
        if (writes && !(await supportsClientTools(provider))) throw new GatewayError('Text only.');
        const warning = overageWarning(account);
        selected = { provider: name, model, ...(warning && { warning }) };
        break;
      } catch (error) {
        reasons.push(
          model + ': ' + (error instanceof GatewayError ? error.message : 'Account check failed.')
        );
      }
    }
    if (!selected) {
      const reason = reasons.join(' ') || 'No enabled subscription on this route.';
      output({ status: 'skipped', reason }, reason);

      return 1;
    }

    if (selected.warning && !options.json) writeErr(selected.model + ': ' + selected.warning);
    let confirmed = false;
    app.addHook('preHandler', async function restrict(request) {
      if (
        request.method !== 'POST' ||
        request.url !== '/v1/responses' ||
        request.body?.model !== selected.model
      )
        throw new GatewayError('The assignment requires its selected model.');
      if (
        (await settings.changed()) ||
        (automatic && !settings.route && !isDeepStrictEqual(route, await store.get('route')))
      ) {
        refusal = 'The route changed.';
        throw new GatewayError(refusal);
      }
      const provider = enabled.find(item => item.name === selected.provider);
      const account = await provider.status();
      try {
        checkAllowance(provider.name, account, splitModel(selected.model).upstream, policy);
      } catch (error) {
        if (error instanceof GatewayError) refusal = error.message;
        throw error;
      }
      request.body.tools = writes ? request.body.tools?.filter(tool => tool.name === 'apply_patch') : [];
    });
    app.addHook('onSend', async function receipt(request, reply) {
      if (reply.getHeader('x-gezellig-model') === encodeURI(selected.model)) confirmed = true;
    });

    // The client can write only to a private copy. Never grant the project directory.
    if (writes) {
      workspace = await realpath(await mkdtemp(join(tmpdir(), 'gezellig-task-')));
      for (const file of inputs) {
        if (!file.writable) continue;
        const path = join(workspace, file.path);
        await mkdir(dirname(path), { recursive: true });
        if (file.content !== null) await writeFile(path, file.content, { flag: 'wx' });
      }
    }
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const reply = await runClient({
      client: 'codex',
      model: selected.model,
      catalog: [selected.model],
      url: address + '/v1',
      token,
      env: { GEZELLIG_BENCHMARKS: 'offline' },
      args: [],
      assignment: { task, inputs, signal, workspace }
    });
    if (!confirmed || !reply) throw Error('Missing worker reply.');
    if (writes) {
      // Validate all outputs before writing any of them. Preserve concurrent local changes.
      const edits = [];
      for (const { path, writable, content } of inputs) {
        if (!writable) continue;
        const updated = await contents(join(workspace, path));
        if (updated === content) continue;
        if (updated === null) return reject('Assignments cannot delete files.', selected);
        if ((await contents(resolve(path))) !== content)
          return reject('Kept local changes to ' + path + '. Review the file before retrying.', selected);
        edits.push({ path, updated, flag: content === null ? 'wx' : 'w' });
      }
      for (const { path, updated, flag } of edits) await writeFile(path, updated, { flag });
    }
    if (!options.json) writeErr('Model: ' + selected.model);
    output({ status: 'completed', ...selected, reply }, reply);

    return 0;
  } catch (error) {
    const reason =
      selected && error.code !== 'sandbox_unavailable'
        ? (refusal || 'Assignment failed.') + ' Check for partial edits before continuing.'
        : error.message;

    return reject(reason, selected);
  } finally {
    if (workspace) await rm(workspace, { recursive: true, force: true });
  }
}
