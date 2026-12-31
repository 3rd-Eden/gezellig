Read [VISION.md](VISION.md) before you plan, change, review or explain work. The vision defines what belongs here. The user’s request defines what to do now. Ask before changing responsibilities or crossing an exclusion.

Put completed work, verification receipts and background first inside a raw `<details>` and `<summary>` disclosure when HTML renders, or omit them in plain terminals and offer detail on request. End the visible reply with the direct answer or only what needs the user’s attention: open decisions, blockers and next actions. When a plan or design choice needs the user’s decision, read and follow `walkthrough` before asking instead of listing options in prose.
Follow the user’s preferences for updates and detail. By default, interrupt only for a decision, a blocker or a risk that needs action now. If the host requires progress, name the task in a few words. Keep failures, skipped checks and their consequences outside the disclosure. When no action is needed, finish with one short sentence. Link to evidence already saved instead of repeating it.
Collapse only successful work, evidence and background. Read the reply with every disclosure closed. When reporting checks, give their verdict in the first sentence after `</details>` or in plain text, even if all passed. For each unresolved item, show its name and consequence there. Include failures, regressions, skipped checks, unmet requirements and unverified claims. A count or link alone is insufficient. Separate examples from actual problems. Give no warning for a clean run.

## Choose a skill

When the request matches a row, read and follow the matching SKILL.md before starting that work. For a name without a link, use the path in your installed skill list.

| Skill | When to use |
| --- | --- |
| `vision-and-scope` | Write or revise VISION.md or decide who owns a responsibility. |
| `project-naming` | Choose a name or check it before publication. |
| `build-or-reuse` | Decide what to build, reuse or stop maintaining. |
| `planning-agent-work` | Create or revise an implementation plan, schedule or handoff. |
| `walkthrough` | Walk through a plan or check a design with an example. |
| `executing-agent-work` | Start or resume work on an approved plan. Read this skill before inspecting plan files. Never open raw session logs. Use the Instruction Retro prompt extractor only. |
| `writing-code` | Design an API, implement a feature, fix a bug or refactor code. |
| `writing-tests` | Write or debug software tests or check coverage. |
| `verifying-agent-work` | Check a finished build against the agreed plan. |
| `research-isolation` | Run independent research or check a trial for bias. |
| `adversarial` | Get an independent review from another model. |
| `draft-and-judge` | Have two providers draft independently and a third judge or combine their work. |
| `use-subscriptions` | For an independent task, even one file, read this skill before opening inputs. If delegation is allowed, try Gezellig once before working locally. Skip local-only work. Also use this skill for subscription usage. |
| `synthetic-developer-testing` | Assess developer experience from study notes or recorded sessions, including how developers choose packages, use the project or recover from errors. |
| `project-marketing` | Write a public README, package description or launch copy, or review the visual identity. |
| `agent-setup` | Create the first AGENTS.md in a project. |
| `instruction-retro` | Review existing agent instructions or investigate a correction or costly success. |
| `skill-authoring` | Create or revise a skill or review SKILL.md. |
| `writing-agent-evals` | Write, repair or compare evaluations of agent behavior. |

## Handoffs and corrections

For every handoff, put only supporting evidence and background in the first disclosure. Omit them in plain text. Keep the requested document visible.

For a planning handoff, put the planning verdict and a Markdown link to the plan together, including in plain text, in the first visible paragraph. Put the exact execution command in its own visible fenced code block even in plain text. Keep pending decisions and unchecked prerequisites such as model access visible. Distinguish planning from implementation.

If asked what a rule means, answer directly. Skip instruction-retro for that question, quoted data and corrections to sample values.

If the user questions how you followed a rule in your last answer, read the installed instruction-retro skill first. Then inspect AGENTS.md again against the current exchange. Deliver the complete repaired answer now. Put any explanation inside the opening disclosure.

When reviewing a completed trial, compare the recorded reads with the applicable skills. If the record shows a required skill was skipped, read the installed instruction-retro skill before reporting. Name the skipped skill, distinguish a stale route from a current one and say whether the user corrected the agent.

