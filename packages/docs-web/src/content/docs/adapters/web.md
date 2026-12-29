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

The backend binds to `127.0.0.1` by default, so only this machine can reach it.
It binds to `0.0.0.0` when Web authentication gates the API (enabled, with
`ARCHON_WEB_AUTH_REQUIRED` not `false`), and to `HOST` whenever
you set it. At startup the `server_listening` line names the address and whether
other machines can reach it. The Docker image sets `HOST=0.0.0.0`. The Vite
development server binds to localhost; pass `--host 0.0.0.0` only when you intentionally want to expose it:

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
- **Plugins** at `/console/plugins` shows the installed plugins, what an update would
  install, and the [marketplace](https://archon.diy/plugins/). It changes nothing: copy the
  `archon plugin` command it offers and run it on the machine Archon runs on. With
  Docker, run it [inside the container](/deployment/docker/#plugins).
- **Settings** at `/console/settings` manages assistant defaults, model tiers,
  aliases, provider credentials, system status, GitHub identity, and alerts.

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
where the browser allows it, when a run stops at an
attention wait, or when it completes, fails, or is cancelled. The setting
is saved in the current browser and is off by default. Runs that were already
waiting or finished when the console loaded do not alert. Settings shows when
the browser blocks the sound or notifications.

Old settings and run bookmarks redirect to the closest console route. Old
workflow-list, workflow-builder, chat and other retired pages land on the
console overview.

## Project chat

Project chat streams assistant text and tool activity. When Web authentication
is enabled, the console requests the signed-in user's project conversation and
sends the active identity with each turn. On a solo installation, chat works
without a user identity.

Attachments are limited to five files of at most 10 MB each. The first message in
a new conversation cannot include attachments; create the conversation with a
text message, then attach files on the next turn.

## Further reading

- [Quickstart](/getting-started/quick-start/)
- [Configuration](/getting-started/configuration/)
- [Workflow language](/reference/workflow-language/)
- [API Reference](/reference/api/)
