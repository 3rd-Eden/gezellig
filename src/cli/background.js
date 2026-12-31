import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';

/** Start, inspect or stop the private subscription gateway for this settings directory. */
export async function background(store, command, env, settings, launch) {
  return store.lock('background', async function manage(lease) {
    const saved = await lease.get();
    const start = command === 'serve';
    let running = false;
    if (saved) {
      // A stale port may belong to another process. Probe without credentials first.
      const endpoint = 'http://127.0.0.1:' + saved.port + '/api/background';
      const options = { redirect: 'error', signal: AbortSignal.timeout(3000) };
      let probe;
      try {
        probe = await fetch(endpoint, options);
      } catch (error) {
        if (error.cause?.code !== 'ECONNREFUSED') throw error;
      }
      if (probe) {
        await probe.body?.cancel();
        running = probe.headers.get('x-gezellig-instance') === saved.instance;
        if (!running && start)
          throw new Error('Another service uses port ' + saved.port + '. Free the port and try again.');
        if (running && start && !isDeepStrictEqual(saved.route, settings.route))
          throw new Error('The configured route changed. Run gezellig stop before restarting the gateway.');
      }
      if (running && command !== 'status') {
        const response = await fetch(endpoint, {
          ...options,
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + saved.token,
            'x-gezellig-control': saved.control,
            'x-gezellig-command': command
          }
        });
        if (!response.ok) throw new Error('Cannot control the background gateway. Check gezellig status.');
        await response.body?.cancel();
      }
    }

    if (!start) return running ? { running, url: 'http://127.0.0.1:' + saved.port + '/v1' } : { running };
    let session = saved;
    let child;
    if (!running) {
      // Reuse the endpoint on restart so open apps can reconnect.
      const idle = Number(env.GEZELLIG_IDLE_MS ?? 1800000);
      if (!Number.isInteger(idle) || idle < 1 || idle > 2147483647) {
        throw new Error('Set GEZELLIG_IDLE_MS to a whole number from 1 to 2147483647.');
      }
      session = {
        ...(settings.route && { route: settings.route }),
        instance: randomUUID(),
        control: randomUUID(),
        token: saved?.token ?? randomUUID(),
        port: saved?.port ?? 0
      };
      child = fork(new URL('./worker.js', import.meta.url), {
        detached: true,
        stdio: 'ignore',
        execArgv: [],
        env
      });
      const controller = new AbortController();
      child.once('exit', () => controller.abort());
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
      const ready = once(child, 'message', { signal }).then(function listening([result]) {
        if (result.error) throw new Error(result.error);

        return result.port;
      });
      child.send({ ...session, idle, storage: settings.storage });
      try {
        session.port = await ready;
      } catch (error) {
        child.kill();
        throw new Error('Cannot start the background gateway. ' + error.message, { cause: error });
      }
      try {
        await lease.set(session);
      } catch (error) {
        child.kill();
        throw new Error('Cannot save the background gateway settings. ' + error.message, { cause: error });
      }
    }
    const url = 'http://127.0.0.1:' + session.port + '/v1';
    try {
      if (launch) await launch(url, session.token);
    } catch (error) {
      child?.kill();
      throw error;
    } finally {
      if (child?.connected) child.disconnect();
      child?.unref();
    }

    return { running: true, url };
  });
}
