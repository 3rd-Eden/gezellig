import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import diagnostics from 'diagnostics';

const log = diagnostics('gezellig:codex');

/** Restart the Codex daemon and launch the installed macOS app. */
export async function restartCodex(options = {}) {
  const run = options.execFile || execFile;
  const platform = options.platform || process.platform;
  const installed = options.codexAppInstalled || codexAppInstalled;

  log('restarting daemon');
  await promisify(run)('codex', ['app-server', 'daemon', 'restart']);
  if (platform !== 'darwin' || !(await installed())) {
    log('codex app launch skipped');

    return;
  }
  log('launching codex');
  await promisify(run)('open', ['-a', 'Codex']);
}

async function codexAppInstalled() {
  for (const path of [
    '/Applications/Codex.app',
    join(homedir(), 'Applications', 'Codex.app')
  ]) {
    try {
      await access(path);

      return true;
    } catch {
      continue;
    }
  }

  try {
    await promisify(execFile)('osascript', [
      '-e',
      'POSIX path of (path to application "Codex")'
    ], { timeout: 5000 });

    return true;
  } catch (error) {
    log('codex app not found %s', error?.code || error?.message);

    return false;
  }
}

