import { createServer as createHttpServer } from 'node:http';
import { Readable } from 'node:stream';
import diagnostics from 'diagnostics';
import Fastify from 'fastify';
import shrubbery from 'shrubbery';
import pkg from '../package.json' with { type: 'json' };
import { restartCodex as defaultRestartCodex } from './codex.js';
import { HOSTNAME, INFER_TIMEOUT_MS, PORT, PUBLIC_URL, RESPONSE_LIMIT } from './constants.js';
import { decompressRequest } from './decompress.js';
import { anthropicErrorType, GatewayError } from './errors.js';
import { CODEX_AUTH_PATH, proxyNative, readCodexAuth } from './passthrough.js';
import {
  configuredCatalog,
  providerNotConfigured,
  providerStates,
  registerProvider,
  supportsClientTools,
  usage
} from './providers/interface.js';
import { PlatformPreflightError } from './providers/openai.js';
import { AUTO, defaultProviders, readRoute, selection } from './providers/registry.js';
import { checkAllowance } from './providers/subscription.js';
import { chatChunks, chatCompletion, limitAssistantText, parseChat } from './wire/chat.js';
import { collectEvents } from './wire/events.js';
import { messageChunks, messageObject, parseMessages } from './wire/messages.js';
import { parseModel } from './wire/model.js';
import { parseResponses, responseChunks, responseObject } from './wire/responses.js';
import { id, sse } from './wire/text.js';

const log = diagnostics('gezellig:server');

export { HOSTNAME, PORT, PUBLIC_URL };

/** Split the first slash only. Proxies can have nested model IDs. */
export function splitModel(modelId) {
  if (typeof modelId !== 'string') return null;
  const index = modelId.indexOf('/');
  if (index <= 0 || index === modelId.length - 1) return null;
  const name = modelId.slice(0, index);
  const upstream = modelId.slice(index + 1);
  if (!name || !upstream) return null;

  return { name, upstream };
}

/** Accept only the named loopback host and the configured port. */
export function acceptedHost(header, hostname = HOSTNAME, port = String(PORT)) {
  if (typeof header !== 'string') return false;
  const value = header.trim().toLowerCase();
  if (!value) return false;

  let host = value;
  let portText;
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end < 0) return false;
    host = value.slice(1, end);
    const rest = value.slice(end + 1);
    if (rest.length === 0) portText = undefined;
    else if (rest.startsWith(':')) portText = rest.slice(1);
    else return false;
  } else {
    const colon = value.lastIndexOf(':');
    if (colon !== -1 && value.indexOf(':') === colon) {
      host = value.slice(0, colon);
      portText = value.slice(colon + 1);
    }
  }

  if (host !== hostname) return false;
  if (portText == null) return true;

  return portText === port;
}

/**
 * Create a loopback gateway. Supply providers for an embedded gateway or
 * use the saved selection from the CLI. No subscription starts on import.
 */
export function createServer({
  sdk,
  store,
  env = process.env,
  parkTimeoutMs,
  scratchDir,
  providers,
  defaults,
  route,
  responseLimit = RESPONSE_LIMIT,
  nativePassthrough = false,
  token = env.GEZELLIG_TOKEN,
  restartCodex = defaultRestartCodex,
  fetch: fetchImpl = globalThis.fetch,
  readAuth,
  authPath = CODEX_AUTH_PATH,
  allowLoopbackAddress = false,
  codexOnly = false
} = {}) {
  const registered =
    providers ?? defaultProviders({ sdk, store, env, parkTimeoutMs, scratchDir, fetch: fetchImpl });
  const initial = defaults ?? registered.filter(item => providers || !item.status).map(item => item.name);
  const active = () => selection(store, registered, initial);
  const routes = shrubbery({ models: new Map(), infer: new Map() });
  const names = new Set();
  for (const provider of registered) {
    if (names.has(provider.name)) throw new Error('Duplicate provider: ' + provider.name);
    names.add(provider.name);
    registerProvider(routes, provider);
  }

  const responses = new Map();
  const lifetime = new AbortController();
  const app = Fastify({ logger: false, bodyLimit: 25 * 1024 * 1024 });
  let cached;
  async function resolveModel(model, enabled) {
    const split = splitModel(model);
    if (split) {
      const provider = enabled.find(item => item.name === split.name);
      if (provider) return { ...split, provider };
      if (names.has(split.name)) {
        throw new GatewayError(`Provider ${split.name} is disabled. Run gezellig enable ${split.name}.`, {
          status: 404,
          code: 'provider_disabled'
        });
      }

      return null;
    }
    if (model.includes('/')) return null;
    const key = enabled.map(item => item.name).join('/');
    if (!cached || cached.key !== key || cached.expires < Date.now()) {
      const { catalog, states } = await configuredCatalog(
        routes,
        enabled.filter(item => item.billing !== 'platform')
      );
      const failure = states.find(state => state.error);
      if (failure) {
        throw new GatewayError(failure.error, { status: 502, type: 'api_error', code: 'catalog_failed' });
      }
      cached = { key, catalog, expires: Date.now() + 15000 };
    }
    const matches = catalogMatches(cached.catalog, model);
    if (matches.length !== 1) return null;
    const match = matches[0];

    return { ...match, provider: enabled.find(item => item.name === match.name) };
  }

  app.addHook('onRequest', async function authorize(request, reply) {
    const { host, origin, authorization } = request.headers;
    const port = String(app.server.address()?.port ?? PORT);
    if (!acceptedHost(host) && !(allowLoopbackAddress && acceptedHost(host, '127.0.0.1', port))) {
      return rejectHost(reply, request.url);
    }
    if (origin && origin !== 'http://' + host) {
      throw new GatewayError('Cross-origin requests are disabled.', { status: 403, code: 'invalid_origin' });
    }
    if (token && authorization !== 'Bearer ' + token && request.headers['x-api-key'] !== token) {
      throw new GatewayError('Provide the local gateway token.', {
        status: 401,
        type: 'authentication_error'
      });
    }
  });

  app.addHook('preParsing', (request, reply, payload) => decompressRequest(request, payload));
  app.removeContentTypeParser('application/json');
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, function parse(request, body, done) {
    request.rawBody = body;
    parseJson(request, body.toString('utf8'), done);
  });

  app.setErrorHandler(function report(error, request, reply) {
    const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
    const message = error instanceof GatewayError || status < 500 ? error.message : 'Internal error.';
    log('failed %s %s %d', request.method, request.routeOptions.url, status);
    if (request.url.startsWith('/v1/messages')) {
      return reply.code(status).send({ type: 'error', error: { type: anthropicErrorType(status), message } });
    }

    return reply.code(status).send({
      error: {
        message,
        type: error.type || (status >= 500 ? 'api_error' : 'invalid_request_error'),
        code: error.code || null
      }
    });
  });

  app.get('/health', async () => ({
    ok: true,
    url: PUBLIC_URL,
    status: 'ok',
    version: pkg.version,
    gateway: true,
    providers: await providerStates(await active())
  }));
  const isCodexClient = request =>
    codexOnly ||
    request.headers['x-gezellig-client'] === 'codex' ||
    /codex/i.test(request.headers['user-agent'] ?? '') ||
    /codex/i.test(request.headers.originator ?? '');
  app.get('/v1/usage', async request => usageReport(isCodexClient(request)));
  app.post('/api/restart-codex', async function restart() {
    if (restartCodex === defaultRestartCodex && !token) {
      throw new GatewayError('Set GEZELLIG_TOKEN before restarting Codex.', {
        status: 403,
        code: 'restart_disabled'
      });
    }
    await restartCodex();

    return { status: 'success' };
  });

  async function usageReport(codexClient = false) {
    const enabled = (await active()).filter(item => !codexClient || item.billing !== 'platform');
    const policy = route ?? (await store?.get?.('route')) ?? [];
    const [providers, order] = await Promise.all([usage(enabled), readRoute(store, enabled, policy)]);
    const next = { text: null, tools: null };
    for (const id of order) {
      const { name, upstream } = splitModel(id);
      const account = providers.find(item => item.name === name);
      if (account?.billing === 'platform') {
        const prior = order[order.indexOf(id) - 1];
        const codex = providers.find(item => item.name === 'codex');
        if (!prior?.startsWith('codex/') || !codex?.cappedModels?.includes(prior.slice(6))) continue;
      }
      if (!account?.configured || !account.available || !account.models?.includes(upstream)) continue;
      next.text ??= id;
      if (account.tools) next.tools ??= id;
    }

    return { providers, route: order, strategy: policy.strategy ?? 'fixed', next };
  }

  async function catalogReport(codexClient = false) {
    const enabled = (await active()).filter(item => !codexClient || item.billing !== 'platform');
    const report = await configuredCatalog(routes, enabled);
    const order = await readRoute(store, enabled, route);
    if (order.some(id => report.catalog.some(item => item.id === id))) {
      report.catalog.unshift({ id: AUTO, display_name: 'Gezellig automatic route', owned_by: 'gezellig' });
    }

    return report;
  }

  async function listModels(request) {
    const { catalog, states } = await catalogReport(isCodexClient(request));

    return {
      object: 'list',
      data: catalog.map(entry => ({
        id: entry.id,
        object: 'model',
        created: 0,
        owned_by: entry.owned_by || splitModel(entry.id)?.name || 'provider',
        display_name: entry.display_name || entry.id
      })),
      providers: states
    };
  }
  app.get('/v1/models', listModels);
  app.get('/v1/models/', listModels);
  app.get('/v1/responses/:responseId', async function retrieve(request) {
    const found = responses.get(request.params.responseId);
    if (!found) {
      throw new GatewayError(`Unknown response: ${request.params.responseId}`, {
        status: 404,
        code: 'response_not_found'
      });
    }

    return found.public;
  });

  app.post('/v1/chat/completions', handle);
  app.post('/v1/responses', handle);
  app.post('/v1/messages', handle);

  async function handle(request, reply) {
    const path = request.routeOptions.url;
    const model = parseModel(request.body);
    const signal = requestSignal(request, reply, lifetime.signal);
    const enabled = await active();
    const automatic = model === AUTO;
    const codexClient = isCodexClient(request);
    const legacy = nativePassthrough && !automatic && path !== '/v1/messages';
    let resolved;
    if (!automatic) {
      try {
        resolved = await resolveModel(model, enabled);
      } catch (error) {
        if (!legacy || error.code !== 'catalog_failed') throw error;
      }
      if (!resolved && legacy) {
        if (token) {
          delete request.headers.authorization;
          delete request.headers['x-api-key'];
        }

        return sendUpstream(
          reply,
          await proxyNative({
            request,
            fetch: fetchImpl,
            readAuth: readAuth ?? (() => readCodexAuth(authPath)),
            env,
            signal
          })
        );
      }
      if (!resolved) throw unknownModel(model);
      if (codexClient && resolved.provider.billing === 'platform') {
        throw new GatewayError(
          'Codex cannot use the OpenAI Platform allowance. Choose a subscription model.',
          {
            code: 'client_billing_unsupported'
          }
        );
      }
      if (resolved.provider.forward) {
        if (!(await resolved.provider.configured())) throw providerNotConfigured(resolved.name);
        reply.header('x-gezellig-model', encodeURI(resolved.name + '/' + resolved.upstream));

        return sendUpstream(
          reply,
          await resolved.provider.forward({ request, upstream: resolved.upstream, signal })
        );
      }
    }

    checkContent(request.body.messages ?? request.body.input);
    const parsed =
      path === '/v1/chat/completions'
        ? parseChat(request.body)
        : path === '/v1/messages'
          ? parseMessages(request.body)
          : parseResponses(request.body, responses);
    const previous = responses.get(parsed.previousResponseId);
    const choices = automatic ? await readRoute(store, enabled, route) : [model];
    if (codexClient && automatic) {
      for (let index = choices.length - 1; index >= 0; index--) {
        if (choices[index].startsWith('openai/')) choices.splice(index, 1);
      }
    }
    if (!automatic && previous?.target && previous.target !== resolved.name + '/' + resolved.upstream) {
      throw new GatewayError('Continue the response with its original model.', {
        code: 'response_model_mismatch'
      });
    }
    if (automatic && previous?.target && previous.public.model !== AUTO) {
      throw new GatewayError('Continue the response with its original model.', {
        code: 'response_model_mismatch'
      });
    }
    if (automatic && previous?.target) {
      if (!choices.includes(previous.target)) throw unknownModel(previous.target);
      choices.splice(0, choices.length, previous.target);
    }
    if (automatic && !choices.length) {
      throw new GatewayError('No automatic route. Run gezellig route with enabled subscription models.', {
        status: 404,
        code: 'route_missing'
      });
    }
    const candidates = automatic
      ? await Promise.all(choices.map(id => resolveModel(id, enabled)))
      : [resolved];
    const { events, target, scope, billing, resumed } = await startTurn(
      routes,
      candidates,
      parsed,
      signal,
      automatic,
      previous
    );
    const nativeLimit = billing === 'platform';
    log('selected %s for %s (%s, %s)', encodeURI(target), path, billing, resumed ? 'tool result' : 'new turn');
    reply.header('x-gezellig-model', encodeURI(target));

    if (path === '/v1/chat/completions') {
      const limited = nativeLimit ? events : limitAssistantText(events, parsed);
      if (!parsed.stream) return chatCompletion(await collectEvents(limited), model);

      return sendStream(reply, chatChunks(limited, model), path);
    }
    if (path === '/v1/messages') {
      if (!parsed.stream) return messageObject(await collectEvents(events), model);

      return sendStream(reply, messageChunks(events, model), path);
    }

    const context = {
      id: id('resp_'),
      createdAt: Math.floor(Date.now() / 1000),
      model,
      instructions: parsed.instructions,
      previousResponseId: parsed.previousResponseId,
      namespaces: parsed.namespaces,
      customTools: parsed.customTools,
      nativeLimit,
      maxOutputTokens: nativeLimit && parsed.maxOutputTokens !== 0 ? null : parsed.maxOutputTokens,
      onComplete(body, collected) {
        if (request.body.store !== false && responseLimit > 0) {
          remember(responses, responseLimit, body, parsed.messages, collected, target, scope);
        }
      }
    };
    if (parsed.stream) return sendStream(reply, responseChunks(events, context), path);
    const collected = await collectEvents(events);
    const body = responseObject(collected, context);
    context.onComplete(body, collected);

    return body;
  }

  app.addHook('preClose', async function cancelRequests() {
    abortRequest(lifetime);
  });
  app.addHook('onClose', async function dispose() {
    responses.clear();
    await Promise.all(registered.map(provider => provider.dispose?.()));
  });
  app.decorate('gezellig', {
    catalog: async () => (await catalogReport()).catalog,
    catalogReport,
    usage: usageReport,
    providers: async () => providerStates(await active()),
    responses
  });

  return app;
}

function unknownModel(model) {
  return new GatewayError(`Unknown model: ${model}. Run gezellig models and use a provider/model ID.`, {
    status: 404,
    code: 'model_not_found'
  });
}

// Do not silently drop part of an editor request. A forwarding provider
// receives the original input and implements its own content types.
function checkContent(parts) {
  if (!Array.isArray(parts)) return;
  for (const part of parts) {
    if (
      [
        'image',
        'image_url',
        'input_image',
        'input_audio',
        'audio',
        'file',
        'input_file',
        'document',
        'video'
      ].includes(part?.type)
    ) {
      throw new GatewayError('This model accepts text and tool results only. Remove the attachment.', {
        code: 'unsupported_content'
      });
    }
    if (part?.content) checkContent(part.content);
    if (part?.output) checkContent(part.output);
  }
}

// Commit to a provider on its first event. A retry after that point can
// duplicate a tool call or send part of a conversation to the wrong account.
async function startTurn(routes, candidates, parsed, signal, automatic, previous) {
  const input = {
    messages: parsed.messages,
    tools: parsed.tools,
    namespaces: parsed.namespaces,
    customTools: parsed.customTools,
    toolChoice: parsed.toolChoice,
    maxOutputTokens: parsed.maxOutputTokens
  };
  if (parsed.tool_choice) {
    input.toolChoice =
      typeof parsed.tool_choice === 'string'
        ? { mode: parsed.tool_choice }
        : { mode: 'function', name: parsed.tool_choice.function.name };
  }
  if (parsed.max_tokens || parsed.max_completion_tokens) {
    input.maxOutputTokens = Math.min(parsed.max_tokens ?? Infinity, parsed.max_completion_tokens ?? Infinity);
  }
  const names = new Set();
  for (const tool of input.tools) {
    if (typeof tool.name !== 'string' || /[\s\u0000-\u001f]/u.test(tool.name) || names.has(tool.name)) {
      throw new GatewayError('Use a unique tool name without spaces or control characters.', {
        code: 'invalid_tool'
      });
    }
    names.add(tool.name);
  }
  const pending = candidates.filter(({ provider, upstream }) =>
    provider.pendingRun?.({ ...input, model: upstream })
  );
  if (pending.length > 1 || (automatic && !pending.length && parsed.messages.at(-1)?.role === 'tool')) {
    throw new GatewayError('No matching tool call for this route. Start a new turn.', {
      status: 400,
      code: 'tool_session_missing'
    });
  }
  if (pending.length) candidates = pending;
  let failure;
  let codexCapped = false;
  for (const { provider, name, upstream } of candidates) {
    signal.throwIfAborted();
    if (automatic && provider.billing === 'platform' && !previous?.target && !pending.length && !codexCapped)
      continue;
    let dispatched = false;
    try {
      if (!pending.length) {
        if (
          input.tools.length &&
          input.toolChoice?.mode !== 'none' &&
          !(await supportsClientTools(provider))
        ) {
          throw new GatewayError(`${name} accepts text only. Choose a tool-capable model.`, {
            code: 'tools_unsupported'
          });
        }
        if (provider.status && automatic && provider.billing !== 'platform')
          checkAllowance(name, await provider.status(), upstream);
        else if (!provider.status && !(await provider.configured())) throw providerNotConfigured(name);
      }
      signal.throwIfAborted();
      dispatched = true;
      const scope = previous?.scope ?? {};
      const { value, error } = await routes.exec(
        'infer',
        name,
        { ...input, model: upstream, automatic },
        { signal, scope }
      );
      if (error) throw error;
      const iterator = value?.[Symbol.asyncIterator]?.();
      const first = await iterator?.next();
      if (!first || first.done)
        throw new GatewayError('Provider returned no stream.', { status: 502, type: 'api_error' });

      return {
        events: replay(first.value, iterator),
        target: name + '/' + upstream,
        scope,
        billing: provider.billing ?? 'external',
        resumed: pending.length > 0
      };
    } catch (error) {
      // The client can leave while a shared account check is still running.
      if (!dispatched) signal.throwIfAborted();
      if (name === 'codex' && error instanceof GatewayError && error.code === 'codex_usage_limit')
        codexCapped = true;
      if (!automatic || previous?.target || pending.length || signal.aborted || !(error instanceof GatewayError))
        throw error;

      const localRefusal = provider.billing === 'platform' && error instanceof PlatformPreflightError;
      const retryable = [
        'provider_not_configured',
        'quota_exhausted',
        'quota_unknown',
        'model_not_found',
        'tools_unsupported',
        'codex_usage_limit'
      ];
      if (!localRefusal && !retryable.includes(error.code) && (dispatched || error.statusCode !== 503))
        throw error;
      if (!failure || failure.code === 'tools_unsupported' || error.statusCode === 429) failure = error;
    }
  }
  throw failure ?? unknownModel(parsed.model);
}

async function* replay(first, iterator) {
  try {
    yield first;
    for (;;) {
      const next = await iterator.next();
      if (next.done) return;
      yield next.value;
    }
  } finally {
    await iterator.return?.();
  }
}

/** Listen on both loopback interfaces and close both with Fastify. */
export async function listen(app) {
  await app.listen({ host: '127.0.0.1', port: PORT });
  const v6 = createHttpServer(function forward(req, res) {
    app.server.emit('request', req, res);
  });
  app.v6Server = v6;
  const originalClose = app.close.bind(app);
  app.close = async function closeLoopback() {
    const closing = originalClose();
    if (v6.listening) {
      await new Promise(function closeV6(resolve, reject) {
        v6.close(error => (error ? reject(error) : resolve()));
      });
    }

    return closing;
  };

  try {
    await new Promise(function listenV6(resolve, reject) {
      v6.once('error', reject);
      v6.listen({ host: '::1', port: PORT, ipv6Only: true }, function listening() {
        v6.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await app.close();
    throw error;
  }

  log('listening on 127.0.0.1 and ::1 port %d', PORT);

  return app;
}

function catalogMatches(catalog, modelId) {
  const matches = [];
  const suffix = `/${modelId}`;
  for (const entry of catalog) {
    const id = entry && typeof entry.id === 'string' ? entry.id : '';
    const split = splitModel(id);
    if (!split || split.name === 'openai') continue;
    if (split.upstream === modelId || id.endsWith(suffix)) matches.push(split);
  }

  return matches;
}

function abortRequest(controller) {
  controller.abort(new GatewayError('Request aborted.', { status: 499, type: 'api_error' }));
}

function requestSignal(request, reply, lifetime) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), INFER_TIMEOUT_MS);
  timer.unref();
  const abort = () => abortRequest(controller);
  request.raw.on('aborted', abort);
  reply.raw.on('close', function disconnected() {
    if (!reply.raw.writableFinished) abort();
  });
  const clear = () => clearTimeout(timer);
  controller.signal.addEventListener('abort', clear, { once: true });
  reply.raw.on('finish', clear);

  return AbortSignal.any([controller.signal, lifetime]);
}

function rejectHost(reply, url) {
  const message = `Host must be ${HOSTNAME}.`;
  if (url.startsWith('/v1/messages')) {
    return reply.code(421).send({
      type: 'error',
      error: { type: 'invalid_request_error', message }
    });
  }

  return reply.code(421).send({
    error: { message, type: 'invalid_request_error', code: 'invalid_host' }
  });
}

async function* streamEvents(chunks, path) {
  try {
    yield* chunks;
  } catch (error) {
    const message = error instanceof GatewayError ? error.message : 'Provider stream failed.';
    const detail = { message, type: 'api_error', code: error.code ?? null };
    if (path === '/v1/chat/completions') yield sse(null, { error: detail });
    else if (path === '/v1/messages') yield sse('error', { type: 'error', error: detail });
    else yield sse('error', { type: 'error', message, code: detail.code ?? 'server_error', param: null });
  }
}

function sendStream(reply, chunks, path) {
  reply.header('content-type', 'text/event-stream; charset=utf-8');
  reply.header('cache-control', 'no-cache');
  reply.header('connection', 'keep-alive');

  return reply.send(Readable.from(streamEvents(chunks, path)));
}

function remember(responses, limit, body, messages, collected, target, scope) {
  responses.set(body.id, {
    public: body,
    target,
    scope,
    messages: [
      ...messages,
      {
        role: 'assistant',
        content: collected.text,
        toolCalls: collected.toolCalls.map(call => ({
          id: call.id,
          name: call.name,
          arguments: call.arguments
        }))
      }
    ]
  });
  while (responses.size > limit) responses.delete(responses.keys().next().value);
}

function sendUpstream(reply, upstream) {
  reply.code(upstream.status);
  if (upstream.stream) {
    reply.header('content-type', 'text/event-stream');

    return reply.send(Readable.fromWeb(upstream.body));
  }
  if (upstream.contentType) reply.header('content-type', upstream.contentType);

  return reply.send(upstream.body);
}
