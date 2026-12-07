---
title: Platform Adapters
description: Overview of the platform adapters available for connecting to Archon.
category: adapters
area: adapters
audience: [user, operator]
status: current
sidebar:
  order: 0
---

Archon supports a small set of platform adapters. Each adapter connects Archon to a different channel, letting you trigger workflows and interact with AI agents from wherever you work.

## Supported adapters

| Adapter | Transport | Auth Required | Setup |
|---------|-----------|---------------|-------|
| [**Web UI**](/adapters/web/) | SSE streaming | None | Built-in |
| [**CLI**](/reference/cli/) | stdout | None | Built-in |
| [**Slack**](/adapters/slack/) | Socket Mode, as a chat plugin | Plugin + Bot and App tokens | [Setup guide](/adapters/slack/) |
| [**GitHub**](/adapters/github/) | Webhooks | Token + webhook secret | [Setup guide](/adapters/github/) |

Slack is the only supported chat platform and GitHub the only supported forge. Another chat platform or forge can be added as a community chat plugin or forge plugin. Build a replacement as a community plugin: follow [Publishing plugins](/guides/publishing-plugins/) and the [chat contract README](https://github.com/coleam00/Archon/blob/dev/packages/chat-contract/README.md), using [`plugins/chat-slack`](https://github.com/coleam00/Archon/tree/dev/plugins/chat-slack) and [`plugins/forge-github`](https://github.com/coleam00/Archon/tree/dev/plugins/forge-github) as worked examples.

## How Adapters Work

Slack runs as a chat plugin: a separate process the server starts from an installed plugin, speaking the chat plugin protocol. The other adapters are built into the server. All bundled adapters implement the `IPlatformAdapter` interface. They handle:

- **Message ingestion** -- receiving messages from the platform and forwarding them to Archon's orchestrator
- **Response delivery** -- streaming or batching AI responses back to the platform
- **Authorization** -- optional user whitelists to restrict access
- **Conversation tracking** -- mapping platform-specific identifiers (thread IDs, chat IDs, issue numbers) to Archon conversations

## Choosing an Adapter

- **Web UI** is the fastest way to get started -- no tokens or external services needed.
- **Slack** is ideal for mobile access and team collaboration.
- **GitHub** integrates directly into your issue and PR workflow.

You can run multiple adapters simultaneously. Any bundled adapter with the required environment variables set will start automatically when you launch the server. Slack also needs its plugin installed; see the [Slack guide](/adapters/slack/).

## Removed adapters

The bundled Telegram and Discord chat adapters and the Gitea and GitLab forge adapters were removed. If an install still sets the variables that used to start one, the server starts normally and logs a `platform.bundled_adapter_removed` warning; see [Troubleshooting](/reference/troubleshooting/#removed-adapter-warning). Build a replacement as a community plugin: follow [Publishing plugins](/guides/publishing-plugins/) and the [chat contract README](https://github.com/coleam00/Archon/blob/dev/packages/chat-contract/README.md), using [`plugins/chat-slack`](https://github.com/coleam00/Archon/tree/dev/plugins/chat-slack) and [`plugins/forge-github`](https://github.com/coleam00/Archon/tree/dev/plugins/forge-github) as worked examples.
