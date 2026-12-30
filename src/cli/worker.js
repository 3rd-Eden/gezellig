import { Storage } from 'cli-storage';
import { defaultProviders } from '../providers/registry.js';
import { createServer } from '../server.js';
import { resolveClaudeModel } from './desktop-models.js';

// Only the parent CLI has the control key. Desktop clients get a gateway token.
process.once('message', async function serve({ instance, control, token, port, idle }) {
  const directory = process.env.GEZELLIG_STORAGE_DIR?.trim();
  const backend = process.env.GEZELLIG_STORAGE_BACKEND?.trim() || 'file';
  const store = new Storage(
    directory ? { namespace: 'gezellig', directory, backend } : { namespace: 'gezellig' }
  );
  const providers = defaultProviders({ store }).filter(item => item.billing === 'subscription');
  const app = createServer({ store, providers, token, allowLoopbackAddress: true });
  app.addHook('preValidation', async function resolveDesktopRoute(request) {
    if (request.routeOptions.url === '/v1/messages' && typeof request.body?.model === 'string') {
      request.body.model = resolveClaudeModel(request.body.model);
    }
  });
  app.addHook('preHandler', async function desktopCatalog(request, reply) {
    const profile = request.headers['x-gezellig-profile'];
    if (!profile || !['/v1/models', '/v1/models/'].includes(request.routeOptions.url)) return;
    const data = await store.get('claude-desktop:' + profile);
    if (!data) return reply.code(404).send({ error: 'Launch Claude Desktop with gezellig claude --desktop.' });

    return reply.send({ data, has_more: false });
  });
  let active = 0;
  let timer;
  async function stop() {
    clearTimeout(timer);
    await app.close();
  }
  app.addHook('onSend', async function identify(request, reply) {
    if (request.url === '/api/background') reply.header('x-gezellig-instance', instance);
  });
  app.addHook('onRequest', async function keepAlive(request, reply) {
    clearTimeout(timer);
    active++;
    reply.raw.once('close', function complete() {
      if (!--active && app.server.listening) timer = setTimeout(stop, idle).unref();
    });
  });
  app.post('/api/background', async function manage(request, reply) {
    if (request.headers['x-gezellig-control'] !== control) return reply.code(403).send();
    if (request.headers['x-gezellig-command'] === 'stop') reply.raw.once('finish', stop);

    return reply.code(204).send();
  });
  try {
    await app.listen({ host: '127.0.0.1', port });
  } catch (error) {
    process.send({ error: error.message });

    return stop();
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  timer = setTimeout(stop, idle).unref();
  process.send({ port: app.server.address().port });
});
