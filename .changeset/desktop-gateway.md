---
"gezellig": minor
---

Open Codex or Claude Desktop on macOS with `--desktop`. The apps use separate profiles and share a private background gateway. Use `gezellig status` to check the gateway and `gezellig stop` to stop it.

Choose a subscription model with tool support in either app, including a Codex model in Claude Desktop. Quit the app and open it through Gezellig again to refresh the list.

Compare model descriptions and Terminal-Bench scores in the desktop pickers, the Codex catalog and `gezellig models`. Gezellig checks the public leaderboard daily when you load models. Set `GEZELLIG_BENCHMARKS=offline` to use saved scores only. Use `gezellig models --json` for model IDs, scores, the tested agent, reasoning effort and source links.
