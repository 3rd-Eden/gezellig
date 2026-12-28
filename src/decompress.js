import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import stripBomStream from 'strip-bom-stream';
import { GatewayError } from './errors.js';

const METHODS = new Set(['POST', 'PUT', 'PATCH']);
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** Decode a request stream and count the encoded bytes for Fastify. */
export async function decompressRequest(request, payload) {
  if (!METHODS.has(request.method)) return payload;
  const codings = [];
  const header = request.headers['content-encoding'];
  for (const part of (Array.isArray(header) ? header.join(',') : header ?? '').split(',')) {
    const name = part.trim().toLowerCase();
    if (!name || name === 'identity') continue;
    if (name === 'gzip' || name === 'x-gzip') codings.push('gzip');
    else if (name === 'zstd' || name === 'x-zstd') codings.push('zstd');
    else throw new GatewayError('Unsupported content encoding.', {
      status: 400,
      code: 'invalid_content_encoding'
    });
  }

  if (codings.length === 0) {
    if (request.headers['content-length'] === '0') return payload;
    const iterator = payload[Symbol.asyncIterator]();
    const chunks = [];
    let length = 0;
    try {
      while (length < ZSTD_MAGIC.length) {
        const next = await iterator.next();
        if (next.done) break;
        chunks.push(next.value);
        length += next.value.length;
      }
    } catch (error) {
      await iterator.return?.().catch(function ignoreReturnError() {});
      throw error;
    }

    const prefix = Buffer.concat(chunks, Math.min(length, ZSTD_MAGIC.length));
    const stream = Readable.from((async function* replay() {
      try {
        yield* chunks;
        yield* iterator;
      } finally {
        await iterator.return?.().catch(function ignoreReturnError() {});
      }
    })());
    if (!prefix.equals(ZSTD_MAGIC)) return stream;
    codings.push('zstd');
    payload = stream;
  }

  if (codings.includes('zstd') && typeof zlib.createZstdDecompress !== 'function') {
    throw new GatewayError('Unsupported content encoding.', {
      status: 400,
      code: 'invalid_content_encoding'
    });
  }

  const decoders = codings.reverse().map(coding =>
    coding === 'gzip' ? zlib.createGunzip() : zlib.createZstdDecompress()
  );
  const decoded = new PassThrough();
  pipeline(payload, ...decoders, stripBomStream(), decoded).catch(function onPipelineError(error) {
    decoded.destroy(error);
  });
  const output = Readable.from((async function* body() {
    try {
      yield* decoded;
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError('Invalid compressed request body.', {
        status: 400,
        code: 'invalid_content_encoding'
      });
    } finally {
      decoded.destroy();
    }
  })());
  Object.defineProperty(output, 'receivedEncodedLength', {
    get() {
      return decoders[0].bytesWritten;
    }
  });

  return output;
}
