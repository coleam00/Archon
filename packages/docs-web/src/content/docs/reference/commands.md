---
title: Chat commands
description: Read this when you type commands to Archon in a chat.
category: reference
area: handlers
audience: [user]
status: current
sidebar:
  order: 5
---

In a chat with Archon, on the web, in Slack or on a GitHub thread, you mostly write what you want: "run the review workflow on my-app". These commands do one fixed thing, without a model. `/help` lists them.

On Slack and GitHub, put the command after the mention, in the thread it is for: `@archon /setproject my-app`.

| Command | What it does |
|---|---|
| `/setproject <id\|name\|key>` | Makes this conversation work on a registered project, with a fresh agent session. The console's chat for all projects moves into that project's chats |
| `/detach-project <id\|name\|key>` | Undoes that, for the project the conversation is on. The project stays registered. Refused while a run or worktree of the conversation is left |
| `/status` | Shows the conversation's project and folder |
| `/reset` | Starts fresh: a new agent session, and the end of this conversation's paused and failed runs |
| `/help` | Shows all commands |

**`/reset` ends work.** The paused and failed runs of the conversation cannot be resumed after it, and their worktrees go, with uncommitted files. Branches with commits stay. It changes nothing and says why when a process may still be working on one of those runs.

No command starts, lists, resumes, cancels or answers a run. Ask the assistant to do it, use the run's buttons in the console or Slack, or use the [CLI](/getting-started/operate/).

No command removes a project. Ask the assistant to do it, or run `archon project remove`. **It removes the project for everyone**, with its worktrees. If Archon cloned the project, the whole clone goes too, with uncommitted files and unpushed commits. Logs, artifacts and state stay. Only the operator and admins may do it, and it is refused while work uses the project. `archon project remove --help` lists all that it deletes.

In `archon chat` each call is a new conversation. Choose the project with `--project`, not `/setproject`.
