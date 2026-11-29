# Archon Attention Plugin for Claude Code

A Claude Code mod plugin that displays Archon's live attention queue in a pane, lets you answer open items with confirmation, exposes a typed `answer_attention` tool, and ships an optional opt-in skill for policy-based automation.

## Compatibility

- **Claude Code CLI**: requires `>= v2.1.287` (mods enabled by default).
- **Verified on**: Claude Code CLI `v2.1.332` (`claude plugin validate`).
- **Archon CLI**: `archon` must be installed and available on `PATH`.

### Surface Limitations

Claude Code mods do not render panes in `claude -p`, the Agent SDK, WSL Desktop sessions, or unsupported cloud sessions. Running `/archon-attention` in a non-drawing environment prints a plain-text summary of open items instead.

## Installation & Usage

Clone Archon once (or use an existing Archon checkout), then load the plugin in any repository:

```bash
git clone https://github.com/coleam00/Archon.git
claude --plugin-dir /path/to/Archon/plugins/claude-code-attention
```

Validate the plugin without launching a session:

```bash
claude plugin validate /path/to/Archon/plugins/claude-code-attention
```

Inside Claude Code:

- Run `/archon-attention` to open and focus the live Attention Queue pane.
- Review each item's context, recommendation, declared options, and evidence paths.
- Type an optional ruling note (required for `message`, `other`, or `requiresText` options), toggle options (`multi_select`) or pick a choice button, and confirm before the plugin executes `archon workflow respond` (for paused runs), `archon workflow answer` (for `multi_select` / `message` runs), or `archon workflow answer --ref` (for completed-run asks) using direct argv arrays with no shell interpolation.
- The pane stays synchronized through `archon workflow attention --all --watch --protocol --json` and reconnects with `--after <cursor>` automatically.

## Typed Tool: `answer_attention`

The plugin registers `mcp__archon-attention__answer_attention` with input `{ ref?, run_id?, choice?, choices?, text? }`. Before calling the Archon CLI, it checks the live snapshot, refuses an ambiguous `run_id`, and refuses any undeclared choice or blank ruling text when required.

Answers are recorded through `--json`. A paused run stays `paused` until a continuation host (`archon serve` or `archon workflow wake`) continues it; see [Attention waits](https://archon.diy/reference/workflow-language/#attention-waits). Completed-run asks are already on a completed run, so answering them records the response and resumes nothing.

## Optional Automation Skill

An opt-in skill lives at `skills/archon-attention-auto/SKILL.md`. It is disabled for automatic model invocation by default (`disable-model-invocation: true`).

Invoke `/archon-attention:archon-attention-auto` when you want Claude to evaluate open items strictly against **your repository's own** `AGENTS.md`, `.archon/direction.md`, `.archon/architecture.md`, `.archon/engineering.md`, and prior rulings. The skill contains no project-specific policy of its own and always leaves product-direction and ambiguous items for a person. It takes an irreversible action only when the project's own policy explicitly preauthorizes that exact action.
