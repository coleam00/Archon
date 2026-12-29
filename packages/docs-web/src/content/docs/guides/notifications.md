---
title: Notifications
description: Read this when you want to hear about questions and results in a browser, a chat channel or on the issue.
category: guides
area: server
audience: [user, operator]
status: current
sidebar:
  order: 6
---

Archon can tell you that a run needs you in a browser, in a chat channel, or on the issue or pull request. The first two need `archon serve`.

## In a browser

1. Open the console over HTTPS, or on `localhost`. On an iPhone or iPad, first add it to the home screen.
2. Sign in. Browser messages need a user, from the console's own login or from the proxy in front of it.
3. In **Settings**, **Alerts**, turn on **Also notify this browser when the console is closed**.

You get a message when a run asks a question or a tool call stalls, and one more when a run that asked has finished. It names the workflow, not the question.

Questions already open are not sent. Archon signs the messages with `web-push-vapid.json` in its home folder. If that file is lost, every browser must subscribe again. `archon home backup` includes it.

## In a chat channel

You need a chat plugin that can post notices, such as [Slack](/adapters/slack/). Add the route to `~/.archon/config.yaml`, then restart the server:

```yaml
attentionNotices:
  - platform: slack
    destination: C0123456789
```

A route in a project's `.archon/config.yaml` has no effect. `destination` is what the plugin expects, for Slack a channel id.

- Each question gives one message, with its options. You can answer it there. A run that asked gives one more message when it ends.
- Questions that were open before the route was added are not sent.
- A run that was started from a chat thread asks in that thread, not here.
- You act in chat as the Archon user that your chat account is linked to. Only the user who started the run, or an admin, may answer. `archon user link <user-id> slack:<slack-user-id>` links an account.

If nothing arrives, look at `/api/health`: a route that cannot work is shown there as `misconfigured`.

## On the issue or pull request

Archon can keep one status comment on the issue an [item](/guides/items-and-stages/) is about, and add a new comment for each question, ruling and result. Turn it on in `~/.archon/config.yaml`, not in the project:

```yaml
itemTracker:
  includeUsage: false        # true adds cost and tokens
  projects:
    - project: acme/widgets  # the project's key, from archon project list
      repo: { host: github.com, path: acme/widgets }
      keys:
        - { prefix: 'issue-', kind: issue }
        - { prefix: 'pr-', kind: pr }
```

Now item `issue-42` is issue 42. An item whose key matches no prefix gets no comments.

**The text of questions, asks and rulings is posted as it is.** Everyone who can read the issue can read it. Local paths, logs, prompts and error text are not posted.

- A reply on the issue is not read. Each question's comment has the command that answers it.
- Things that happened before you turned it on are not posted.
- No server is needed. The server and the commands that start or end runs bring the comments up to date, and so does `archon tracker sync`, which also says what is wrong with the setup.
- `archon tracker release` frees a pass that another machine still holds. First confirm that the process there is gone. Otherwise both may post.

## Notices from your own workflows

A workflow can say what it did in one line, for whoever watches. Call this inside a node:

```bash
archon workflow notice "Merged pull request 7" --label kind=merged
```

A notice is one line of up to 300 characters, with up to 16 labels. A run can send 50. Read them back as a summary of the day:

```bash
archon workflow attention --notices --since 24h --all
```
