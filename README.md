# Gezellig

![Gezellig, AI subscriptions together at a local gateway](assets/gezellig.png)

Use the AI subscriptions you already have from the editor or agent you choose. Gezellig runs a local gateway, shows which model handled each request, and lets you choose the order when you have more than one subscription.

> Gezellig alle models samen in 1 hutje <3

## Start a coding session

Run this command in your project with [Gezellig 2.0.0 or later](https://www.npmjs.com/package/gezellig).

```sh
npx gezellig codex
```

Use Node.js 22.13 or later with npm. Use Node.js 24 or later for clients that compress requests with Zstandard. On the first run, `npx` may ask to download Gezellig. The download includes Codex and stays in the npm cache. Your project’s dependencies stay unchanged.

Gezellig checks your subscriptions, starts a private gateway and opens Codex with the available models in the picker. If you need to sign in, follow the terminal prompt. Check your provider’s paid overage settings before you send a prompt. Close Codex to stop the gateway.

For Claude Code, Grok Build or OpenCode, run `npx gezellig claude`, `npx gezellig grok` or `npx gezellig opencode`. Gezellig can run a missing client through `npx` with your permission. If `gezellig` is already on your path, omit `npx`.

The command chooses the client. Your [saved route](USAGE.md#choose-the-route) chooses the subscription. Without a saved route, Gezellig selects one verified subscription with tools, preferring the next reset. It prints the model and keeps that choice for the session unless you change it. For example, you can use Grok inside Codex.

**Desktop apps on macOS (2.1.0 or later).** Add `--desktop` to open the installed [Codex or Claude app](USAGE.md#open-a-desktop-app-on-macos). Both apps share a private gateway and keep separate histories. Pick a subscription model by name, even a Codex model inside Claude Desktop. Choose `gezellig/auto` to use your saved route.

Run `npx gezellig models` to compare descriptions and [Terminal-Bench scores](USAGE.md#compare-coding-scores). Set `GEZELLIG_BENCHMARKS=offline` to use saved results without checking the public leaderboard.

## Resume a session

When you quit a terminal client, Gezellig stops its private gateway. Each client keeps its own conversation history. Return to the same project folder and resume with the same client. Gezellig starts a new gateway for you.

[Check your route](USAGE.md#choose-the-route) before you resume. The client can send earlier messages to the selected provider.

Use `--last` or `--continue` for the latest session. If your client prints a resume command on exit, put `npx gezellig` before it to use your subscription through Gezellig. To reopen an earlier conversation, replace `<id>` with its session ID.

**Codex**\
`npx gezellig codex resume --last`\
`npx gezellig codex resume <id>`

**Claude Code**\
`npx gezellig claude --continue`\
`npx gezellig claude --resume <id>`

**Grok Build**\
`npx gezellig grok --continue`\
`npx gezellig grok --resume <id>`

**OpenCode**\
`npx gezellig opencode --continue`\
`npx gezellig opencode --session <id>`

Forgot the Grok session ID? Run `npx gezellig grok sessions list`. It shows the same local sessions as `grok sessions list`.

## Send a prompt without an editor

To save a route and send a prompt from the terminal, run the following commands. Check the usage output before you send the prompt.

```sh
npx gezellig setup
npx gezellig usage
npx gezellig ask gezellig/auto "Reply with the word gezellig."
```

The request uses the selected allowance. The model appears on stderr and the reply on stdout.

If setup finds no verified subscription, check the sign-in and run setup again. For Codex, run `npx gezellig enable codex`, then `npx gezellig codex login` and `npx gezellig setup codex`. Check `npx gezellig usage` again before retrying.

## Choose a route

To use the Grok subscription, install and sign in to the Grok CLI, then check both accounts.

```sh
npx gezellig setup codex grok
npx gezellig usage
npx gezellig route
npx gezellig ask gezellig/auto "Reply with the word gezellig."
```

![Two signed-in subscriptions form a route and Grok handles the example request](assets/route.gif)

In this run, Grok reset first, followed by Codex. The command printed `Model: grok/grok-4.7` on stderr and the reply `gezellig` on stdout.

GitHub Copilot can also be added with `npx gezellig setup copilot` after signing in to its CLI.

```sh
npx gezellig models
```

Automatic routing prefers the verified allowance that resets first. Text and tools can select different models. To keep the order fixed, pass the full IDs from your model list to `npx gezellig route`. Run `npx gezellig route auto` to return to reset order. A request to an explicit model stays with that model. A failed subscription request never silently moves to API billing. An optional Platform fallback requires a separate explicit opt-in after a confirmed Codex cap.

**From Gezellig 2.2.0.** To use Grok first even when its default model changes, set `auto: ['grok', 'codex']` in [gezellig.config.js](USAGE.md#configure-gezellig). Run [`npx gezellig usage --provider grok`](USAGE.md#check-remaining-allowances) to check the shared Grok and Cursor balance without sending a prompt.

## Give a worker one task

**Available with the upcoming Gezellig 2.2.0 release.** Pipe one task to [`npx gezellig run --stdin --json`](USAGE.md#run-one-assignment). With `auto: ['grok', 'codex']`, Gezellig uses Grok until its included allowance runs out. The next assignment can use Codex. The default reserve is zero. Choose which files the worker can read and change. Check any overage warning, the selected model and the diff before you accept the work.

## Connect your editor

![Two editor choices connecting to the same local gateway](assets/editors.webp)

Pass client arguments directly, as in `npx gezellig codex exec "Summarize this project"`. To pin a model or use a named Codex profile, see [Start a client](USAGE.md#start-a-client).

For an existing compatible client, run `npx gezellig serve` in one terminal and `npx gezellig connect` in another. Use the URL printed by the server, usually `http://gezellig.localhost:8787/v1`. See [the operator guide](USAGE.md) for client settings, authentication and recovery.

<details>
<summary>Other connections and saved settings</summary>

Gezellig 2.2.0 adds [free models from Kilo, OpenRouter and Routeway](USAGE.md#free-models). Kilo works without a key. Use the full model ID and keep private data out of free requests.

You can also [connect a coding plan](USAGE.md#coding-plans) from Z.ai, MiniMax, StepFun, Kimi or Bailian. Only verified GLM, MiniMax and StepFun allowances can join an automatic route. Bailian requires an interactive client.

[GroqCloud, Cloudflare Workers AI, Zro, Vercel AI Gateway and Puter](USAGE.md#accounts-you-select-by-name) require an explicit model. These accounts can incur charges. Puter offers Gemini through its own account credits.

For Cursor SDK access, run `npx gezellig enable cursor`, then pipe the key to `npx gezellig cursor key --stdin`. Cursor SDK requests can incur API charges.

For an authorized LiteLLM proxy, run `npx gezellig enable litellm` and set its URL with `npx gezellig litellm url`. Supply the virtual key through `npx gezellig litellm key --stdin`. A trusted helper can be set with `npx gezellig litellm helper`. An ES module exports `apiKey(ctx)`; [examples/litellm-key.mjs](examples/litellm-key.mjs) shows the administrator-authorized flow.

Gezellig uses `cli-storage` for saved gateway settings. See the [operator guide](USAGE.md) for storage, other clients and recovery.

</details>

## Know what can cost money

Check your provider’s overage settings before sending requests. Usage estimates can lag, and a turn can cross a spending threshold. OpenAI Platform access requires an explicit local allowance and a dedicated project key. It is off by default and can incur API charges. See [the operator guide](USAGE.md#openai-platform-allowance) for guided setup and the optional fallback after a confirmed Codex cap.

The gateway listens on loopback. Your editor owns tool execution and approvals. Provider sign-in stays with the provider. The package is [MIT licensed](LICENSE).

Working on Gezellig itself? See the [contributor guide](CONTRIBUTING.md) for tests and the local preview.

🧶 Built with [Visionairy](https://github.com/3rd-Eden/visionairy)
