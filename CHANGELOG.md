# gezellig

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
