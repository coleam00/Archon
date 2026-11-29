---
title: Claude Code Attention Plugin
description: View and answer Archon's attention queue from inside Claude Code using a live pane, a typed answer tool, and an optional automation skill.
category: guides
area: clients
audience: [user]
status: current
---

The `archon-attention` plugin brings Archon's attention queue into an interactive Claude Code session without modifying Archon's engine. It connects strictly through the documented CLI contracts (`archon workflow attention --all --json`, `--watch --protocol --json`, `respond`, and `answer --ref`).

## Requirements and Surface Notes

- **Claude Code CLI**: `>= v2.1.287` (tested on `v2.1.332`).
- **Archon CLI**: `archon` must be available on your `PATH`.
- **Where panes render**: interactive terminal sessions, Desktop Code tab, and VS Code chat panel (`>= v2.1.299`). Non-interactive `claude -p`, Agent SDK, WSL Desktop, and unsupported cloud sessions do not draw panes; running `/archon-attention` there prints a plain-text queue summary instead.

## Load and Validate the Plugin

Clone Archon once (or use an existing Archon checkout), then start a Claude Code session in any repository with `--plugin-dir` pointing to the plugin directory:

```bash
git clone https://github.com/coleam00/Archon.git
claude --plugin-dir /path/to/Archon/plugins/claude-code-attention
```

If you are already inside an Archon checkout, you can pass the relative path directly:

```bash
claude --plugin-dir ./plugins/claude-code-attention
```

Validate the manifest and mod hooks statically:

```bash
claude plugin validate /path/to/Archon/plugins/claude-code-attention
```

## Live Attention Pane

Run `/archon-attention` in Claude Code to open the live pane:

- Loads the initial open set via `archon workflow attention --all --json`.
- Streams updates via `archon workflow attention --all --watch --protocol --json`, reconnecting with `--after <cursor>` on disconnect (and resetting the cursor cleanly on `cursor_invalid`).
- Shows each item's project, workflow/item key, question, `why it matters` context, recommendation and confidence, declared option consequences/costs, and evidence paths (`artifacts`, `transcript`, `branch`).
- Lets you type an optional ruling note, choose one or more declared options (`select`, `approval`, `multi_select`) or submit a free-form reply (`message`), and confirm before invoking `archon workflow respond`, `archon workflow answer`, or `archon workflow answer --ref` via direct argv execution (never through a shell).

## Typed `answer_attention` Tool and Optional Automation Skill

The plugin registers `answer_attention` (`mcp__archon-attention__answer_attention`) with `{ ref?, run_id?, choice?, choices?, text? }`. Every call validates that chosen ids are declared on the target item and that required ruling text (such as for `message`, `other`, or `requiresText` options) is non-empty before invoking the CLI, and refuses an ambiguous `run_id` until an explicit `ref` is supplied.

Because the plugin answers in `--json` mode, an answer on a paused run leaves it `paused` until a continuation host (`archon serve` or `archon workflow wake`) continues it; see [Attention waits](/reference/workflow-language/#attention-waits). Completed-run asks are already on a completed run, so answering them records the response and resumes nothing.

To automate routine decisions when desired, invoke `/archon-attention:archon-attention-auto` (`plugins/claude-code-attention/skills/archon-attention-auto/SKILL.md`). The skill is opt-in (`disable-model-invocation: true`), contains no project-specific rules of its own, and directs Claude to consult the current repository's `AGENTS.md`, `.archon/direction.md`, `.archon/architecture.md`, `.archon/engineering.md`, and prior rulings. It always leaves product-direction and ambiguous decisions for a human operator, and takes an irreversible action only when the project's own policy explicitly preauthorizes that exact action.
