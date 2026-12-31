# Gezellig operator guide

## First run

The commands in this guide require Gezellig 2.0.0 or later on [npm](https://www.npmjs.com/package/gezellig). Version `0.0.0` has no CLI. Use Node.js 22.13 or later with npm. Use Node.js 24 or later for clients that compress requests with Zstandard.

Run `npx gezellig codex` in your project. If npm asks to download Gezellig, confirm the prompt. The download includes Codex and stays in the npm cache. You can also run `npx gezellig claude`, `npx gezellig grok` or `npx gezellig opencode`. Each command [starts a client](#start-a-client) and a private gateway. Follow the terminal prompt if you need to sign in. If `gezellig` is on your path, omit `npx`.

**Check paid overage before you start.** If the provider allows extra spending, turn it off there for an included-usage-only account. Gezellig checks the reported allowance before a new turn. Estimates can lag and the last turn can cross a spending threshold. A percentage is not a spending cap.

To save a route and send a prompt without an editor, use the following commands.

```sh
npx gezellig setup
npx gezellig usage
npx gezellig ask gezellig/auto "Reply with the word gezellig."
```

Setup checks the signed-in subscription without sending a prompt. Check the usage output before sending the prompt. The selected model appears on stderr and the reply on stdout. The request uses allowance.

To check other signed-in subscriptions, run `npx gezellig setup codex grok` or name the providers you want. Setup saves verified providers and a route called `gezellig/auto`. An exhausted account can stay on the route and become available after its reset.

## Check remaining allowances

`npx gezellig usage` shows the next model for text and tools, remaining percentages and reset times. Terminal output uses your local time. Use `npx gezellig usage --json` for provider timestamps and the full route. These checks do not send a prompt.

From Gezellig 2.2.0, use `--provider` to check only the named accounts. Repeat the flag or separate provider IDs with commas. Omit the filter to check all enabled allowances.

```sh
npx gezellig usage
npx gezellig usage --provider cursor
npx gezellig usage --provider grok --provider copilot --json
```

Cursor and Grok Build share one weekly allowance. Either `--provider cursor` or `--provider grok` returns the `grok` row with `cursor` in `aliases`. Selecting both returns it once. Run `npx gezellig providers` to inspect a separate Cursor SDK key.

In JSON, read each entry in `providers`. The `windows[].remaining` value is a percentage. For a request count, use `windows[].requests.remaining` and `windows[].requests.limit` when available. A missing measurement is unknown. A named disabled account has `enabled: false`. A failed check sets `error` on that row and returns exit code 1. You can still read the other rows.

The filter also limits `route` and `next` in the report. Run the command without a filter to see which model the gateway would try first. A budget check leaves your route and spending limits unchanged.

## Choose accounts

The [free models](#free-models), [coding plans](#coding-plans) and [other named accounts](#accounts-you-select-by-name) below require Gezellig 2.2.0 or later.

| Provider ID | Account or endpoint | Client tools |
| --- | --- | --- |
| `codex` | ChatGPT sign-in in Codex. The package includes the Codex CLI. | Yes |
| `grok` | Grok Build with a verified weekly Cursor and Grok allowance. Install the `grok` CLI. | Yes with an isolated Grok home |
| `copilot` | Signed-in GitHub Copilot user with a measurable premium allowance. Use the Copilot CLI to sign in. | Yes |
| `openai` | Dedicated OpenAI Platform project key and an explicit local allowance. API billing can apply. | Yes |
| `cursor` | Explicit Cursor SDK key. API charges can apply. | Yes |
| `litellm` | An enterprise proxy with a virtual key or key helper. | Depends on the proxy |
| `retail` | An authorized local or configured relay. | Text only |
| `openrouter` | [OpenRouter Free](#free-models) with a dedicated free-tier key. | Yes |
| `kilo` | [Kilo Free](#free-models) with no key. Choose the model explicitly. | Yes |
| `routeway` | [Routeway Free](#free-models) with an API key. Choose the model explicitly. | Yes |
| `glm` | [Z.ai GLM Coding Plan](#coding-plans) with an international key. | Yes |
| `minimax` | [MiniMax M Plan](#coding-plans) with an international key. | Yes |
| `stepfun` | [StepFun Step Plan](#coding-plans) with a personal international key. | Yes |
| `kimi` | [Kimi Code](#coding-plans) with an international key. Choose the model explicitly. | Yes |
| `bailian` | [Bailian Token Plan](#coding-plans) in Beijing. Interactive client sessions only. | Yes |
| `groq` | [GroqCloud](#accounts-you-select-by-name) API key. | Yes |
| `cloudflare` | [Cloudflare Workers AI](#accounts-you-select-by-name) account ID and API token. | Yes |
| `zro` | [Zro](#accounts-you-select-by-name) API key. | Yes |
| `vercel` | [Vercel AI Gateway](#accounts-you-select-by-name) API key. | Yes |
| `puter` | [Puter](#accounts-you-select-by-name) account credits and a dashboard token. | Yes |

Use `grok/` model IDs for the shared personal Cursor and Grok allowance. The `cursor/` prefix always selects the SDK key. A shared allowance counts once. Automatic routes can use verified allowances from Codex, Grok, Copilot, OpenRouter Free, GLM, MiniMax and StepFun.

If sign-in is missing, enable the provider to see its command. For example, to add Codex, run the following commands.

```sh
npx gezellig enable codex
npx gezellig codex login
npx gezellig setup codex
```

Use the same sequence with `grok` or `copilot`. Complete sign-in in the provider’s client. Gezellig leaves subscription credentials with that client.

- `npx gezellig providers` shows the registered providers, billing method and readiness.
- `npx gezellig enable codex grok` makes both providers available. `npx gezellig disable grok` hides its commands and models and stops new requests to it. The saved settings remain.
- `npx gezellig forget cursor` or `npx gezellig forget litellm` deletes the selected provider’s saved gateway settings, including its key and any proxy URL and helper path. This does not revoke a key, change environment variables or sign you out of a provider.
- `npx gezellig setup codex grok` checks just those two accounts and adds verified models to an existing automatic route. After an explicit provider selection, plain `setup` checks only enabled subscriptions. It preserves a manual route, including a cleared route.
- `npx gezellig models` lists complete model IDs and short descriptions. Copy the full ID, including any slashes in the upstream name. For scripts, use `npx gezellig models --json` and read `models[].id` and `models[].description`. A model can be listed while its account is exhausted.
- `npx gezellig doctor` checks the runtime, hostname, storage and model catalogs. This sends no inference prompts. A configured enterprise helper can run during model discovery.
- `npx gezellig doctor --live` checks one listed model per enabled subscription or free provider. Add names such as `npx gezellig doctor --live grok codex` to choose accounts. A tool check gives the model a random word through a local tool and checks its reply. A text check asks for the word directly. The command skips unverified or exhausted subscriptions. It tests Kimi and the other named accounts only if you name them explicitly. **These checks can incur charges.** It excludes Bailian, OpenAI Platform, Cursor SDK and relays. It succeeds if at least one check passes and none fail.

### Check the remaining budget

Model descriptions in `npx gezellig models`, `GET /v1/models` and the Codex and Claude pickers show the latest percentage for each period. For example, `82% left (5h) · 40% left (weekly)` means both limits apply. Models can share the same budget.

If a subscription has no reported percentage, the description says `Budget unknown`. OpenAI Platform shows a local estimate. Gezellig omits the percentage for `gezellig/auto`, providers without usage reports and the static catalog from `connect codex --install`.

### Compare coding scores

`npx gezellig models` and the desktop pickers show [Terminal-Bench 4.1](https://www.tbench.ai/?efforts=all&version=4.1) results for matching model versions. The percentage shows how often the tested agent completed a terminal task. Higher is better. Each score names the agent and its highest tested reasoning effort. Your client can use different tools and settings. Scores do not change your route.

When you load a supported catalog, Gezellig checks the [public Harbor leaderboard](https://docs.harborframework.com/harbor-hub/leaderboards) once per day per profile. It requests the whole board without sending model IDs, account details, prompts or keys. New models get scores when a matching result appears. Reopen desktop apps through Gezellig to refresh their pickers.

If the check fails, Gezellig keeps the last complete results or uses the copy in the package. It can try again after an hour. Set `GEZELLIG_BENCHMARKS=offline` to prevent leaderboard requests. Use `npx gezellig models --json` to read the source URL, date checked, agent, effort and percentage in `models[].benchmarks`. Models without a matching result omit this field.

## Free models

Each of these providers lists named `:free` models with zero prices and tool support. Use the complete ID from `npx gezellig models`, including `:free`. Gezellig refuses paid variants. **Keep private code and data out of these requests.** Free endpoints may retain prompts or use them for training.

**Kilo Free** needs no key. Run `npx gezellig enable kilo`, then `npx gezellig models`. Choose Kilo only with an explicit model ID. For example, if the model is listed, try `npx gezellig ask kilo/liquid/lfm-3-1.7b:free "Hello"`. [Kilo limits anonymous requests by IP address](https://kilo.ai/docs/gateway/usage-and-billing). It does not report the remaining balance, so Gezellig keeps it off automatic routes.

**OpenRouter Free** requires a dedicated free-tier inference key. Disable paid add-ons and external provider keys in OpenRouter first. [Paid add-ons can incur charges on free models](https://openrouter.ai/docs/guides/routing/model-variants/free). Run `npx gezellig enable openrouter`, then `npx gezellig openrouter key`. Use the masked prompt or pipe the key with `--stdin`. Gezellig reads only the stored key. It checks [the daily request count](https://openrouter.ai/docs/api_reference/limits) and your account's model catalog. Unknown or exhausted allowances block inference. To include a verified model in your automatic route, run `npx gezellig setup openrouter`.

**[Routeway Free](https://docs.routeway.ai/getting-started/introduction)** requires a key. Run `npx gezellig enable routeway`, then `npx gezellig routeway key`. Choose a listed model such as `routeway/gemma-4-26b-a4b-it-chimerax:free`. Removing `:free` makes the ID invalid. Routeway stays off automatic routes.

## Coding plans

Enable one provider and save its plan key. Enter the key at the masked prompt or pipe it with `--stdin`. Use a dedicated plan key. Gezellig ignores keys from the environment for these providers.

```sh
npx gezellig enable glm
npx gezellig glm key
npx gezellig usage
npx gezellig models
```

To add a verified GLM allowance to your route, run `npx gezellig setup glm`. Replace `glm` in these commands with `minimax` or `stepfun` for the other plans below. Gezellig checks the allowance before each request, including after a tool result. Missing or exhausted allowances block the request.

- **[GLM](https://docs.z.ai/devpack/overview)** uses the international Z.ai coding endpoint. Both the five-hour and weekly limits apply.
- **[MiniMax](https://platform.minimax.io/docs/m-plan/usage-rules)** checks the weekly allowance for `minimax/MiniMax-M4`. A turn that exceeds the allowance can use purchased credits.
- **[StepFun](https://platform.stepfun.ai/docs/en/step-plan/overview)** requires a personal plan with a single subscription balance. Gezellig stops if the report includes extra credit packs or other quota windows.

The next two plans require an explicit model. They cannot join a route.

- **[Kimi Code](https://www.kimi.com/en/help/kimi-code/models)** uses an international Kimi Code key. Disable [Extra Usage](https://www.kimi.com/en/help/membership/membership-extra-usage) first to prevent overage charges. Run `npx gezellig enable kimi`, then `npx gezellig kimi key`. Choose an ID such as `kimi/k3.2-flash` from `npx gezellig models`. The remaining allowance is unknown.
- **[Bailian Token Plan](https://www.alibabacloud.com/help/en/model-studio/token-plan-permissions-and-usage)** permits interactive coding and agent sessions only. Run `npx gezellig enable bailian`, then `npx gezellig bailian key` with a Beijing Token Plan key that starts with `sk-sp-`. Start a private session from a terminal with `npx gezellig run codex bailian/qwen4-max`. The local model list does not verify the key. Gezellig blocks forwarded client arguments, scripts, `ask`, `connect`, `serve` and live checks for this plan. Personal plan prompts can be used for training.

## Accounts you select by name

**Check the account and its billing settings before sending a prompt.** Gezellig cannot confirm free access for these providers. It keeps them off automatic routes. A catalog entry does not guarantee an included request. A named live check such as `npx gezellig doctor --live groq` can spend account credits or incur charges.

For example, run `npx gezellig enable groq`, then `npx gezellig groq key`. Use the masked prompt or pipe the key with `--stdin`. Run `npx gezellig models` and choose a full ID such as `groq/openai/gpt-oss-20b`. Use the same steps with `zro` and `vercel`. Cloudflare and Puter require the credentials described below.

- **[GroqCloud](https://console.groq.com/docs/rate-limits)** uses GPT-OSS models. Use a Free plan organization to avoid API charges. The provider ID is `groq`. The `grok` ID selects Grok Build.
- **[Zro](https://zro.moonmath.ai/pricing)** offers DeepSeek V4.1 Flash. Free prompts can be retained. Paid balances can be spent.
- **[Vercel AI Gateway](https://vercel.com/docs/ai-gateway/pricing)** lists selected models with zero input and output prices. Check account add-ons and data policies.
- **[Cloudflare Workers AI](https://developers.cloudflare.com/workers-ai/platform/pricing/)** needs an account ID and a token for Workers AI. Run `npx gezellig enable cloudflare`, then `npx gezellig cloudflare key <account-id>`. Replace the placeholder with your 32-character account ID and enter the token at the prompt. Workers Paid bills excess usage.
- **[Puter](https://docs.puter.com/rate-limits-and-quotas/)** uses its Node.js SDK. Create an [API token in the Puter dashboard](https://developer.puter.com/tutorials/puter-auth-token/). Treat it like a password. Run `npx gezellig enable puter`, then `npx gezellig puter key`. Enter the token at the masked prompt. Check `npx gezellig usage` for remaining monthly credits. If listed, select a model such as `puter/gemini-3.1-flash-lite`. Run `npx gezellig forget puter` to remove the local token.

## Choose the route

```sh
npx gezellig route
npx gezellig ask gezellig/auto "Reply with the single word gezellig."
npx gezellig route auto
```

`route auto` rebuilds the list from enabled subscriptions and verified plans. Gezellig tries a verified model with the earliest upcoming reset first. It skips accounts with no confirmed allowance and skips text-only providers when the client needs tools. `route` without arguments shows the order. The order can change as windows reset.

For a fixed order, pass the full model IDs from `npx gezellig models`. The first model with sufficient access wins. For example, if both IDs are listed, `npx gezellig route codex/gpt-6.3-astra grok/grok-4.7` puts Codex first. Run `npx gezellig route clear` to remove the alias. Explicit model IDs still work. You can change the route or provider selection while the server is running.

**Choose an explicit model when a conversation must stay with one provider.** A new request to `gezellig/auto` can include conversation history and can go to any provider on your route. This also applies to an editor’s background requests. Pending tool results and stored Responses continuations stay with the original model. The gateway does not replay a turn after output begins. Explicit requests never switch providers.

`npx gezellig ask` prints the reply on stdout and the selected model on stderr. It works without a running server. Pipe a prompt with `npx gezellig ask gezellig/auto --stdin`. Use `--json` to include the target, response and reported token counts.

## Run one assignment

**Available with the upcoming Gezellig 2.2.0 release.** After release, use `npm install gezellig` to keep a local copy. To run one unattended task, use `run --stdin` from the project directory. It starts the bundled Codex client with a private gateway. Your selected subscription supplies the model. The command can use allowance and change the named files.

For a small example, put `if (!process.argv[2]) process.exit(2)` in a new `cli.js` file and create a `docs` directory. Only use files you can share with providers on your route.

```sh
npx gezellig run --stdin --json \
  --read cli.js \
  --write docs/errors.md <<'TASK'
Document the exit code in cli.js.
Update only docs/errors.md.
TASK
```

- Repeat `--read FILE` for each input. A `--write FILE` grant includes the existing contents and permits creation or updates. Omit it for read-only work. Use regular UTF-8 files within the current directory. For a new file, create its parent directory first. Directories, links and Git metadata are excluded.
- The worker edits private copies. Gezellig checks the named outputs before copying them back. A rejected patch, a deletion or a conflicting local change stops the copy. A disk error during the copy can leave partial edits.
- On Linux, edits need the [Codex file sandbox](https://learn.chatgpt.com/docs/sandboxing). If the host blocks bubblewrap, Gezellig stops before sending the assignment. Run the task on a host that supports the sandbox or keep the edits local.
- Gezellig uses the [configured order](#configure-gezellig) or the [saved route](#choose-the-route). It selects the first eligible subscription. Empty automatic routes stay local. The assignment stays with its selected model. There is no Platform fallback.
- Repeat `--provider ID` to narrow that order. The `cursor` filter means the shared Grok Build allowance. Alternatively, use `--model provider/model` for a specific enabled subscription. With `--optional`, a pinned model must also be on the route.
- By default Gezellig holds back 0%. With `auto: ['grok', 'codex']`, Grok stays first even at 0.1% remaining. When its allowance runs out, the next assignment can use Codex. Once Grok has allowance again, it comes first again. Time until reset does not affect a fixed order.
- To keep part of a subscription for other work, set `SUBSCRIPTION_RESERVE` to a percentage or pass `--reserve N` for one assignment. Each applicable allowance must exceed that percentage. For example, `--reserve 5` skips a plan at 5% remaining. The option overrides the environment variable. These settings apply only to `run --stdin`.
- The worker needs a fixed standard-speed model, verified remaining usage and a future reset. Gezellig checks the allowance before each turn. If overage is possible or the setting is unknown, Gezellig warns you and continues. A turn can cross the limit and concurrent jobs can see the same balance. Set spending limits at the provider to prevent extra charges.

An account can handle an interactive request and still be ineligible for an assignment. For example, [Grok Build fixes standard speed on Plus](https://docs.grok.com/build/agents-window/models-and-pricing). The current CLI cannot confirm that setting on plans with optional Fast mode. [OpenRouter can charge for add-ons](https://openrouter.ai/docs/guides/routing/model-variants/free) even with free tokens. A free request count alone does not confirm that paid extras are off.

With `--json`, read the receipt on stdout. It includes a `warning` field when overage is possible or unknown. Without `--json`, the command prints the reply or reason on stdout and any warning and the successful model ID on stderr. The worker has no shell. Run checks locally.

| Exit | Status | What to do |
| --- | --- | --- |
| 0 | `completed` | Check `provider`, `model` and `reply`. Inspect the diff and verify the result. |
| 1 | `skipped` | Read `reason`. No eligible subscription received the task. |
| 2 | `failed` | Check `reason` and any partial edits before retrying. |

## Configure Gezellig

From Gezellig 2.2.0, save the [example configuration](examples/gezellig.config.js) at `~/.config/gezellig/gezellig.config.js`. If you set `XDG_CONFIG_HOME`, use `$XDG_CONFIG_HOME/gezellig/gezellig.config.js`. For example, to use Grok until it runs out, then Codex, then Copilot, save this file.

```js
export default {
  auto: ['grok', 'codex', 'copilot']
};
```

Each name follows that provider’s verified default model. The names `cursor` and `grok` select the same Grok Build allowance. To pin a model, replace a name with a full ID from `npx gezellig models`, such as `grok/grok-4.7`. An explicit `cursor/<model>` uses the SDK key and cannot join this list.

The list does not enable accounts or sign you in. Run `npx gezellig setup grok codex copilot` for the accounts you want to enable. Check the order with `npx gezellig route` and the next eligible models with `npx gezellig usage`.

- To use the earliest reset among selected accounts, set `auto: { strategy: 'reset', models: ['grok', 'codex'] }`. Use `'fixed'` for list order.
- To disable automatic routing, set `auto: []`. To use the route saved by the CLI again, omit `auto`. While the file controls the route, `setup` keeps your saved order and `route` rejects changes.
- Only eligible subscriptions and verified free allowances can join the list. The separate [Platform fallback](#openai-platform-allowance) still requires an explicit opt-in.

**Only load JavaScript you trust.** Gezellig does not run a file from the working directory automatically. To use a project file, run `npx gezellig --config ./gezellig.config.js route`. Put `--config` before a client shortcut, as in `npx gezellig --config ./gezellig.config.js codex`. The flag overrides `GEZELLIG_CONFIG`, which overrides the user file. Use `module.exports = { ... }` in a CommonJS project or select an `.mjs` file.

Each process reads the file at startup. Restart a running gateway or client after edits. For the background gateway, run `npx gezellig stop` with the original storage settings before restarting. The desktop gateway uses only accounts with a provider sign-in.

### Choose where keys are stored

Omit `storage` to keep your current keys and settings. To start a separate encrypted profile, add this property to the exported object. Choose a private directory outside the project.

```js
export default {
  auto: ['grok', 'codex'],
  storage: { directory: './private', backend: 'native' }
};
```

Relative paths start at the directory that contains the configuration file. A new directory selects a separate set of keys, enabled providers and saved settings. Gezellig does not move your existing keys or change a provider’s own sign-in. Enter keys through the masked prompt or `--stdin`. Keep secrets out of the JavaScript file.

Gezellig uses `cli-storage`. A directory specified in the file defaults to `native`, which requires the operating system’s credential service. The default store uses `auto`, which can fall back to private, unencrypted files on first use. The `file` backend always uses unencrypted files. An existing store keeps its backend. Run `npx gezellig doctor --json` to see `storage.directory`, `storage.backend` and any warning.

`GEZELLIG_STORAGE_DIR` and `GEZELLIG_STORAGE_BACKEND` override the corresponding file settings. For compatibility, setting only `GEZELLIG_STORAGE_DIR` defaults to `file` when no backend is specified.

## Start a client

Run one command in the project you want the client to use. Each launcher starts a loopback gateway on a free port with a private token. You can keep other sessions open. The client runs in your project and handles its own tools and approvals. When the client exits, Gezellig stops its gateway and removes any temporary catalog.

| Command | What opens | Resume the latest session in this project |
| --- | --- | --- |
| `npx gezellig codex` | Bundled Codex CLI with a temporary model catalog | `npx gezellig codex resume --last` |
| `npx gezellig claude` | Claude Code with the Messages endpoint | `npx gezellig claude --continue` |
| `npx gezellig grok` | Grok Build with a temporary model catalog | `npx gezellig grok --continue` |
| `npx gezellig opencode` | OpenCode with the Gezellig provider | `npx gezellig opencode --continue` |

**Resume a conversation.** The client saves the conversation. Each launch starts a new gateway. If Codex prints `codex resume <id>` on exit, use `npx gezellig codex resume <id>` with that ID. To choose a Grok session, run `npx gezellig grok sessions list`, then `npx gezellig grok --resume <id>` with the ID from the list. You can list sessions without an active subscription. Check your route before you resume because the client can send earlier messages to the selected provider.

**First launch.** With no saved route, Gezellig checks signed-in subscriptions. If you selected providers earlier, it checks only enabled subscriptions. Use `setup` to include a plan key in automatic routing. On first launch, Gezellig picks a verified signed-in model with tools from the allowance that resets first. It prints the model on stderr and stays with that model unless you choose another. This leaves your saved settings alone. Codex, Grok Build and OpenCode also list other eligible subscription models.

**Saved route.** The client starts on `gezellig/auto`. The client name does not select a provider. For example, `npx gezellig codex` can use Grok even when the Codex provider is disabled. A cleared route stays off. Use `npx gezellig route auto` to restore automatic routing.

**Missing sign-in or client.** In a terminal, choose a subscription and complete sign-in in the provider’s client. Gezellig checks the account again and continues. If Claude Code, Grok Build or OpenCode is missing from your path, Gezellig asks before using `npx` to run `@anthropic-ai/claude-code`, [`@xai-official/grok`](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/npm/grok/README.md) or `opencode-ai`. For scripts, install the client and sign in first. Gezellig leaves piped input for the client.

**Help and explicit models.** Use `npx gezellig help codex` for launcher help or `npx gezellig codex -- --help` for Codex help. The separate `npx gezellig codex login` command still signs in to the enabled Codex provider. To pin an enabled model, use `npx gezellig run claude grok/grok-4.7` with a listed ID. The `run` form requires a saved route or a model ID and takes client arguments after `--`.

**Grok Build as a client.** You can run `npx gezellig grok` with a ChatGPT subscription and no Grok login. Grok calls the private gateway token an API key. Both `grok` and `npx gezellig grok` use Grok’s [local session history](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/17-sessions.md) in `GROK_HOME` (normally `~/.grok`). Deleting a session removes it from both.

Gezellig gives each open Grok window a separate folder under `$GROK_HOME/gezellig`. It links each folder to the same history, applies managed policies and removes the gateway’s [model settings](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/11-custom-models.md) on exit. Your personal `config.toml` and login stay separate. To use your personal settings too, see `npx gezellig connect grok` below.

**Grok as a subscription.** Use `npx gezellig enable grok` and `npx gezellig grok login` to sign in. For tools, Gezellig points the provider at its existing sign-in file. A private MCP server exposes only the client tools for the current turn. With managed settings, an external login command or a configuration overlay, Grok can be limited to text. Check the Tools line in `npx gezellig usage`.

## Open a desktop app on macOS

The desktop commands require Gezellig 2.1.0 or later. Install the current signed [Codex app](https://developers.openai.com/codex/app/) or [Claude Desktop](https://claude.com/download). Check paid overage at your provider before launch. Claude Desktop can send a test request to check the gateway. Put `--desktop` immediately after the client name.

```sh
npx gezellig codex --desktop
npx gezellig claude --desktop
```

Gezellig prints the starting subscription model and returns control to the terminal. The desktop gateway only uses subscriptions. It ignores API keys and Platform fallback. Each app keeps its own tools and approval settings.

Open the model picker to see each available model and a short description. The picker lists subscription models that support tools. Choose a `provider/model` to use that model, or `gezellig/auto` to follow your saved route. Without a saved route, Gezellig starts with one verified model. To refresh the [budget percentages](#check-the-remaining-budget) or the list of providers, quit the app and run the same command again.

- **Codex** opens your current project. To set the default model for a separate profile, use an available ID, for example `npx gezellig codex --desktop --model codex/gpt-6.3-astra`.
- **Claude Desktop** uses [third-party inference](https://claude.com/docs/third-party/claude-desktop/gateway). Select **Continue** on the custom gateway screen. Check the gateway and model in the app before sending a prompt. The picker shows the original provider and model. Gezellig translates Claude's gateway aliases back to those IDs. For example, if you have the Codex model above, try `npx gezellig claude --desktop --model codex/gpt-6.3-astra`. Managed settings can restrict gateway use.

To resume a conversation, use the same launch command, including `--model` if you supplied it. Open the conversation in the app's history. Switching models in the picker keeps you in the same profile.

Gezellig checks `/Applications` and `~/Applications`. For another location, set `GEZELLIG_CODEX_APP` or `GEZELLIG_CLAUDE_APP` to the full path of the signed `.app` bundle. Each app and model selection has its own persistent profile under `desktop` in the Gezellig storage directory. The profile keeps its own history. Your usual app settings stay separate. The apps receive a local gateway token. Keep the profile directory private.

Both apps share a background gateway on `127.0.0.1` for the same Gezellig settings directory. The first launch chooses a free port. The gateway stops after 30 minutes without an active request. Set `GEZELLIG_IDLE_MS` in milliseconds before startup to change this interval. After an idle shutdown, run the launcher again or restart the gateway on its saved port. Stopping it interrupts active requests and clears the in-memory response history. The apps stay open.

| Command | Result |
| --- | --- |
| `npx gezellig status` | Show the background gateway address or report that it is stopped. Use `--json` for scripts. |
| `npx gezellig stop` | Stop only this background gateway. |
| `npx gezellig serve --background` | Start or reuse the private desktop gateway. Use plain `serve` for other editors. |

## Connect an existing editor

Run `npx gezellig serve` in a separate terminal. Use the printed base URL. The default is `http://gezellig.localhost:8787/v1`. If the name does not resolve exclusively to loopback, the CLI prints `http://127.0.0.1:8787/v1`. It never adds a hosts entry. `npx gezellig hosts` prints an optional block. `npx gezellig hosts --remove` removes the marked block if the file is writable.

| Command | Result |
| --- | --- |
| `npx gezellig connect` | Show provider status and client settings. |
| `npx gezellig connect openai` | Print OpenAI-compatible environment variables. Set the model in the client if it ignores `OPENAI_MODEL`. |
| `npx gezellig connect claude` | Print Claude Code variables. The Messages client uses the URL without `/v1`. |
| `npx gezellig connect grok` | Print Grok Build settings for `~/.grok/config.toml`. Merge the settings into existing tables. The default model and session summaries use the gateway. |
| `npx gezellig connect opencode` | Print an OpenCode provider configuration. The first `gezellig/` selects the OpenCode provider. The rest is the gateway model ID. |
| `npx gezellig connect codex` | Print settings for a Codex Responses provider. |
| `npx gezellig connect codex --install` | Add a named Codex profile and its model catalog. Run `codex --profile gezellig` with a compatible CLI. |

Each command takes an optional model ID after the client name. Settings are printed unless you use `--install`. The installer creates `gezellig.config.toml` and `gezellig.models.json` in `CODEX_HOME` or `~/.codex`. The profile sets [`model_catalog_json`](https://developers.openai.com/codex/config-reference/) to that catalog, which contains the selected model or `gezellig/auto`. It leaves the main configuration intact and refuses to replace different files. To remove the profile, remove only these two files. For a temporary catalog and the bundled version, use `npx gezellig codex`.

To require authentication for the shared server, set `GEZELLIG_TOKEN` to a private random value before running `serve` and `connect`. Give the same value to your client as its local API key. Both `Authorization: Bearer …` and `x-api-key` work. Without a token, local processes can use the gateway. The placeholder `not-used` satisfies clients that require a key field. Never put a provider credential in a gateway client. The launchers handle session authentication for you.

## HTTP interface

| Request | Purpose |
| --- | --- |
| `GET /health` | Check the process and account configuration. A healthy process can have no ready accounts. |
| `GET /v1/usage` | Read the route, strategy, next text and tools models and per-provider usage windows. |
| `GET /v1/models` | List models and per-provider catalog errors. |
| `POST /v1/chat/completions` | OpenAI Chat Completions with text and function tools. |
| `POST /v1/responses` | OpenAI Responses with text, function tools and custom text tools. |
| `GET /v1/responses/<id>` | Read a stored local response. |
| `POST /v1/messages` | Anthropic Messages with text and tool use. |

For a shared server without authentication, try a request from another terminal.

```sh
curl -i http://127.0.0.1:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"gezellig/auto","messages":[{"role":"user","content":"Say hello."}]}'
```

The `x-gezellig-model` response header identifies the selected model. The response body retains the requested name for gateway-managed turns. Set `stream` to `true` for server-sent events. Supply all outstanding tool results together and preserve their call IDs. Reuse the same gateway process. An unanswered tool call expires after 15 minutes. A disconnected request cancels its active turn.

The gateway keeps up to 100 Responses results and their conversation history in process memory for `previous_response_id`. Use `store: false` to skip this store. A restart clears the store and all pending tool calls. Each provider and client has its own logging and retention settings.

The adapters handle text and client-executed tools. They reject media attachments. Clients can request a tool or restrict the available tools. The provider decides whether to call one. Sampling fields, structured output and native service-specific features can differ. The gateway estimates visible text limits at four characters per token when necessary. These limits do not control provider billing. LiteLLM forwards the original request format to the proxy with the model prefix removed.

The gateway listens on loopback and rejects cross-origin browser requests. Use a client that connects from this computer. A remote editor service cannot reach your local gateway by entering this URL. A local `POST /api/restart-codex` requires a gateway token. It restarts the Codex daemon and launches the app if installed on macOS. It is not part of setup.

## OpenAI Platform allowance

OpenAI Platform requests use a project API key. Eligible ChatGPT Pro and Business owners can claim credits for a linked API organization, subject to eligibility and expiry. Credits do not increase signed-in Codex limits. Check the [credit guide](https://developers.openai.com/api/docs/guides/chatgpt-api-credits) and confirm the grant amount and expiry in [Platform Billing](https://platform.openai.com/settings/organization/billing/credit-grants). Purchased credits can be used after promotional credits run out. Charges can apply.

For direct Platform requests, enable the provider and set a local budget. In a terminal, guided setup asks for the confirmed USD limit, exact expiry and approval before prompting for a dedicated Responses-capable project key.

```sh
npx gezellig enable openai
npx gezellig openai budget
```

The local allowance is an estimate, and the service does not provide an authoritative grant balance. Gezellig counts input and reserves estimated cost before metered requests. Unknown charges remain held. Adjusting the allowance with the same key while the grant is current preserves spent and held amounts. A missing key, invalid or expired allowance, or insufficient local budget prevents a request. If the estimated prompt and minimum output exceed the remaining local budget, the request stops before inference. A date-only expiry cuts off at midnight UTC at the start of that date; enter an exact ISO timestamp to match the confirmed expiry.

For an explicitly authorized fallback after a confirmed Codex cap, run the following instead. This can incur Platform API charges. The terminal shows the default Platform model and expiry before asking for approval. Approval defaults to No. Only after you approve does it ask for the key.

```sh
npx gezellig enable openai
npx gezellig openai after-codex
```

To stop automatic Platform fallback, run separately:

```sh
npx gezellig openai after-codex off
```

When Codex has an active allowance, its cap has not triggered Platform fallback. An unknown Codex allowance does not establish a cap and does not trigger this fallback. Only a confirmed cap can trigger it. `after-codex` opts into fallback. `after-codex off` turns it off and leaves the direct budget unchanged. A direct budget also clears the fallback setting. An explicitly selected subscription model stays pinned. A Codex client cannot use the Platform allowance through `npx gezellig run codex` or the Codex profile. Use a compatible non-Codex client for this opt-in route. Fixed route order takes precedence over reset scoring.

For automation, supply the confirmed amount and future expiry in `YYYY-MM-DDTHH:mm:ssZ` format. Pipe the key supplied by your secret manager to the command below. Avoid putting the key in arguments or shell history.

```sh
printf '%s' "$GEZELLIG_KEY" | npx gezellig openai budget "$GEZELLIG_USD" "$GEZELLIG_EXPIRY" --stdin
```

The `after-codex` form also accepts a listed `openai/` model before `--stdin` and explicitly opts into fallback.

To try Codex, then the conditional Platform fallback, then Grok, sign in to Codex and Grok. Enable both with `npx gezellig enable codex grok` and verify their allowances with `npx gezellig setup codex grok` and `npx gezellig usage`. After opting into Platform above, fix the subscription order using the full IDs from `npx gezellig models`, for example

```sh
npx gezellig route codex/gpt-6.3-astra grok/grok-4.7
npx gezellig route
```

The route inserts the opted-in Platform model after Codex. If Platform's local preflight finds the request too expensive, a later subscription can still run. Once generation starts, the gateway does not retry the turn with another provider.

OpenAI can reject a key or a request after local setup. Check the project and grant in Billing, then replace the key or adjust the local allowance only after confirming the available credit. For provider-enforced controls, see [OpenAI spend limits](https://developers.openai.com/api/docs/guides/spend-limits). Alerts do not stop traffic. Hard limits can take time to propagate and recorded spend can slightly exceed them.

## Optional credentials and relays

- **Cursor SDK**. Run `npx gezellig enable cursor`. Then use `npx gezellig cursor login` to create an expiring API key or pipe a key to `npx gezellig cursor key --stdin`. The provider stores the key in the `cursor` record. Select a `cursor/` model explicitly.
- **LiteLLM**. Run `npx gezellig enable litellm`, save the URL with `npx gezellig litellm url <baseUrl>` and supply a virtual key with `npx gezellig litellm key --stdin`. You can register a trusted key helper with `npx gezellig litellm helper <path>`. The [helper example](examples/litellm-key.mjs) can create keys and reset spend. Use it only with administrator authorization. A change to a saved proxy URL requires credentials for that destination. Environment overrides take precedence. Check `LITELLM_BASE_URL`, `LITELLM_API_KEY` and `LITELLM_KEY_HELPER` if a saved setting seems to have no effect.
- **Retail relays**. Run `npx gezellig enable retail` only for an authorized OpenAI-compatible relay. The Pepper sidecar defaults to `http://127.0.0.1:3000/v1`. Set `CHIPOTLE_PEPPER_BASE_URL` to change it or leave that variable empty to disable it. See [the adapter list](src/providers/retail/bots.js) for the other environment variables. A configured address does not prove that the relay is running.

The CLI uses `cli-storage` in the `gezellig` namespace. [Choose where keys are stored](#choose-where-keys-are-stored) and run `npx gezellig doctor` to check the backend. Avoid putting secrets in command arguments, shell history or a project directory.

## Recovery

| Symptom | Action |
| --- | --- |
| A provider command is missing | Use `npx gezellig providers`, then `npx gezellig enable <provider>`. |
| No automatic route | Run `npx gezellig setup`. After a manual clear, run `npx gezellig route auto`. |
| An account is exhausted or its allowance is unknown | Check `npx gezellig usage` and the provider’s client. Wait for the reset or choose another verified subscription. A direct request can return 429 or 503. |
| No tool-capable model | Check the Tools line in `npx gezellig usage`. Choose a ready account with tools. |
| No matching tool call | Start a new turn after a restart or timeout. Return every pending result to the original gateway. |
| A Platform key is missing or rejected | Check the project and key in Billing. Replace the key through stdin and configure a confirmed allowance. |
| A Platform allowance expired or reached its local cap | Confirm the grant and expiry in Billing before adjusting the local allowance. Unknown charges remain held. |
| Platform fallback is unwanted | Run `npx gezellig openai after-codex off` to remove the fallback. The direct budget remains available. |
| A client rejects a custom model | Use the full ID from `npx gezellig models`. Some clients warn about unknown model metadata even when the request succeeds. Try `npx gezellig run` with the same model. |
| A client cannot reach the server | Use the URL printed by `serve`. Check the token and port. A 421 response means the Host header does not match the gateway. |
| The proxy rejects a key | Verify the proxy URL and key source. Only a configured helper can refresh the key. |

For scripts, `setup`, `providers`, `doctor`, `usage`, `models`, `route`, `connect` and `ask` support `--json`. A regular `doctor` can succeed with one usable account while another fails. Inspect the individual checks.

## Use Gezellig from Node.js

The `gezellig` package exports `createServer`, `listen`, `splitModel`, `acceptedHost`, `HOSTNAME`, `PORT` and `PUBLIC_URL`.

The CLI reads the saved provider selection and route on each request. When embedding `createServer`, provide the store or your own providers and route. Close the Fastify instance to cancel in-flight calls and remove temporary state. Native pass-through for unresolved OpenAI requests is disabled by default. An embedding application that opts into `nativePassthrough: true` assumes responsibility for its separate upstream credentials and charges.
