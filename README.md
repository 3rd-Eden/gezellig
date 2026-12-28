# Gezellig

![Gezellig, AI subscriptions together at a local gateway](assets/gezellig.png)

Use the AI subscriptions you already have from the editor or agent you choose. Gezellig runs a local gateway, shows which model handled each request, and lets you choose the order when you have more than one subscription.

> Gezellig alle models samen in 1 hutje <3

## Install

Use Node.js 22.13 or later. Node.js 24 or later is recommended for clients that compress requests with Zstandard.

```sh
npm install gezellig
```

Run the commands below from the directory where you installed the package.

## Get your first reply

Start with one subscription. Sign in to Codex with ChatGPT first. If you have not signed in, run `npx gezellig enable codex` followed by `npx gezellig codex login` and complete the sign-in in Codex.

```sh
npx gezellig setup
npx gezellig usage
npx gezellig ask gezellig/auto "Reply with the word gezellig."
```

Setup checks the signed-in account and saves a route. Check the usage output before sending the prompt. The request uses the selected allowance. The model appears on stderr and the reply on stdout.

The selected model and reply depend on your account and its available models.

If setup finds no verified subscription, check the sign-in and run setup again. For Codex, run `npx gezellig enable codex`, then `npx gezellig codex login` and `npx gezellig setup codex`. Check `npx gezellig usage` again before retrying.

## Choose a route

To include Grok Build, install and sign in to the Grok CLI, then check both accounts.

```sh
npx gezellig setup codex grok
npx gezellig usage
npx gezellig route
npx gezellig ask gezellig/auto "Reply with the word gezellig."
```

![Two signed-in subscriptions form a route and Grok handles the example request](assets/route.gif)

In this run, Grok reset first, followed by Codex. The request printed the following model on stderr and reply on stdout.

```text
Model: grok/grok-4.7
gezellig
```

GitHub Copilot can also be added with `npx gezellig setup copilot` after signing in to its CLI.

```sh
npx gezellig models
```

Automatic routing prefers the verified allowance that resets first. Text and tools can select different models. To keep the order fixed, pass the full IDs from your model list to `npx gezellig route`. Run `npx gezellig route auto` to return to reset order. A request to an explicit model stays with that model. A failed subscription request never silently moves to API billing. An optional Platform fallback requires a separate explicit opt-in after a confirmed Codex cap.

## Connect your editor

![Two editor choices connecting to the same local gateway](assets/editors.webp)

For a session with a private gateway, run `npx gezellig run codex`, `npx gezellig run claude` or `npx gezellig run opencode` from your working project. Claude Code and OpenCode must be installed separately.

For an existing compatible client, run `npx gezellig serve` in one terminal and `npx gezellig connect` in another. Use the URL printed by the server, usually `http://gezellig.localhost:8787/v1`. See [the operator guide](USAGE.md) for client settings, authentication and recovery.

<details>
<summary>Other connections and saved settings</summary>

For Cursor SDK access, run `npx gezellig enable cursor`, then pipe the key to `npx gezellig cursor key --stdin`. Cursor SDK requests can incur API charges.

For an authorized LiteLLM proxy, run `npx gezellig enable litellm` and set its URL with `npx gezellig litellm url`. Supply the virtual key through `npx gezellig litellm key --stdin`. A trusted helper can be set with `npx gezellig litellm helper`. An ES module exports `apiKey(ctx)`; [examples/litellm-key.mjs](examples/litellm-key.mjs) shows the administrator-authorized flow.

Gezellig uses `cli-storage` for saved gateway settings. See the [operator guide](USAGE.md) for storage, other clients and recovery.

</details>

## Know what can cost money

Check your provider’s overage settings before sending requests. Usage estimates can lag, and a turn can cross a spending threshold. OpenAI Platform access requires an explicit local allowance and a dedicated project key. It is off by default and can incur API charges. See [the operator guide](USAGE.md#openai-platform-allowance) for guided setup and the optional fallback after a confirmed Codex cap.

The gateway listens on loopback. Your editor owns tool execution and approvals. Provider sign-in stays with the provider. The package is [MIT licensed](LICENSE).

Working on Gezellig itself? See the [contributor guide](CONTRIBUTING.md) for tests and the local preview.

🧶 Built with [Visionairy](https://github.com/3rd-Eden/visionairy)
