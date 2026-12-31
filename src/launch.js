import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:os';
import { createInterface } from 'node:readline';

/** Keep subscription processes from selecting ambient API credentials. */
export function subscriptionEnvironment(env, exclusions) {
  const environment = { ...env };
  for (const name of Object.keys(environment)) {
    if (/(?:^|_)(?:API_KEY|TOKEN|ACCESS_KEY_ID|SECRET_ACCESS_KEY|APPLICATION_CREDENTIALS)$|^AWS_(?:PROFILE|DEFAULT_PROFILE)$/i.test(name) || (exclusions && (/^(GEZELLIG_|CURSOR_|LITELLM_|ANTHROPIC_|OPENAI_)/.test(name) || exclusions.test(name)))) {
      delete environment[name];
    }
  }

  return environment;
}

/** Start a streaming subscription child and release it on completion or cancellation. */
export function subscriptionChild(executable, args, options, signal) {
  signal.throwIfAborted();
  const child = spawn(executable, args, { ...options, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const closed = new Promise(resolve => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout });
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    lines.close();
    child.stdin.end();
    child.kill();
  }
  child.on('error', () => lines.close());
  child.stdin.on('error', () => lines.close());
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();

  return {
    child, lines, stop,
    async close() {
      signal.removeEventListener('abort', stop);
      stop();
      await closed;
    }
  };
}

/** Run a login, editor or one piped assignment and forward shutdown signals. */
export async function launch(executable, args, env, npmPackage, job) {
  if (npmPackage) {
    args = ['--yes', '--package=' + npmPackage, '--', executable, ...args];
    executable = 'npx';
  }
  job?.signal.throwIfAborted();
  const child = spawn(executable, args, {
    stdio: job ? ['pipe', 'pipe', 'ignore'] : 'inherit', cwd: job?.cwd, env, windowsHide: true
  });
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  if (job) {
    createInterface({ input: child.stdout }).on('line', job.onLine);
    job.signal.addEventListener('abort', terminate, { once: true });
    child.stdin.on('error', () => terminate());
    child.stdin.end(job.input);
  }
  try {
    const [code, signal] = await once(child, 'close');

    return code ?? 128 + (constants.signals[signal] || 1);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Install ' + executable + ' and make it available on PATH.');
    throw error;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    job?.signal.removeEventListener('abort', terminate);
  }
}
