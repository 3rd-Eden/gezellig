export function fakeSdk(hooks = {}) {
  const created = [];
  const agents = [];
  const listed = [];

  return {
    created,
    agents,
    listed,
    Cursor: {
      models: {
        async list(options) {
          listed.push(options);
          if (hooks.listError) throw hooks.listError;
          return hooks.models ?? [{ id: 'composer-2.5', displayName: 'Composer 2.5' }];
        }
      }
    },
    Agent: {
      async create(options) {
        created.push(options);
        if (hooks.createError) throw hooks.createError;
        let disposed = false;
        const agent = {
          options,
          get disposed() {
            return disposed;
          },
          async send(prompt, sendOptions = {}) {
            let resolveWait;
            const waitPromise = new Promise(resolve => {
              resolveWait = resolve;
            });
            const run = {
              prompt,
              async wait() {
                return waitPromise;
              },
              async cancel() {
                resolveWait({ status: 'cancelled' });
              },
              supports(operation) {
                return operation === 'cancel';
              }
            };
            await hooks.onSend?.({
              prompt,
              options,
              sendOptions,
              run,
              resolveWait,
              agent,
              customTools: options.local?.customTools
            });
            if (!hooks.hold) {
              resolveWait(hooks.result ?? {
                status: 'finished',
                result: 'Hello',
                usage: { inputTokens: 4, outputTokens: 6 }
              });
            }
            return run;
          },
          async [Symbol.asyncDispose]() {
            disposed = true;
          }
        };
        agents.push(agent);
        return agent;
      }
    }
  };
}

export function textSend(text = 'Hello') {
  return async ({ sendOptions }) => {
    await sendOptions.onDelta?.({ update: { type: 'text-delta', text } });
  };
}

export function memoryStore(record) {
  let value = record;
  return {
    async get(key) {
      if (key !== 'cursor') return undefined;
      return value;
    },
    async set(key, next) {
      if (key === 'cursor') value = next;
    },
    async status(key) {
      return {
        namespace: 'gezellig',
        directory: '/tmp/gezellig-test',
        backend: 'file',
        warning: null,
        ...(key ? { exists: value != null } : {})
      };
    }
  };
}

export function capture() {
  const chunks = [];
  return {
    chunks,
    isTTY: false,
    write(value) {
      chunks.push(String(value));
    },
    text() {
      return chunks.join('');
    }
  };
}
