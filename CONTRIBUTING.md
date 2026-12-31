# Contributing to Gezellig

Run these commands from the repository root with Node.js 22.13 or later. Installing dependencies with `npm ci` can contact the npm registry.

## Run the local suite

```sh
npm ci
npm test
```

The suite uses local fixtures and loopback connections. It needs no provider sign-in or paid requests.

## Refresh the offline benchmark data

Run `npm run benchmarks:refresh` to rebuild `src/terminal-bench.json` from the [public Terminal-Bench 4.1 leaderboard](https://www.tbench.ai/?efforts=all&version=4.1). Check the model names, tested agents and reasoning efforts in the diff. The command needs network access and sends no prompts. The installed CLI checks for updates independently.

## Release a change

Run `npm run changeset` for a change that affects users. Choose **patch** for a fix, **minor** for a compatible feature or **major** for a breaking change. Describe the effect and any upgrade steps. Commit the new file in `.changeset/` with your change. Run `npm run changeset -- status --verbose` to see the proposed version.

1. Open a pull request with your changeset. The [Release workflow](https://github.com/3rd-Eden/gezellig/actions/workflows/release.yml) checks that the proposed package can start the included Codex CLI in an empty project. Merge into `main` when the tests pass.
2. Review the version, lockfile and changelog in **Release Gezellig**. Changesets updates this pull request as more changes arrive. To prepare it manually, run `npm run version-packages` on a branch and open a PR with the resulting changes.
3. Merge the release PR when you want to publish. The workflow tests the merge, checks the exact archive and publishes it to npm with provenance. Changesets creates the Git tag and GitHub release.

Changesets builds the publish plan and package together. If GitHub cannot download the package for testing, the workflow retries the same archive after 5 seconds and then after another 15 seconds. If all three attempts fail, the workflow stops before publication.

The workflow never retries an npm publish automatically. If a release fails, check `npm view gezellig version` and the failed step. Correct the cause and run **Release → Run workflow** on `main` if needed. Changesets checks the registry and skips versions that are already there.

### Maintainer setup

- For automatic release PRs, enable **Allow GitHub Actions to create and approve pull requests** in [Actions settings](https://github.com/3rd-Eden/gezellig/settings/actions). The workflow leaves approval and merge to a maintainer.
- In [GitHub environments](https://github.com/3rd-Eden/gezellig/settings/environments), limit the `npm` environment to the `main` branch. Only the publish job requests an OIDC token.
- When the first release PR is ready, add a [trusted publisher](https://docs.npmjs.com/trusted-publishers/) in the [npm package settings](https://www.npmjs.com/package/gezellig/access). Choose GitHub Actions, owner `3rd-Eden`, repository `gezellig`, workflow filename `release.yml` and environment `npm`. Allow `npm publish`. The workflow needs no npm token. Complete the first publish within two days of adding the publisher.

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

## Check signed-in subscriptions and free providers

`npm test` checks help and disabled requests for every registered provider. These checks need no sign-in.

Run `npm run test:live` to check enabled subscriptions and free providers through the CLI in this checkout. Use `npm run test:live -- codex` to check only Codex. The same check verifies the model ID, its catalog description and the reply to a text prompt or tool result. A skipped account remains unverified.

Kimi, GroqCloud, Cloudflare, Zro, Vercel and Puter require an explicit name such as `npm run test:live -- groq`. The check excludes Bailian, OpenAI Platform, Cursor SDK and relays.

These optional checks send prompts over the network and spend allowance. Check your provider’s overage settings first. Extra charges can apply. See [free models](USAGE.md#free-models), [coding plans](USAGE.md#coding-plans) and [other accounts](USAGE.md#accounts-you-select-by-name) for setup, billing and data policies.

To check the launchers end to end, put Claude Code (`claude`), Grok Build (`grok`) and OpenCode (`opencode`) on your path. Gezellig includes Codex. Run `npm run test:clients` for the ChatGPT subscription or `npm run test:clients -- grok` for the Grok subscription.

Each run uses one signed-in provider and temporary Gezellig settings. Each client reads a random code from a new project file. The check verifies the answer and the gateway’s subscription model for both the prompt and the tool result. It also deletes the test file and resumes Grok Build on a new gateway to check that the conversation still contains the code. Clients can send extra requests for session titles. These checks are separate from `npm test`.

## Preview the site

```sh
npm run preview:build
```

Open `docs/dist/index.html` in a browser. Rebuild after editing a guide to see the changes offline.
