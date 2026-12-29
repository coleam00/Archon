---
title: Commands Reference
description: Archon orchestrator commands and how to submit them, including through a bot mention in Slack threads.
category: reference
area: handlers
audience: [user]
status: current
sidebar:
  order: 4
---

All orchestrator commands available in Archon. Type `/help` in your conversation to see this list. On Slack, post an @mention carrying the command in the target thread, for example `@your-bot /help` or `@your-bot /setproject <name>`. Raw orchestrator slash commands are not registered with Slack; `/archon <message>` starts a new thread.

---

## Deterministic Commands

These commands are handled deterministically by the orchestrator — they always execute the same way regardless of AI state:

## Project Management

Chat registers, renames and moves a project through the `projectAdd`, `projectRename` and `projectMove` tools on providers with native tools; elsewhere, use [`archon project add`](/reference/cli/#project-add) and [`archon project move`](/reference/cli/#project-move), or the Web UI's **Add Project**.

A command that takes `<id|name>` accepts a project id or its exact, case-sensitive name. A name that more than one project shares is refused with the ids of the projects that share it; name one by id.

| Command | Description |
|---------|-------------|
| `/remove-project <id\|name>` | Remove a project: its worktrees, its registration, and the clone when Archon manages it. Only the operator or an admin may ([Who can use each operator operation](/reference/security/#who-can-use-each-operator-operation)). Refused, with nothing removed, while a run of the project is not terminal, a waiting start or open asks or waits hold one of its worktrees, Git would refuse to remove one of its worktrees (locked, an initialized submodule, uncommitted work, or missing from disk while Git still registers it), or a run works in the managed clone, or the clone holds another registered project or another project's worktree (held or not) |
| `/setproject <id\|name>` | Bind this conversation to a registered project. Clears any working-directory/worktree override and starts a fresh AI session on the next message (chat history stays visible). In `archon chat`, where each call is a new conversation, it changes nothing and says to use `--project` |
| `/detach-project "<current-project-name>"` | Make only this conversation neutral; the project stays registered. Requires the exact, unambiguous current name (quote names containing spaces). Refuses pending/running/paused/resumable failed runs and any attached worktree or container. Resolve runs through the CLI (`archon workflow cancel --run <run-id>` or `archon workflow abandon --run <run-id>`) or the Web UI run controls, and clean the environment through existing isolation controls before retrying. Supported on Web and independently scoped Slack conversations; refuses children with bound parents, forge conversations and ephemeral CLI chat |
| `/commands` | List this project's command files and the shared ones in `~/.archon/commands` |
| `/init` | Create the `.archon` folder in this conversation's project |

## Workflows

| Command | Description |
|---------|-------------|
| `/workflow <subcommand>` | Run and drive workflows; the subcommands follow |
| `/workflow list` or `/workflow ls` | Show available workflows |
| `/workflow reload` | Reload workflow definitions |
| `/workflow run <name> [message]` | Run a workflow directly |

> **Note:** Workflows are YAML files in `.archon/workflows/`

## Run control

Chat commands do not operate runs, worktrees or saved sessions. Check, cancel, resume, abandon or answer a run, or reset a workflow's saved sessions, with the CLI, or with the run's controls in the Web UI. An assistant whose provider runs Archon's tools in process reaches the same operations as tools. `/help` ends with the same list.

| Task | CLI command |
|------|-------------|
| Show active runs and what each needs | [`archon workflow status`](/reference/cli/#workflow-status) |
| Show one run | `archon workflow get <run-id>` |
| Read a run's logs | `archon workflow logs <run-id>` |
| Cancel a run | [`archon workflow cancel --run <run-id>`](/reference/cli/#workflow-cancel) |
| Resume a failed, paused or killed run | `archon workflow resume --run <run-id>` |
| Start a stopped run again from its record | [`archon workflow restart --run <run-id>`](/reference/cli/#workflow-restart) |
| Discard a run | `archon workflow abandon --run <run-id>` |
| End a running run's stalled turn | [`archon workflow end-turn --run <run-id>`](/reference/cli/#workflow-end-turn) |
| Remove a container an ended run left behind (`container_leaked` in attention) | [`archon workflow release-container --run <run-id>`](/reference/cli/#workflow-release-container) |
| Clear a workflow's saved sessions for this conversation | [`archon workflow reset-sessions --workflow <name> --scope <conversation-id>`](/reference/cli/#workflow-reset-sessions); `/help` and `/workflow reset-sessions` print it with this conversation's id |
| Answer a gate or attention wait | `archon workflow attention <run-id>` for its ref, then `archon workflow answer --ref <ref> --choose <decision> [--text <text>]` |
| List or clean up worktrees | `archon isolation list`, `archon isolation cleanup --days <n>`, `archon isolation cleanup --merged` |
| List, then delete, old runs or their files | [`archon workflow cleanup [--days <n>] [--yes]`](/reference/cli/#workflow-cleanup), `archon workflow cleanup --orphans [--yes]`, `archon workflow cleanup --retention [--yes]` |
| Finish a branch and remove its worktree | `archon isolation complete --branch <branch>` |

The chat agent can also run the operator operations among these through one tool each, such as `attentionFeed`, `attentionAnswer`, `runCancel`, `runResume` and `runAbandon` (see [Chat tools](/getting-started/ai-assistants/#chat-tools)). Slack's run-action buttons still work.

The chat commands that used to do this (`/workflow status`, `get`, `cancel`, `resume`, `abandon`, `approve`, `reject`, `respond`, and `/worktree`) are removed. Typing one does nothing and starts no AI turn: Archon answers `Unknown command: /workflow cancel` (or whichever was typed) and names the CLI command that replaces it.

## Session Management

| Command | Description |
|---------|-------------|
| `/status` | Show conversation state |
| `/reset` | Start fresh: clears the AI session, releases the execution binding (working-directory override + isolation env), and abandons this conversation's **resumable** run trees (`paused`/`failed`) so the next message does not continue one, attempting to remove the worktrees those runs created (their branches are kept). A checkout whose runs' owners cannot all be accounted for is kept, and the reply names its path, the reasons and [the step that removes it](/reference/cli/#removing-a-checkout-abandon-kept). Runs that are actively executing (`pending`/`running`) are never touched -- they may belong to another process entirely. When a process that may still execute one of those resumable runs answers, or cannot be asked (a sub-run's process that may continue its paused parent, say), `/reset` refuses and changes nothing: no run, session or binding; the reply names each run and why. `/reset` also refuses, the same way, when one of those resumable runs has a sub-run still `pending` or `running`: cancelling the parent would leave the sub-run running under it. The reply names the sub-run, its parent and the command that works: `archon workflow abandon --run <parent-run-id>`, which stops the whole tree, or, when a server or a foreground run executes the sub-run, `archon workflow cancel --run <sub-run-id>`. Run it, or wait for the sub-run to end, then run `/reset` again. When the conversation's resumable runs change while `/reset` checks them, it refuses and asks you to retry. Each cleanup effect still runs if another fails; an incomplete reset tells you to retry and does not promise a fresh next message. The project attachment (`codebase_id`) is preserved; use `/detach-project "<current-project-name>"` to detach it after resolving blockers. Retention follows the checkout ID: a separate checkout can still release after its owner stops. A sub-run without a checkout of its own counts for the checkout it works in, even when it was cancelled before the reset. A sub-run without an answering endpoint retains its checkout, even if this reset stops another run with matching host, PID, and user metadata: those fields cannot identify a process incarnation, and the enclosing execution may still be active. Make sure that execution has ended before you remove the checkout. |
| `/help` | Show all commands |

---

## Example Workflow (Slack)

### Ask Questions Directly

```
You: What's the structure of this repo?

Bot: [Claude analyzes and responds...]
```

### Check Status

```
You: /status

Bot: ## Orchestrator Status

     **Platform**: slack
     **AI Assistant**: claude

     ## Registered Projects (1)
     - my-project (github.com)

     ## Conversation Context
     - Project: my-project @ main
     - Working Directory: /workspace/my-project

     Worktrees: 0 total
```

### Reset Session

```
You: /reset

Bot: Session cleared. Cleared workspace binding (worktree + isolation env).
     Abandoned 1 resumable run(s). Project attachment preserved — next message
     starts fresh.
```

---

## Example Workflow (GitHub)

Create an issue or comment on an existing issue/PR:

```
@your-bot-name can you help me understand the authentication flow?
```

Bot responds with analysis. Continue the conversation:

```
@your-bot-name can you create a sequence diagram for this?
```

Bot maintains context and provides the diagram.
