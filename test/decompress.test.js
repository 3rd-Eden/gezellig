import assert from 'node:assert/strict';
import { request } from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';
import zlib from 'node:zlib';
import { createServer } from 'gezellig';

const host = { host: 'gezellig.localhost', 'content-type': 'application/json' };
const json = Buffer.from(JSON.stringify({ model: 'missing/model', input: 'Hello' }));
const bom = Buffer.from([0xef, 0xbb, 0xbf]);
const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function gateway() {
  return createServer({ providers: [], env: {} });
}

async function post(app, payload, headers = {}) {
  return app.inject({
    method: 'POST',
    url: '/v1/responses',
    headers: { ...host, ...headers },
    payload
  });
}

function unknownModel(response) {
  assert.equal(response.statusCode, 404);
  assert.equal(response.json().error.code, 'model_not_found');
}

function invalidEncoding(response, message) {
  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.json(), {
    error: { message, type: 'invalid_request_error', code: 'invalid_content_encoding' }
  });
}

test('routes plain and gzip JSON through the public gateway', async function plainAndGzip() {
  const app = gateway();
  try {
    unknownModel(await post(app, json));
    const withBom = Buffer.concat([bom, json]);
    for (const coding of ['gzip', 'x-gzip', 'GZip']) {
      const encoded = zlib.gzipSync(withBom);
      unknownModel(await post(app, encoded, { 'content-encoding': coding }));
    }
    const stacked = zlib.gzipSync(zlib.gzipSync(withBom));
    unknownModel(await post(app, stacked, { 'content-encoding': 'gzip, x-gzip' }));
  } finally {
    await app.close();
  }
});

test('rejects malformed inner gzip and unsupported codings', async function malformedCodings() {
  const app = gateway();
  try {
    invalidEncoding(await post(app, zlib.gzipSync(Buffer.from('not gzip')), {
      'content-encoding': 'gzip, gzip'
    }), 'Invalid compressed request body.');
    invalidEncoding(await post(app, Buffer.from('not gzip'), {
      'content-encoding': 'gzip'
    }), 'Invalid compressed request body.');
    invalidEncoding(await post(app, json, { 'content-encoding': 'br' }), 'Unsupported content encoding.');
  } finally {
    await app.close();
  }
});

test('preserves short inputs and handles split prefixes and encoded lengths', async function splitPrefixes() {
  const app = gateway();
  try {
    const encoded = zlib.gzipSync(Buffer.concat([bom, json]));
    const split = Readable.from([encoded.subarray(0, 1), encoded.subarray(1, 3), encoded.subarray(3)]);
    unknownModel(await post(app, split, {
      'content-encoding': 'gzip',
      'content-length': String(encoded.length)
    }));
    const short = await post(app, zlib.gzipSync(Buffer.from([0xef, 0xbb])), { 'content-encoding': 'gzip' });
    assert.equal(short.statusCode, 400);
    assert.equal(short.json().error.code, 'FST_ERR_CTP_INVALID_JSON_BODY');
    const wrongLength = await post(app, encoded, {
      'content-encoding': 'gzip',
      'content-length': String(encoded.length + 1)
    });
    assert.equal(wrongLength.statusCode, 400);
    assert.equal(wrongLength.json().error.code, 'FST_ERR_CTP_INVALID_CONTENT_LENGTH');
  } finally {
    await app.close();
  }
});

test('decodes announced and unannounced zstd on capable runtimes', {
  skip: typeof zlib.zstdCompressSync !== 'function' && 'Node has no native Zstandard'
}, async function nativeZstd() {
  const app = gateway();
  try {
    const encoded = zlib.zstdCompressSync(Buffer.concat([bom, json]));
    assert.deepEqual(encoded.subarray(0, 4), magic);
    for (const coding of ['zstd', 'x-zstd']) {
      unknownModel(await post(app, encoded, { 'content-encoding': coding }));
    }
    const split = Readable.from([encoded.subarray(0, 1), encoded.subarray(1, 3), encoded.subarray(3)]);
    unknownModel(await post(app, split, { 'content-length': String(encoded.length) }));
    const stacked = zlib.zstdCompressSync(zlib.gzipSync(Buffer.concat([bom, json])));
    unknownModel(await post(app, stacked, { 'content-encoding': 'gzip, zstd' }));
  } finally {
    await app.close();
  }
});

test('rejects unsupported native zstd or a damaged frame', async function invalidZstd() {
  const app = gateway();
  try {
    const response = await post(app, Buffer.concat([magic, Buffer.alloc(20, 0xff)]), { 'content-encoding': 'zstd' });
    invalidEncoding(response, typeof zlib.createZstdDecompress === 'function'
      ? 'Invalid compressed request body.'
      : 'Unsupported content encoding.');
    if (typeof zlib.createZstdDecompress !== 'function') {
      invalidEncoding(await post(app, magic), 'Unsupported content encoding.');
    }
  } finally {
    await app.close();
  }
});

test('enforces the decoded body limit', async function bodyLimit() {
  const app = gateway();
  try {
    const encoded = zlib.gzipSync(Buffer.alloc(25 * 1024 * 1024 + 1, 0x20));
    const response = await post(app, encoded, { 'content-encoding': 'gzip' });
    assert.equal(response.statusCode, 413);
  } finally {
    await app.close();
  }
});

test('an aborted compressed HTTP request leaves the gateway usable', async function abortedRequest() {
  const app = createServer({ providers: [], env: {}, allowLoopbackAddress: true });
  await app.listen({ host: '127.0.0.1', port: 0 });
  try {
    for (const encoding of [undefined, 'gzip']) {
      await new Promise(function abort(resolve) {
        const req = request({
          host: '127.0.0.1',
          port: app.server.address().port,
          path: '/v1/responses',
          method: 'POST',
          headers: { ...host, ...(encoding ? { 'content-encoding': encoding } : {}) }
        });
        app.server.once('request', function interrupt() {
          setImmediate(function closeRequest() {
            req.destroy();
          });
        });
        req.on('error', function ignoreAbortError() {});
        req.on('close', resolve);
        req.write(encoding ? zlib.gzipSync(json).subarray(0, 8) : Buffer.from([0x28, 0xb5]));
      });
    }
    const response = await fetch(`${app.listeningOrigin}/v1/responses`, {
      method: 'POST',
      headers: { ...host, 'content-encoding': 'gzip' },
      body: zlib.gzipSync(json)
    });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, 'model_not_found');
  } finally {
    await app.close();
  }
});

test('decodes put and patch bodies', async function putAndPatch() {
  const app = gateway();
  app.route({
    method: ['PUT', 'PATCH'],
    url: '/v1/echo',
    async handler(request) {
      return request.body;
    }
  });
  try {
    for (const method of ['PUT', 'PATCH']) {
      const response = await app.inject({
        method,
        url: '/v1/echo',
        headers: { ...host, 'content-encoding': 'gzip' },
        payload: zlib.gzipSync(Buffer.concat([bom, json]))
      });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), JSON.parse(json));
    }
  } finally {
    await app.close();
  }
});

test('removes a split BOM while preserving the original decoded bytes', async function rawBytes() {
  const app = gateway();
  app.post('/v1/raw', async function inspectBody(request) {
    return { hex: request.rawBody.toString('hex') };
  });
  const body = Buffer.concat([Buffer.from('{"value":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  const encoded = Buffer.concat([
    zlib.gzipSync(bom.subarray(0, 1)),
    zlib.gzipSync(bom.subarray(1, 2)),
    zlib.gzipSync(Buffer.concat([bom.subarray(2), body]))
  ]);
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/raw',
      headers: { ...host, 'content-encoding': 'gzip' },
      payload: encoded
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().hex, body.toString('hex'));
  } finally {
    await app.close();
  }
});
