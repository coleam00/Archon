---
title: Capacity
description: Read this when too much or too little runs at once, or a start waits for room.
category: reference
area: workflows
audience: [user, operator]
sidebar:
  order: 10
---

Three limits decide how much runs at once: one on whole runs, one on a named resource, and one on requests to an agent. By default there is no limit on runs or agents, and a resource takes one run at a time.

```yaml
# ~/.archon/config.yaml: only this file sets them
concurrency:
  runs: 6                 # run trees on the whole install
  resources: { build: 3 } # runs that hold the resource "build"
  providers: { pi: 1 }    # requests to one agent at the same time
```

A change applies to the next start. Lowering a number never stops anything that runs. A value that is not a positive whole number refuses new work and names the key.

| Limit | Use it for | Counts | When it is full |
|---|---|---|---|
| `runs` | what the machine can carry | A run together with its child runs, as one | New starts queue |
| `resources.<name>` | one stage or shared thing, such as a merge queue | Runs of workflows and rules that name the resource | New starts queue, or are skipped if their rule says so |
| `providers.<id>` | a local model on one GPU, or an account with a hard limit | One request of a node, or one chat turn | The node waits inside its run |

A workflow names its resource with `resource:`, and a rule can name one too. A number in the config wins over the capacity they ask for.

## See what holds it

```bash
archon capacity list          # each resource: its limit, who holds it, which paused runs go next, and the queue
                              # in the order it is admitted, with why a start goes ahead;
                              # then who holds a provider slot
archon workflow status --all  # live runs, and nodes that wait for a slot
```

## Too little runs

- **A paused run keeps its place in `runs`** until it ends, also overnight. Answer it, or end it with `archon workflow cancel` or `archon workflow abandon`.
- **It does not keep its place on a resource.** A run that waits for an answer, a time or an event gives its resource slot back, and takes one again when it continues, ahead of queued starts. If the resource is full when it is ready, it continues within seconds once there is room. The two limits differ on purpose: `runs` protects the machine from runs that all wake together.
- **A run whose process died still counts.** Archon cannot tell it from a slow one. Check that the process is gone, then `archon workflow abandon --run <id>`. That deletes uncommitted files in its worktree.
- **A hold, not a limit, keeps the starts back.** See `archon hold list` and [starts](/guides/starts/).
- **Nothing drains the queue.** Queued starts begin when a run ends, a server or wake job passes, or you raise the number with a command.
- **A resource has capacity 1** because nobody set another number.

Raise a resource:

```bash
archon capacity set --resource build --limit 5
```

After an edit to the file by hand, queued starts wait for the next pass.

A start by hand queues too, unless you pass `--no-queue`.

## Which start goes next

Starts that wait for the same resource go in this order, the oldest first within each group:

1. Starts on an item with priority, its own or from a work order it is part of.
2. Starts on an item that has already run on this resource, such as a repair of a change that was built there.
3. All others. An item that ended and was ordered again counts as new.

There is nothing to set, and no start takes a slot that is held. New work waits longer while work underway keeps coming. With `runs` set, the same groups order the starts of one host across its resources.

## Too much runs

Set `runs`. Without it, a rule on a busy repository can start as many runs as it has events. Then set `resources` for the stage that must not run twice at once.

Chat has its own limit, `concurrency.maxConversations` or `MAX_CONCURRENT_CONVERSATIONS`, default 10.

## Several machines on one database

Machines that share a PostgreSQL database share every limit. Each needs its own host name; in Compose, set `hostname:` on the service, or a recreated container counts as a new machine.

A provider slot is freed when its process on the same machine is gone. Archon cannot check another machine. Make sure that process is gone, then:

```bash
archon capacity list                                # shows the attempt id and its owner
archon capacity release --attempt <attempt-id>
```

Over HTTP, call `GET /api/capacity/list`, then `POST /api/capacity/release` with `{"attempt": "<attempt-id>"}`. A chat agent has both as tools. Anyone can list; releasing needs an admin. "This host" in the list is the host of the process that answers: over HTTP and chat, the server.

`runs` and `providers` need `store: database`. With `store: files` they stop Archon at startup.
