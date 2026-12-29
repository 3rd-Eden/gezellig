# gezellig

## 2.0.0

### Major Changes

- 7ace3eb: Run `npx gezellig codex` in your project to open the included Codex CLI. Gezellig checks your subscriptions, starts a private gateway and fills the model picker. To resume your latest session, run `npx gezellig codex resume --last` in the same project.
  
  You can also launch Claude Code, Grok Build and OpenCode with `npx gezellig claude`, `npx gezellig grok` and `npx gezellig opencode`. Each client keeps its session history after the gateway stops.
  
  If you use Gezellig in scripts, check where you put `--version`. For example, `gezellig codex --version` now prints the Codex version. Use `gezellig --version` for the gateway version. Use `gezellig codex login` or `gezellig grok login` to sign in separately.
