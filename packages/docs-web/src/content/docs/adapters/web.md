---
title: Web UI
description: Built-in console for operating Archon from a browser.
category: adapters
area: adapters
audience: [user]
status: current
sidebar:
  order: 1
---

The Web UI is Archon's built-in management console. It uses Archon's public API
and does not require a separate hosted service.

## Start the console

For local development, start the API server and Vite frontend together:

```bash
bun run dev
```

The console is available at `http://localhost:5173`; the API server listens on
`http://localhost:3090`.

You can also run them separately:

```bash
bun run dev:server
bun run dev:web
```

For a production build, the API server serves the compiled console on port 3090:

```bash
bun run build
bun run start
```

The backend binds to `0.0.0.0` by default. The Vite development server binds to
localhost; pass `--host 0.0.0.0` only when you intentionally want to expose it:

```bash
bun run dev:web -- --host 0.0.0.0
```

## Authentication

Authentication is optional. A solo installation with Web authentication disabled
opens the console directly. When authentication is enabled, the same console
requires a session and provides sign-in, signup when allowed by server policy,
and sign-out.

## Console navigation

The project rail is the main navigation surface:

- **Runs** at `/console` shows runs across projects. Selecting a
  project opens its scoped runs at `/console/p/:projectId`.
- **Chat** at `/console/p/:projectId/chat` opens the operator conversation for
  that project.
- **Metrics** at `/console/metrics` shows the [metrics](/guides/metrics/) workflows
  recorded across projects; a project's Metrics tab at
  `/console/p/:projectId/metrics` scopes them to that project.
- **Settings** at `/console/settings` manages assistant defaults, model tiers,
  aliases, provider credentials, system status, GitHub identity, and alerts.
- **Workflow builder** at `/console/builder` opens the experimental visual
  authoring surface. Select a project before opening or creating a workflow.

Register a project with the add button in the rail. Remote Git URLs are cloned;
local paths are registered in place. Removing a project removes its registration,
not its files.

## Workflows and runs

Choose a workflow from a project's run or chat view, supply its inputs, and
launch it. The console follows execution through live events and exposes the
governance actions that apply to the current state, including approval, rejection,
resume, cancel, and abandon.

A run can be opened from a project at
`/console/p/:projectId/r/:runId` or directly by ID at
`/console/r/:runId`. Direct links also work for runs that have no registered
project. Run details include the event log and artifacts; a graph is shown when
the run has the project context needed to load its workflow definition.

Turn on **Alerts** in Settings to hear a sound, and see a browser notification
where the browser allows it, when a run stops at an approval gate or an
attention wait, or when it completes, fails, or is cancelled. The setting
is saved in the current browser and is off by default. Runs that were already
waiting or finished when the console loaded do not alert. Settings shows when
the browser blocks the sound or notifications.

Old settings, workflow-list, workflow-builder, and run bookmarks redirect to the
closest console route. Old chat and other retired pages land on the console
overview because the conversation browser is no longer shipped.

## Project chat

Project chat streams assistant text and tool activity. When Web authentication
is enabled, the console requests the signed-in user's project conversation and
sends the active identity with each turn. On a solo installation, chat works
without a user identity.

Attachments are limited to five files of at most 10 MB each. The first message in
a new conversation cannot include attachments; create the conversation with a
text message, then attach files on the next turn.

When a native-tool project chat finds no workflow for a request, it gives the task a short label. If you later choose one or more workflows for that same task, the agent can link each run to the original miss. Work finished outside Archon stays unresolved.

Project chat can suggest two improvements:

- If three visible cases with the same label used one workflow, **Preview edit** shows a sentence you could add to its routing description.
- If three visible cases with the same label used the same sequence of workflows, **Review cases** lets you inspect each run in order. **Preview agent brief** outlines a job for a dedicated agent, the steps it could follow, and the inputs, permissions and output to review before authoring it.

All linked runs must have completed successfully, with an approved gate in the final run. The brief is a proposal. Opening it creates no agent and grants no permissions. Dismiss a suggestion to hide the evidence you have already seen. [Routing suggestion settings](/reference/configuration/#project-routing-suggestions).

## Experimental workflow builder

The builder is retained as a bounded experiment inside the console. Use its
canvas, inspector, validation, and YAML preview to draft new workflows with
prompt, command, bash, script, loop, approval, wait, and cancel nodes. Editing an
existing workflow and relying on a load/edit/save round trip is not supported
until [#3378](https://github.com/coleam00/Archon/pull/3378) and
[#3379](https://github.com/coleam00/Archon/pull/3379) land. Edit existing
workflows as YAML. The builder also does not represent include directives, loop
groups, or workflow sub-run nodes. Workflow YAML remains the authoritative
artifact.

## Further reading

- [Quickstart](/getting-started/quick-start/)
- [Configuration](/getting-started/configuration/)
- [Workflow language](/reference/workflow-language/)
- [API Reference](/reference/api/)
