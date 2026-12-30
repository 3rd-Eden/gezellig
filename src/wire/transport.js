import { Readable } from 'node:stream';
import { INFER_TIMEOUT_MS } from '../constants.js';
import { GatewayError } from '../errors.js';
import { sse } from './text.js';

/** Stop a request or the entire gateway with the same client-disconnect error. */
export function abortRequest(controller) {
  controller.abort(new GatewayError('Request aborted.', { status: 499, type: 'api_error' }));
}

/** Cancel inference on timeout, client disconnect or gateway shutdown. */
export function requestSignal(request, reply, lifetime) {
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

/** Stream events in the requested protocol, including errors after headers were sent. */
export function sendStream(reply, chunks, path) {
  reply.header('content-type', 'text/event-stream; charset=utf-8');
  reply.header('cache-control', 'no-cache');
  reply.header('connection', 'keep-alive');

  const events = (async function* streamEvents() {
    try {
      yield* chunks;
    } catch (error) {
      const message = error instanceof GatewayError ? error.message : 'Provider stream failed.';
      const detail = { message, type: 'api_error', code: error.code ?? null };
      if (path === '/v1/chat/completions') yield sse(null, { error: detail });
      else if (path === '/v1/messages') yield sse('error', { type: 'error', error: detail });
      else yield sse('error', { type: 'error', message, code: detail.code ?? 'server_error', param: null });
    }
  })();

  return reply.send(Readable.from(events));
}

/** Forward an upstream response without re-encoding its body. */
export function sendUpstream(reply, upstream) {
  reply.code(upstream.status);
  if (upstream.stream) {
    reply.header('content-type', 'text/event-stream');

    return reply.send(Readable.fromWeb(upstream.body));
  }
  if (upstream.contentType) reply.header('content-type', upstream.contentType);

  return reply.send(upstream.body);
}
