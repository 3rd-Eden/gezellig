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

`npx gezellig usage` shows the next model for text and tools, remaining percentages and reset times. Terminal output uses your local time. Use `npx gezellig usage --json` for provider timestamps and the full route.

## Choose accounts

| Provider ID | Account or endpoint | Client tools |
| --- | --- | --- |
| `codex` | ChatGPT sign-in in Codex. The package includes the Codex CLI. | Yes |
| `grok` | Grok Build with a verified weekly Cursor and Grok allowance. Install the `grok` CLI. | Yes with an isolated Grok home |
| `copilot` | Signed-in GitHub Copilot user with a measurable premium allowance. Use the Copilot CLI to sign in. | Yes |
| `openai` | Dedicated OpenAI Platform project key and an explicit local allowance. API billing can apply. | Yes |
| `cursor` | Explicit Cursor SDK key. API charges can apply. | Yes |
| `litellm` | An enterprise proxy with a virtual key or key helper. | Depends on the proxy |
| `retail` | An authorized local or configured relay. | Text only |

Use `grok/` model IDs for the shared personal Cursor and Grok allowance. The `cursor/` prefix always selects the SDK key. A shared allowance counts once. Automatic routes accept only the three subscription providers.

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
- `npx gezellig doctor --live` spends some allowance to test each available subscription. Add names such as `npx gezellig doctor --live grok codex` to choose accounts. A tool check gives the model a random word through a local tool and checks its reply. A text check asks for the word directly. The command skips unverified or exhausted accounts and excludes keys and relays. It succeeds if at least one check passes and none fail.

### Check the remaining budget

Model descriptions in `npx gezellig models`, `GET /v1/models` and the Codex and Claude pickers show the latest percentage for each period. For example, `82% left (5h) · 40% left (weekly)` means both limits apply. Models can share the same budget.

If a subscription has no reported percentage, the description says `Budget unknown`. OpenAI Platform shows a local estimate. Gezellig omits the percentage for `gezellig/auto`, providers without usage reports and the static catalog from `connect codex --install`.

### Compare coding scores

`npx gezellig models` and the desktop pickers show [Terminal-Bench 4.1](https://www.tbench.ai/?efforts=all&version=4.1) results for matching model versions. The percentage shows how often the tested agent completed a terminal task. Higher is better. Each score names the agent and its highest tested reasoning effort. Your client can use different tools and settings. Scores do not change your route.

When you load a supported catalog, Gezellig checks the [public Harbor leaderboard](https://docs.harborframework.com/harbor-hub/leaderboards) once per day per profile. It requests the whole board without sending model IDs, account details, prompts or keys. New models get scores when a matching result appears. Reopen desktop apps through Gezellig to refresh their pickers.

If the check fails, Gezellig keeps the last complete results or uses the copy in the package. It can try again after an hour. Set `GEZELLIG_BENCHMARKS=offline` to prevent leaderboard requests. Use `npx gezellig models --json` to read the source URL, date checked, agent, effort and percentage in `models[].benchmarks`. Models without a matching result omit this field.

## Choose the route

```sh
npx gezellig route
npx gezellig ask gezellig/auto "Reply with the single word gezellig."
npx gezellig route auto
```

`route auto` rebuilds the list from enabled subscriptions. Gezellig tries a verified model with the earliest upcoming reset first. It skips accounts with no confirmed allowance and skips text-only providers when the client needs tools. `route` without arguments shows the order. The order can change as windows reset.

For a fixed order, pass the full model IDs from `npx gezellig models`. The first model with sufficient access wins. For example, if both IDs are listed, `npx gezellig route codex/gpt-6.3-astra grok/grok-4.7` puts Codex first. Run `npx gezellig route clear` to remove the alias. Explicit model IDs still work. You can change the route or provider selection while the server is running.

**Choose an explicit model when a conversation must stay with one provider.** A new request to `gezellig/auto` can include conversation history and can go to any provider on your route. This also applies to an editor’s background requests. Pending tool results and stored Responses continuations stay with the original model. The gateway does not replay a turn after output begins. Explicit requests never switch providers.

`npx gezellig ask` prints the reply on stdout and the selected model on stderr. It works without a running server. Pipe a prompt with `npx gezellig ask gezellig/auto --stdin`. Use `--json` to include the target, response and reported token counts.

## Start a client

Run one command in the project you want the client to use. Each launcher starts a loopback gateway on a free port with a private token. You can keep other sessions open. The client runs in your project and handles its own tools and approvals. When the client exits, Gezellig stops its gateway and removes any temporary catalog.

| Command | What opens | Resume the latest session in this project |
| --- | --- | --- |
| `npx gezellig codex` | Bundled Codex CLI with a temporary model catalog | `npx gezellig codex resume --last` |
| `npx gezellig claude` | Claude Code with the Messages endpoint | `npx gezellig claude --continue` |
| `npx gezellig grok` | Grok Build with a temporary model catalog | `npx gezellig grok --continue` |
| `npx gezellig opencode` | OpenCode with the Gezellig provider | `npx gezellig opencode --continue` |

**Resume a conversation.** The client saves the conversation. Each launch starts a new gateway. If Codex prints `codex resume <id>` on exit, use `npx gezellig codex resume <id>` with that ID. To choose a Grok session, run `npx gezellig grok sessions list`, then `npx gezellig grok --resume <id>` with the ID from the list. You can list sessions without an active subscription. Check your route before you resume because the client can send earlier messages to the selected provider.

**First launch.** With no saved route, Gezellig checks signed-in subscriptions. If you selected providers earlier, it checks only enabled subscriptions. It picks a verified model with tools from the allowance that resets first. It prints the model on stderr and stays with that model unless you choose another. This leaves your saved settings alone. Codex, Grok Build and OpenCode also list other eligible subscription models.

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

The CLI uses `cli-storage` in the `gezellig` namespace. Run `npx gezellig doctor` to see the selected backend and any storage warning. `GEZELLIG_STORAGE_DIR` creates a separate set of gateway settings and defaults to private, unencrypted files. It does not isolate a provider’s own sign-in. Avoid putting secrets in command arguments, shell history or a project directory.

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
