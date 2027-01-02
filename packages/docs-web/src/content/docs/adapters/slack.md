---
title: Slack
description: Read this when you connect Archon to Slack, or the bot does not answer there.
category: adapters
area: adapters
audience: [user, operator]
sidebar:
  order: 1
---

With Slack connected, you can talk to Archon in a channel, start runs from a thread, and answer a run's questions with buttons. It is a plugin of `archon serve`. It connects outwards (Socket Mode), so it needs no public address.

## 1. Create the Slack app

At [api.slack.com/apps](https://api.slack.com/apps), choose **Create New App**, **From a manifest**, and your workspace. Paste this:

```yaml
display_information:
  name: Archon
features:
  bot_user:
    display_name: archon
    always_online: true
  slash_commands:
    - command: /archon
      description: Talk to Archon in a new thread
      usage_hint: "<message>"
oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - chat:write
      - files:read
      - reactions:write
      - commands
      - users:read
      - channels:history
      - groups:history
      - im:history
      - im:read
      - im:write
settings:
  event_subscriptions:
    bot_events: [app_mention, message.im]
  interactivity:
    is_enabled: true
  socket_mode_enabled: true
```

`interactivity` makes the buttons work. The history scopes let the bot read the thread it is in, and `files:read` the files people send it.

Then collect two tokens:

- **Basic Information, App-Level Tokens:** generate one with the scope `connections:write`. It starts with `xapp-`.
- **Install App:** install it to the workspace. The bot token starts with `xoxb-`.

After you change scopes or commands later, install the app again.

## 2. Connect Archon

In `~/.archon/.env`:

```ini
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...
SLACK_ALLOWED_USER_IDS=U01ABC123,U02DEF456
```

**Without `SLACK_ALLOWED_USER_IDS`, everyone in the workspace can use the bot**, and with it a shell on your machine. The id is in a person's Slack profile under "Copy member ID".

```bash
archon plugin add coleam00/Archon/plugins/chat-slack
```

Restart `archon serve`. Then invite the bot to a channel: `/invite @archon`.

**In Docker,** put the variables in the compose `.env` and restart the container. The image contains the plugin and installs it when `SLACK_BOT_TOKEN` is set. To turn Slack off there, remove the tokens first: if you remove only the plugin, the next start installs it again.

## 3. Use it

- In a channel, mention the bot: `@archon /setproject my-app`, then ask or tell it what to do. The project counts for that thread. In a direct message you need no mention.
- `/archon <message>` always opens a new thread. To go on in a thread, mention the bot in it.
- To start a workflow, say so: `@archon run the review workflow on this branch`.
- Send files with your message: up to five of 10 MB each, such as images, PDFs, text and code. Say in the same message what to do with them. A run started from it gets [its own copies](/reference/workflow-language/#require-a-message). When Archon cannot read a file, it says why in the thread and does nothing else with the message. It does not see files of earlier messages in the thread.
- Runs started in one thread share one worktree. The thread stays free while a run works.

A run posts its progress in the thread, asks its questions with buttons, and ends with its result. The message that started it gets a mark for running, done or failed. **Only the person who started a run, or an admin, can answer or cancel it.** People who write to the bot start as members; see [security](/reference/security/) to make someone an admin.

To post every question of the install in one channel, also for runs that did not start in Slack:

```yaml
# ~/.archon/config.yaml
attentionNotices:
  - platform: slack
    destination: C0123456789      # a channel the bot is in, or <channel>:<thread_ts>
```

A chat answer arrives as a whole by default. `SLACK_STREAMING_MODE=stream` posts it as it is written, in more messages.

## It does not work

1. `curl http://localhost:3090/api/health` names Slack when the plugin is connected.
2. `archon plugin list` shows whether it is installed. A release binary without the plugin logs `chat.bundled_adapter_retired` at startup.
3. Both tokens must be set for the server, not only in your shell. With one missing, the plugin stops and is not tried again until you restart.
4. **No answer in a channel:** invite the bot there, and mention it. Is your id in `SLACK_ALLOWED_USER_IDS`? Others are ignored without a word.
5. **`missing_scope`, or Archon may not read files:** add the scope that is named, and install the app again.
6. **Buttons do nothing:** turn on Interactivity.
7. **"May not act on this run":** you are not its starter. Ask that person, or an admin.
