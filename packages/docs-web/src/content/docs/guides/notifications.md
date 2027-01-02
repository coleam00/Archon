---
title: Notifications, mail and messages
description: Read this when you want to hear about questions and results in a browser, a chat channel or on the issue, or a workflow must send or receive mail or other messages.
category: guides
area: server
audience: [user, operator]
status: current
sidebar:
  order: 6
---

Archon can tell you that a run needs you in a browser, in a chat channel, on the issue or pull request, or at a web address. The first two need `archon serve`.

## In a browser

1. Open the console over HTTPS, or on `localhost`. On an iPhone or iPad, first add it to the home screen.
2. Sign in. Browser messages need a user, from the console's own login or from the proxy in front of it.
3. In **Settings**, **Alerts**, turn on **Also notify this browser when the console is closed**.

You get a message when a run asks a question or a tool call stalls, and one more when a run that asked has finished. You also get one for each question that [a finished run left](/guides/asks/); a click opens **Needs you**, where you answer it. A message names the workflow, not the question.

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
- A question that [a finished run left](/guides/asks/) is not sent here, only to browsers.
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

**The text of questions, asks and rulings is posted as it is.** Everyone who can read the issue can read it. A file the question names is listed by its path inside the run's artifacts folder, without its content. Other local paths, logs, prompts and error text are not posted.

- A reply on the issue is not read. Each question's comment has the command that answers it.
- Things that happened before you turned it on are not posted.
- No server is needed. The server and the commands that start or end runs bring the comments up to date, and so does `archon tracker sync`, which also says what is wrong with the setup.
- `archon tracker release` frees a pass that another machine still holds. First confirm that the process there is gone. Otherwise both may post.

## At a web address

To wake an agent or service that takes signed webhooks, let a rule start a small workflow that sends one. Save this as `.archon/workflows/notify-webhook.yaml` in the project and commit it:

```yaml
name: notify-webhook
description: Tell another system, in one signed message, that something needs someone
mutates_checkout: false
inputs:
  changes: { required: true }
nodes:
  - id: send
    runtime: bun
    with: { changes: $INPUTS.changes }
    script: |
      import { createHmac } from 'node:crypto';
      import { emit, input } from 'archon:script';
      const id = process.env.WORKFLOW_ID;
      const at = String(Math.floor(Date.now() / 1000));
      const body = JSON.stringify({ type: 'attention.changed', data: { new: JSON.parse(input('changes')).length } });
      const key = Buffer.from(process.env.NOTIFY_SECRET.replace(/^whsec_/, ''), 'base64');
      const signature = createHmac('sha256', key).update(`${id}.${at}.${body}`).digest('base64');
      const reply = await fetch(process.env.NOTIFY_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'webhook-id': id,
          'webhook-timestamp': at,
          'webhook-signature': `v1,${signature}`,
        },
        body,
        redirect: 'manual', // a followed redirect would drop the message
      });
      if (!reply.ok) throw new Error(`The receiver answered ${reply.status}`);
      emit({ sent: true });
```

Put the address and the shared secret in `~/.archon/.env`. The secret is `whsec_` and base64:

```bash
NOTIFY_URL=https://agent.example.com/hooks/archon
NOTIFY_SECRET=whsec_...
```

A container run does not get that file. There, set both as the project's variables.

Then register an [attention rule](/guides/triggers/#when-something-needs-someone) that starts `notify-webhook` and passes what is new in `changes`.

- **The message only says how many entries are new**, not how many are open. The receiver reads the rest with `archon workflow attention` or over [MCP](/guides/mcp-connector/).
- **Each message is a run**, and the rule's `minIntervalSeconds` is the shortest time between two. One rule covers one project.
- A message that the receiver refuses fails the run, and attention lists it. A resume sends it again under the same `webhook-id`, so the receiver can drop a repeat.
- An agent that takes MCP events needs none of this: see [MCP](/guides/mcp-connector/).

## Send and receive messages in a workflow

Archon has no mail step. Use one of these:

| You want | Do this |
|---|---|
| Send something exactly once | A script that calls the mail or chat API and [records that it did](/guides/script-nodes/#act-outside-archon-once) |
| Let an agent send or read messages | An agent node with an [MCP server](/guides/agent-nodes/#connect-mcp-servers) for the mailbox or chat |
| Start a run when a message arrives | A [signed webhook](/guides/event-sources/#receive-any-signed-webhook) from the mail service, or a script that [polls the mailbox](/guides/event-sources/#poll-a-system-that-cannot-send-webhooks) |

- **An agent node cannot promise to send once.** After a dropped connection it starts again, and the model decides whether to call the tool.
- **An MCP server cannot start a run.** Archon talks to it only while its node runs.

This workflow asks by mail and looks for the reply every half hour, for a day:

```yaml
name: ask-by-mail
description: Ask by mail, then look for the reply every half hour
provider: claude
inputs:
  to: { required: true }
  question: { required: true }
nodes:
  - id: ask
    mcp: .archon/mcp/mail.json
    allowed_tools: []
    prompt: |
      Send one mail to $INPUTS.to with the mail tools. Subject: "Question $WORKFLOW_ID".
      Text, unchanged: $INPUTS.question
  - id: reply
    depends_on: [ask]
    loop:
      max_iterations: 49          # now, then every half hour until a day has passed
      until_bash: 'answered=$look.output.answered; [ "$answered" = true ]'
      nodes:
        - id: look
          mcp: .archon/mcp/mail.json
          allowed_tools: []
          prompt: |
            Find a reply from $INPUTS.to to the mail "Question $WORKFLOW_ID" with the mail tools.
            Send nothing. Return its text, or answered: false when there is none.
          output_format:
            type: object
            properties: { answered: { type: boolean }, text: { type: string } }
            required: [answered, text]
            additionalProperties: false
        - id: keep
          depends_on: [look]
          bash: text=$look.output.text; printf '%s' "$text" > "$ARTIFACTS_DIR/reply.txt"
        - id: later
          depends_on: [keep]
          when: "$look.output.answered == false"
          wait: { duration_ms: 1800000 }
  - id: use
    depends_on: [reply]
    bash: cat "$ARTIFACTS_DIR/reply.txt"
```

It needs a [waker](/guides/starts/#who-starts-the-work). The last look comes a day after the question, or a little later. Without a reply by then, the run fails after one more wait. If another program sees the reply, let it [signal the run](/guides/waits/#wait-for-an-event) instead of looking. A message is [untrusted text](/guides/event-sources/#event-text-is-untrusted), and a sender's address can be forged.

## Notices from your own workflows

A workflow can say what it did in one line, for whoever watches. Call this inside a node:

```bash
archon workflow notice "Merged pull request 7" --label kind=merged
```

A notice is one line of up to 300 characters, with up to 16 labels. A run can send 50. Read them back as a summary of the day:

```bash
archon workflow attention --notices --since 24h --all
```
