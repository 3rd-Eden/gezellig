import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as z from 'zod/mini';

const entry = z.string().check(z.regex(/^[a-z][a-z0-9-]*(?:\/[-\w.:@+,=\[\]]+)*$/));
const models = z.array(entry);
const schema = z.strictObject({
  auto: z.optional(z.union([
    models,
    z.strictObject({ strategy: z.enum(['fixed', 'reset']), models })
  ])),
  storage: z.optional(z.strictObject({
    directory: z.optional(z.string().check(z.trim(), z.minLength(1))),
    backend: z.optional(z.enum(['native', 'file', 'auto']))
  }))
});

/** Load the user's policy once. Never search a project's parents for executable settings. */
export async function configuration(file, env, io) {
  const home = env.HOME || env.USERPROFILE || homedir();
  const root = env.XDG_CONFIG_HOME || join(home, '.config');
  const explicit = file ?? env.GEZELLIG_CONFIG;
  if (explicit != null && !explicit.trim()) throw new Error('Specify a file for --config or GEZELLIG_CONFIG.');
  const path = explicit == null ? join(root, 'gezellig', 'gezellig.config.js') : resolve(explicit);
  if (!isAbsolute(path)) throw new Error('Use an absolute user configuration directory.');

  let config = {};
  const fileInfo = await stat(path).catch(function missing(error) {
    if (explicit == null && error.code === 'ENOENT') return false;

    throw new Error('Cannot read ' + path + '. Check the configuration file path.', { cause: error });
  });
  if (fileInfo) {
    if (!fileInfo.isFile()) throw new Error('Expected a configuration file at ' + path + '.');
    const url = pathToFileURL(path);
    url.searchParams.set('version', String(fileInfo.ctimeMs));
    const module = await import(url.href).catch(function failed(error) {
      throw new Error('Cannot load ' + path + '. Check the JavaScript and its imports.', { cause: error });
    });
    const parsed = schema.safeParse(module.default);
    if (!parsed.success) {
      throw new Error(
        'Invalid ' + path + '. Use auto with provider names or model IDs and storage with directory or backend. ' +
        'Keep keys out of this file.'
      );
    }
    config = parsed.data;
  }

  // An existing directory override retains its original file backend. A new config
  // directory requires native protection unless the user selects another backend.
  const override = io.directory?.trim() || env.GEZELLIG_STORAGE_DIR?.trim();
  const directory = override || (config.storage?.directory && resolve(dirname(path), config.storage.directory));
  const backend = io.backend?.trim() || env.GEZELLIG_STORAGE_BACKEND?.trim() ||
    config.storage?.backend || (override ? 'file' : directory ? 'native' : 'auto');

  return {
    storage: { namespace: 'gezellig', backend, ...(directory && { directory }) },
    async changed() {
      const current = await stat(path).catch(function missing(error) {
        if (error.code !== 'ENOENT') throw error;
      });

      return current?.ino !== fileInfo?.ino || current?.ctimeMs !== fileInfo?.ctimeMs;
    },
    route: Array.isArray(config.auto) ? { strategy: 'fixed', models: config.auto } : config.auto
  };
}
