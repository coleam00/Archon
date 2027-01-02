---
title: Start work from GitHub or a webhook
description: Read this when a label, issue, pull request, check, webhook or polled system should start work.
category: guides
area: workflows
audience: [user, operator]
status: current
sidebar:
  order: 23
---

An event source brings events from outside into Archon, and an event binding, the file of one rule, says which workflow an event starts. Archon carries two kinds of source: GitHub, and any sender of [Standard Webhooks](https://www.standardwebhooks.com/). A source can poll GitHub, which needs no public address, and receive webhooks.

If a pack declares its event rules, write no files: [register the pack](/guides/triggers/#register-a-packs-rules).

## Start work when someone adds a label

Two files: the source, and the binding. The source polls GitHub every 60 seconds:

```json
{
  "version": 1,
  "sourceInstanceId": "github",
  "module": "archon:github",
  "observe": { "everySeconds": 60 },
  "config": { "version": 1, "host": "github.com" }
}
```

The binding starts `take-issue` when Alice or Bob adds the label `archon` to an issue:

```json
{
  "version": 1,
  "sourceInstanceId": "github",
  "binding": {
    "bindingId": "widgets-intake",
    "hostId": "alice-macbook",
    "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a",
    "resource": "github:acme/widgets:intake",
    "overlap": "queue",
    "launch": {
      "cwd": "/Users/alice/Projects/widgets",
      "workflowName": "take-issue",
      "inputs": {},
      "isolation": { "kind": "default" }
    },
    "selector": {
      "kind": "label.changed",
      "actions": ["added"],
      "repository": { "host": "github.com", "path": "acme/widgets" },
      "predicates": [
        { "field": "label.name", "equals": "archon" },
        { "field": "subject.kind", "equals": "issue" }
      ]
    },
    "inputMapping": { "issue": { "source": "field", "field": "subject.number" } },
    "item": { "field": "subject.number", "prefix": "issue-" }
  },
  "settings": { "labellers": ["alice", "bob"] }
}
```

```bash
archon event source add github-source.json
archon event add widgets-intake.json
archon event list          # what each binding starts, its last read, and which watcher runs
archon trigger check
```

`hostId` and `runAsUserId` come from `archon trigger whoami`, and the other launch fields are as in [any rule](/guides/triggers/#write-a-rule).

- `selector` picks the events. Without the `subject.kind` line, the binding also starts on pull requests with the label.
- `inputMapping` fills inputs from the event. The workflow must declare each one.
- `item` puts the run on the item `issue-<number>`, so all work on one issue is together.
- `labellers` limits who can start work with a label. Without it, anyone who may label in the repository can. It does nothing for rules on other events.

Polling runs inside a watcher, which is the same process as a [waker](/guides/starts/#who-starts-the-work): `archon serve`, or the job that `archon workflow wake schedule install` installs. It reads GitHub with `GH_TOKEN` or `GITHUB_TOKEN`, then the login of `gh`, then the install's [GitHub App](/adapters/github-app-setup/#what-works-without-a-gh-login) if `gh` has no login for the host. Polls spend that credential's rate limit, which your other GitHub calls share. If you poll many labels, use a longer interval; 15 seconds is the shortest.

### What a poll starts, and what it does not

- Labels and issues that were already there when a binding is first read start nothing. Add the label after the first read. The same applies after you change a binding's id, repository or label.
- Each time someone adds the label counts once. To start again, remove and add it.
- A label added and removed, or an issue opened and closed, between two reads is never seen.
- Closed issues and pull requests are not read.

## Receive GitHub webhooks

Webhooks are faster than polling. The [webhook address](/deployment/public-url/#the-webhook-address) of the watcher opens one narrow path and only makes a poll happen at once. Prefer it when the events you need are in the first four rows [below](#which-events-need-a-webhook). `archon serve` takes every event, but puts the server on the internet.

1. For `archon serve`, give the server a [public address](/deployment/public-url/#1-add-a-login-first). For the webhook address, do step 2 and go on there.
2. Put a secret in `~/.archon/.env`, for example as `WEBHOOK_SECRET`. Save `{ "version": 1, "host": "github.com", "webhookSecretEnv": "WEBHOOK_SECRET" }` as `github-config.json` and run `archon event source set github --config github-config.json`.
3. Restart `archon serve`.
4. In the repository's webhook settings on GitHub, use the URL `https://<your-host>/webhooks/sources/<sourceInstanceId>`, the content type `application/json` and the same secret.

**On a public repository, a rule on opened issues, opened pull requests or comments lets anyone spend your money.** Start on a label instead. For comments, add a predicate on `comment.author.login` with the logins you trust, spelled exactly as GitHub shows them.

This binding starts a review when a pull request is opened against `main`, whoever opens it:

```json
{
  "version": 1,
  "sourceInstanceId": "github",
  "binding": {
    "bindingId": "widgets-review",
    "hostId": "build-host-1",
    "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a",
    "resource": "github:acme/widgets:review",
    "overlap": "queue",
    "launch": {
      "cwd": "/srv/archon/widgets",
      "workflowName": "review-pull-request",
      "inputs": { "repository": "acme/widgets" },
      "isolation": { "kind": "default" }
    },
    "selector": {
      "kind": "pr.lifecycle",
      "actions": ["opened"],
      "repository": { "host": "github.com", "path": "acme/widgets" },
      "predicates": [{ "field": "pr.base.branch", "equals": "main" }]
    },
    "inputMapping": { "pull_request": { "source": "field", "field": "subject.number" } },
    "item": { "field": "subject.number", "prefix": "pr-" },
    "checkout": "pr-head"
  }
}
```

`"checkout": "pr-head"` lets the run work on the contributor's commit, in a worktree that is on no branch. It is not a sandbox: the contributor's code runs with whatever the run can reach. `archon workflow restart` refuses such a run, because it cannot read the head again. A new event starts one.

### Which events need a webhook

| Event | A poll can start it | The webhook address takes it | A webhook to `archon serve` alone can start it |
|---|---|---|---|
| A label is added (`label.changed`, `added`) | Yes | Yes | No |
| An issue is opened (`issue.lifecycle`, `opened`) | Yes | Yes | No |
| An item waits for a commit's or branch's checks (`checks.settled`, `branch.checks.settled`, `check.changed` with `wake`) | Yes | Yes | No |
| An item waits for a review (`review.changed` with `wake`) | Yes | Yes | No |
| Everything else: comments, pull requests opened, pushed to or closed, removed labels, reviews and checks no item waits for | No | No | Yes |

Archon decides the first four by reading GitHub, so a source that receives webhooks and has such a binding must poll too, or that binding does not load. A slow poll is enough, and it also finds what a lost delivery missed:

```bash
archon event source set github --every 180
```

GitHub does not send a failed delivery again. For the events in the last row, look at the webhook's recent deliveries on GitHub and redeliver by hand.

For the bindings that wake an item, see [items and stages](/guides/items-and-stages/#wait-for-something-outside).

## Receive any signed webhook

A sender that follows Standard Webhooks signs each message with a shared secret. Put the secret (`whsec_` and base64) in `~/.archon/.env`, and name the variable in the source:

```json
{
  "version": 1,
  "sourceInstanceId": "mail",
  "module": "archon:standard-webhooks",
  "config": { "version": 1, "signingSecretEnv": "MAIL_SIGNING_SECRET" }
}
```

The binding drafts replies to support mail:

```json
{
  "version": 1,
  "sourceInstanceId": "mail",
  "binding": {
    "bindingId": "draft-reply",
    "hostId": "support-host",
    "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a",
    "resource": "support-draft",
    "overlap": "queue",
    "launch": {
      "cwd": "/srv/archon/support",
      "workflowName": "support-draft",
      "inputs": {},
      "isolation": { "kind": "in-place" }
    },
    "inputMapping": { "customer": "/from", "text": "/text" },
    "item": { "field": "customer", "prefix": "mail-" }
  }
}
```

Add both with `event source add` and `event add`, restart the server, and send to `https://<your-host>/webhooks/sources/mail`. `inputMapping` holds JSON Pointers into the body. Every valid message starts every binding of the source, so have the sender send only the events you want.

`item` is optional. It puts all messages of one customer on one item, such as `mail-anna@example.com`, with one run per message. `field` names an input of `inputMapping`. `prefix` is required; choose one that no other rule's keys start with. `Anna@` and `anna@` are two items.

**The key only picks the item. It does not prove who wrote the message, so never let it decide what you disclose or send.**

**A message that lacks a mapped field starts nothing, and the sender still gets 200.** The same goes for an `item` value that is empty, too long, has spaces, or is not text or a number. Attention lists it: see [messages that do not fit](#when-a-message-does-not-fit-its-binding).

- The three headers `webhook-id`, `webhook-timestamp` and `webhook-signature` are required, with a `v1` signature.
- The timestamp must be within 300 seconds of now.
- A repeat with the same `webhook-id` and the same bytes starts nothing new. The same id with other bytes gets 409.
- A body may be 32 MiB at most.

## When a message does not fit its binding

A message can lack a field that a binding maps, or hold a value its `item` cannot use. `archon workflow attention` shows a `refused_start` in the project of the binding's `launch.cwd`. A GitHub event that a binding matches but cannot map shows the same way; if its item was mapped, it shows on that item instead.

Messages that one binding refused for the same fault are one entry. It names the binding, its workflow, the field, how many messages there are, and when the first and last came.

A binding whose `runAsUserId` this install does not know refuses its messages the same way, and the other bindings start. Until you correct the user, which the entry names, the command below starts nothing.

To start the messages:

1. Fix the binding. The running watcher uses it on its next pass, and the command below uses it at once. If it says `overlap: skip`, change that to `queue` first, or the messages that find no free slot are gone for good.
2. Run the command the entry prints:

```bash
archon start retry --start <start-id> --same-fault
```

It takes every message in the entry up to the one it names, maps each with the binding as it is now, and starts each once. It needs neither the sender nor the signing secret, however old the messages are. Without `--same-fault`, it starts only the message it names.

It prints how many started and why the others did not, and exits with 1 if any did not:

- **The message still does not fit.** It stays in attention with its current reason, under a new start id, so take the next command from attention.
- **The message fits, but its start was refused**. The message has left the entry, and attention shows each refused start by itself. If the cause is:
  - **Outside the rule**: fix it, for example by adding the missing workflow or restoring the remote. Then run the command that the output names for each start: `archon start retry --start <its-new-start>`.
  - **In the rule**: that command does not help, because it [repeats the start as it was recorded](/guides/starts/#retry-a-refused-start), without your later edits to the rule. Start the right workflow by hand with the inputs that `archon start inspect <its-new-start>` shows, or have the sender send it as a new message with a new `webhook-id`.

  If you no longer have the output, `archon trigger list --limit 1000` prints these starts with their `retry` command.
- **The start did not begin**, because a fault stopped its preparation. Do not start it again. Run the `archon trigger drain` command that the output names.
- **The start was skipped**, because the binding says `overlap: skip` and its resource was full. Neither attention nor the same message sent again brings it back. Start it by hand or have it sent as a new message, as above.

A message that its sender sends again after the fix, with the same `webhook-id` and body, starts too. The command and a resend together start a message once.

### What Archon keeps of a refused message

Archon keeps the body and the headers that its source needs to map it again, for Standard Webhooks `webhook-id`. It keeps a message only after its signature was verified, and never keeps the signature.

- The content stays in Archon's database until, for every binding that refused the message, the message fits and Archon has recorded its start, or you have withdrawn it. Then it is deleted, also when that start is then refused or skipped: the start keeps the inputs that the binding mapped.
- A database backup made in the meantime contains it.
- Attention, logs and `archon start inspect` do not show it.
- The record of the delivery stays.

Archon keeps nothing of these, and their entry says so:

- A message refused before you updated to a version that keeps them. Have the sender send it again.
- A GitHub delivery. Redeliver it from the webhook's recent deliveries.
- A message to a [source plugin](/contributing/writing-a-source-plugin/) that cannot map it again.

For the ids to send again, run `archon trigger list --limit 1000` and read `refusal.route`. It prints the latest receipts of all sources, 50 without `--limit` and 1000 at most, so an older message can be missing. A refused label add does not come back: remove the label, add it again, and then close the entry.

### Close the entry without starting anything

Run the command the entry prints:

```bash
archon start withdraw --start <start-id> --same-fault
```

This withdraws every message in the entry up to the one it names. They start nothing, also when they are sent again, and what was kept of them is deleted. A later message with the same fault opens the entry again.

- Neither a later message that fits nor removing the binding clears the entry.
- Messages refused before Archon recorded the fault are only in `archon trigger list`. So is an event whose [wait](/guides/items-and-stages/#wait-for-something-outside) Archon could not look up, when it names no item.

## Poll a system that cannot send webhooks

Run a script from any scheduler. It lists recent items and fires a rule for each, with an id that makes repeats harmless. This is the workflow, in a registered project:

```yaml
name: process-order
description: Record an order reported by a poll script.
mutates_checkout: false
inputs:
  order_id: { required: true }
nodes:
  - id: record
    bash: printf '%s\n' "$INPUTS_ORDER_ID" > "$ARTIFACTS_DIR/order.txt"
```

The rule has no `schedule`, so only a fire starts it. Save it as `/srv/archon/polled-orders.json`:

```json
{
  "version": 1,
  "sourceInstanceId": "polled-orders",
  "binding": {
    "bindingId": "polled-orders",
    "bindingRevision": null,
    "hostId": "orders-host",
    "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a",
    "resource": "orders",
    "overlap": "queue",
    "launch": {
      "cwd": "/srv/archon/orders",
      "workflowName": "process-order",
      "inputs": {},
      "isolation": { "kind": "in-place" }
    }
  }
}
```

The script needs `curl` and `jq`. Here `$ORDERS_URL` returns a list of objects with an `id` and a `version`:

```bash
#!/bin/sh
set -eu
poll_dir=$(mktemp -d)
trap 'rm -rf "$poll_dir"' EXIT HUP INT TERM
curl --fail --silent --show-error "$ORDERS_URL" > "$poll_dir/response.json"
jq -c '.[]' "$poll_dir/response.json" > "$poll_dir/items.jsonl"
failed=0
while IFS= read -r item; do
  delivery_id=$(printf '%s' "$item" | jq -er '[.id, .version] | @base64')
  printf '%s' "$item" | jq -cS '{order_id: .id}' > "$poll_dir/inputs.json"
  /opt/archon/bin/archon trigger fire --binding /srv/archon/polled-orders.json \
    --delivery-id "$delivery_id" --inputs "$poll_dir/inputs.json" || failed=1
done < "$poll_dir/items.jsonl"
exit "$failed"
```

One failed order does not stop the next; the script then exits 1. An order whose start was refused, or whose run failed or was cancelled, fails on every tick until a [retry, restart or resume](/guides/triggers/#fire-a-delivery-again) of it runs without failing. An order whose start you withdrew, or that you started under another delivery id, keeps failing under its own id until the system stops listing it or the script leaves it out.

Use absolute paths, and give the scheduled job `ARCHON_HOME` and a `PATH` that holds the tools your workflows run. Let the list reach far enough back to cover time the machine was off.

## Take in files that someone uploads

A file can be there before it is complete. Two checks belong together:

1. **Is the upload over?** Best, the sender writes under another name and renames the file at the end, or adds an empty `<name>.done`. If you cannot ask for that, take only files that nothing has changed for a while, as below.
2. **Is everything in it?** An upload that broke off also stands still. Check what must be there, such as a last line, a row count or every day of the week, and refuse the file when it is not.

```yaml
name: take-uploads
description: List the uploaded files that nothing has changed for ten minutes
returns: files
nodes:
  - id: files
    bash: |
      set -euo pipefail   # a missing folder must fail, not list another one
      cd /srv/uploads
      echo "still arriving: $(find . -name '*.csv' -mmin -11 | wc -l)" >&2
      find . -name '*.csv' -mmin +10 | jq -R -s -c 'split("\n") | map(select(length > 0))'
```

Run it from a [timer](/guides/triggers/#write-a-rule), so that a file that comes late is found by the next run. Move each file away when it is done, or remember it in a [state document](/reference/state/).

## Change what is registered

```bash
archon event set widgets-intake --label triage --labellers alice
archon event source set github --every 120
archon event remove widgets-intake
```

- Use `event set` for the label and the labellers. A pack update keeps them. If you edit `binding` inside a pack's file instead, that binding no longer gets the pack's changes.
- Running watchers pick up a change on their next pass. A changed `.env`, or new code of a source plugin, needs a [restart of the watcher](/guides/starts/#who-starts-the-work).
- A file that does not load stops only itself, and so does a binding whose `runAsUserId` this install does not know. `archon event list` and `archon trigger check` name the file and the fix.

## Event text is untrusted

A signature proves who sent an event, not that its text is safe. Titles, comments and mails reach your prompts and scripts as data that a stranger may have written. Map only the fields you need, and never a secret: inputs stay in the start's record. Your binding chooses the workflow, the folder and the user, never the sender.

**The first agent that reads a stranger's message has no shell, no network and no login.** On Claude, set [`allowed_tools: []`](/guides/agent-nodes/#limit-the-tools) and no `mcp`, `skills`, `plugins` or `tools`. Do not use Codex there: its nodes always have network access. [Ask a person](/guides/asks/) before anything is sent.

To read events from another system, [write a source plugin](/contributing/writing-a-source-plugin/).
