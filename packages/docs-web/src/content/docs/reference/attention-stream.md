---
title: The attention stream
description: Read this when you write a program that keeps its own copy of the attention list.
category: reference
area: workflows
audience: [developer, operator]
status: current
sidebar:
  order: 7
---

Attention is the list of everything on an install that needs someone. A program can poll it, or follow it as a stream. This page is the contract of both. To work the list yourself, [watching runs](/getting-started/operate/) is enough.

## Choose how to read

| You write | Use | Over HTTP |
|---|---|---|
| An agent that works entries in turn | `archon workflow attention --wait --json` | `POST /api/attention/feed` |
| A display that someone reads | `archon workflow attention --watch` | `GET /api/runs/attention/stream?level=quiet` |
| A mirror that must not miss a change | `archon workflow attention --watch --protocol --json` | `GET /api/runs/attention/stream` |
| A one-time read | `archon workflow attention --json` | `GET /api/runs/attention` |

On the CLI, add `--all` for the whole install or `--project` for one project, and `--label k=v` to filter. HTTP reads the whole install unless you pass `project`.

Without `--json`, `--watch` prints [one line of text for each change](/getting-started/operate/#stream-the-queue). That text is for reading, and its wording can change. A program reads the JSON.

## Poll with a cursor

```bash
archon workflow attention --wait --all --json                                  # what is open now
archon workflow attention --wait --all --json --after <cursor> --timeout 240   # wait for a change
```

- The reply has `items` (what changed), `open` (every open ref) and `cursor` (for the next call).
- A ref you hold that is not in `open` is closed. Drop it.
- 240 seconds is the longest wait, and the default. When nothing changed in that time, the wait ends without changes and the cursor stays good.
- Keep only the last cursor. It does not expire, and a new process can go on from it. At worst you get an entry again.

This also lists `no_waker` and the other entries that no run event announces, which the stream does not. If you do not need every change in between, choose it over the stream.

## Follow the full protocol

`--watch --protocol --json` writes one JSON object per line. First come the open entries, each with `snapshot: true`, then `ready`. From then on, every change.

| `type` | Written when |
|---|---|
| `attention` | An entry opened or changed. `item` holds all of it |
| `resolved` | An entry closed. `reason` is `answered`, `withdrawn`, `replaced` or `no_longer_listed` |
| `unmatched` | A label changed, and the entry no longer fits your `--label` |
| `terminal` | A run ended, with `status`, `outcome` and `cause` |
| `resumed` | A failed or paused run goes on |
| `owner_lost` | The process of a run is gone. `cause` says why the run is stuck and `moves` what can be done now. `stopRequested` is there when the run was asked to stop |
| `notice` | A workflow reported something it did |
| `ready` | The entries that were open at the start are complete |
| `bookmark` | 30 seconds passed without another line, and everything up to `cursor` was read |
| `degraded` | Something could not be read. `reason` is `run_unreadable` (one run, and you may have missed a change) or `not_reading` (nothing, for about 40 seconds) |
| `reading` | After `not_reading`: the stream reads again, and everything up to `cursor` was sent |
| `error` | The cursor is not usable. Always the last line |

Every line also has `needs`: `answer`, `look` or `nothing`.

### Keep a correct copy

1. **Key by `item.ref`.** On each `attention` line, replace what you hold under that ref. On `resolved` and `unmatched`, remove the ref they name. A ref is opaque: do not take it apart.
2. **Expect repeats.** Delivery is at least once. Never skip an `attention` line because you know its ref and `revision`. `revision` counts label changes only, and other fields can change while it stays the same. One field changes without a new line: `item.facts`, [what is beside a stop](/guides/failure-and-resume/#what-is-beside-a-stop). A failure that joins later sends its own line, not the earlier ones again. Read the entry by its ref to see it as it is now.
3. **Do not act twice.** Remember which questions you worked by `ref` and `revision`. For `terminal` and `resumed`, remember `runId` and `cursor`.
4. **Treat the entries before `ready` as the full set**, unless a `degraded` line with the reason `run_unreadable` came with them. An entry you held that is not among them is closed.

### Reconnect

Save a cursor only from a `bookmark` or `reading` line you have handled. One event can produce two lines with the same cursor, so a cursor from the first of them would skip the second.

```bash
archon workflow attention --watch --protocol --all --json --after <cursor>
```

You get the open entries, `ready`, and then the changes after the cursor. If the last line is an `error`, start again without `--after`. `owner_lost` is not repeated after a reconnect. An `owner_elsewhere` entry is: it is an `attention` line like any other entry, and is among the open entries while it is open.

### Notice when it is stuck

Every level tells you, also the plain `--watch`:

- `degraded` with the reason `not_reading` comes 30 to 40 seconds after the last completed read, whether the reads fail or hang. It comes once.
- `reading` follows when the stream has caught up. Everything up to its `cursor` was sent, and later changes follow as usual, also some that happened during the outage. Nothing is lost and you need not reconnect.
- `degraded` with the reason `run_unreadable` means there may be gaps. The operator log names the run that could not be read. Fix it, then reconnect from a cursor before the gap.

To find out why it is `not_reading`, read the log. For HTTP that is the server's. The CLI writes its log to stderr, but not with `--json`: start the same watch without `--json` and give it a minute.

- When reads fail, the log has the store's error.
- When it has `workflow.attention_watch_not_reading` and no read error, the reads hang. Check whether the database is locked or unreachable.

So while a watch runs, its silence means that nothing in its scope needs you, except for what the stream never shows, such as `no_waker`. A watch that ended says nothing: start it again.

A CLI watch ends by itself a few seconds after the program that reads it is gone. On Windows it notices only when it writes its next line.

## Over HTTP

`GET /api/runs/attention/stream` sends the same lines as server-sent events. Each event's id is its cursor, so a client that sends `Last-Event-ID` goes on where it was.

`level` chooses how much you get:

| `level` | Same as |
|---|---|
| `quiet` | `--watch` |
| `notices` | `--watch --notices` |
| `protocol` (default) | `--watch --protocol` |

## Act on an entry

```bash
archon workflow claim --ref <ref> --as <name> --json
archon workflow answer --ref <ref> --choose <option> --text <why> --as <name> --json
```

Over HTTP these are `POST /api/attention/claim` and `POST /api/attention/answer`. A ref names one question at one moment, so an answer to one that has closed is refused. That is safe to ignore: the closing line is on its way.

Only entries of the kind `ask` take an answer. [What an entry means](/getting-started/operate/#what-an-entry-means) lists the kinds. A release can add one: show a kind you do not know, do not drop it.

An `unmet_hold` entry has the held `item`, the `hold`, what it waits for in `until`, and `why` that needs someone. `cause.kind` is one of:

- `item_ended`: `cause.item` ended without landing. Start work on it again.
- `pull_request_closed`: reopen the pull request.
- `pull_request_unreadable`: repair the access or the URL. `cause.item` is the item whose recorded change cannot be read, or `null` when the hold names the pull request itself.
- `waits_on_each_other`: end one of the waits.

Withdrawing the hold by `hold.setId` starts the held work. The entry closes by itself when the wait can end again.

A run that has several sub-runs asking has one entry per sub-run. `item.run.fanOut.parentRunId` groups them. Read `item.run` as optional: a question that a completed run left on its item has none.
