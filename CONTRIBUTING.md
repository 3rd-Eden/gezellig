# Contributing to Gezellig

Run these commands from the repository root with Node.js 22.13 or later. Installing dependencies with `npm ci` can contact the npm registry.

## Run the local suite

```sh
npm ci
npm test
```

The suite uses local fixtures and loopback connections. It needs no provider sign-in or paid requests.

## Check a local Platform endpoint

Opt in to this check with a local llama.cpp server on `127.0.0.1`. Serve a tool-capable model as `gpt-6.3-astra` with support for the models, Responses and input token counting endpoints and the `required` tool choice. The check runs real inference over loopback and uses your machine’s compute.

Set `GEZELLIG_LOCAL_URL` to the server origin, such as `http://127.0.0.1:8000`. Set `GEZELLIG_LOCAL_KEYS` to a private file outside the repository containing two disposable keys for that server, one per line.

```sh
npm run test:platform
```

To test payment refusal separately, follow the setup in `checks/platform-local.md` for a local billing gateway with an exhausted allowance and a separate token counter. Both services need to accept the same disposable key.

```sh
node --test checks/platform-rejection.mjs
```

## Check signed-in subscriptions

These optional checks send prompts over the network and spend subscription allowance. Check your provider’s overage settings first. Extra charges can apply.

Run `npm run test:live` to check available signed-in subscriptions. Use `npm run test:live -- codex` to restrict the check to Codex.

## Preview the site

```sh
npm run preview:build
```

Open `site/dist/index.html` in a browser. Rebuild after editing a guide to see the changes offline.
