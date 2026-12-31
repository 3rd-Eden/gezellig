# gezellig

## 2.2.0

### Minor Changes

- d8b0d52: See the percentage left in each budget period in `gezellig models`, `GET /v1/models` and the Codex and Claude model pickers. Reopen the client through Gezellig to refresh its picker. OpenAI Platform percentages are local estimates.
- 24856fa: Connect GLM, MiniMax and StepFun coding plans to automatic routes after an allowance check. Select Kimi Code explicitly. Use Bailian only in an interactive coding session.
  
  Choose named free models from Kilo, OpenRouter and Routeway. Kilo needs no key. Only OpenRouter can join an automatic route with a verified free allowance. Free endpoints may retain prompts.
  
  Select GroqCloud, Cloudflare Workers AI, Zro, Vercel AI Gateway and Puter by model ID. Account charges can apply. Use `gezellig doctor --live` to check enabled subscriptions and free providers. Name other accounts explicitly to check them.
- 24856fa: Run a single assignment with `npx gezellig run --stdin --json`. Use the configured subscription order and the full included allowance by default. Check the receipt for possible overage. Set `--reserve` only when you want to keep a percentage available. Share files with `--read` and `--write`.
- 24856fa: Set the order for `gezellig/auto` and choose a local credential store in a trusted `gezellig.config.js` file. Use provider names to follow their default models or specify full model IDs.
  
  Use `gezellig usage --provider grok --json` to check selected accounts without sending a prompt. Cursor and Grok Build share one allowance. Either name returns that balance once.

## 2.1.0

### Minor Changes

- 136b684: Open Codex or Claude Desktop on macOS with `--desktop`. The apps use separate profiles and share a private background gateway. Use `gezellig status` to check the gateway and `gezellig stop` to stop it.
  
  Choose a subscription model with tool support in either app, including a Codex model in Claude Desktop. Quit the app and open it through Gezellig again to refresh the list.
  
  Compare model descriptions and Terminal-Bench scores in the desktop pickers, the Codex catalog and `gezellig models`. Gezellig checks the public leaderboard daily when you load models. Set `GEZELLIG_BENCHMARKS=offline` to use saved scores only. Use `gezellig models --json` for model IDs, scores, the tested agent, reasoning effort and source links.

## 2.0.0

### Major Changes

- 7ace3eb: Run `npx gezellig codex` in your project to open the included Codex CLI. Gezellig checks your subscriptions, starts a private gateway and fills the model picker. To resume your latest session, run `npx gezellig codex resume --last` in the same project.
  
  You can also launch Claude Code, Grok Build and OpenCode with `npx gezellig claude`, `npx gezellig grok` and `npx gezellig opencode`. Each client keeps its session history after the gateway stops.
  
  If you use Gezellig in scripts, check where you put `--version`. For example, `gezellig codex --version` now prints the Codex version. Use `gezellig --version` for the gateway version. Use `gezellig codex login` or `gezellig grok login` to sign in separately.
