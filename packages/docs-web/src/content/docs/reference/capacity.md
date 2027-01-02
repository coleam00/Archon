---
title: Capacity
description: Read this when too much or too little runs at once, or a start waits for room.
category: reference
area: workflows
audience: [user, operator]
sidebar:
  order: 10
---

Four limits decide how much goes on at once: on whole runs, on the runs of a named resource, on the items in work on it, and on requests to an agent. By default a resource takes one run at a time, and the others have no limit.

```yaml
# ~/.archon/config.yaml: only this file sets them
concurrency:
  runs: 6                 # run trees on the whole install
  resources: { build: 3 } # runs that hold the resource "build"
  items: { build: 20 }    # items begun on "build" and not finished
  providers: { pi: 1 }    # requests to one agent at the same time
```

A change applies to the next start. Lowering a number never stops anything that runs. A value that is not a positive whole number refuses new work and names the key.

| Limit | Use it for | Counts | When it is full |
|---|---|---|---|
| `runs` | what the machine can carry | A run together with its child runs, as one | New starts queue |
| `resources.<name>` | one stage or shared thing, such as a merge queue | Runs of workflows and rules that name the resource | New starts queue, or are skipped if their rule says so |
| `items.<name>` | unfinished work that piles up behind a slow stage, such as open pull requests | Items in work on the resource ([below](#limit-the-items-in-work)) | New items queue; work underway goes on |
| `providers.<id>` | a local model on one GPU, or an account with a hard limit | One request of a node, or one chat turn | The node waits inside its run |

A workflow names its resource with `resource:`, and a rule can name one too. A number in the config wins over the capacity they ask for.

## See what holds it

```bash
archon capacity list          # each resource: its limit, who holds it, which paused runs go next, and the queue
                              # in the order it is admitted, with why a start goes ahead, and the items in work;
                              # then who holds a provider slot
archon workflow status --all  # live runs, and nodes that wait for a slot
```

## Too little runs

- **A paused run keeps its place in `runs`** until it ends, also overnight. Answer it, or end it with `archon workflow cancel` or `archon workflow abandon`.
- **It does not keep its place on a resource.** A run that waits for an answer, a time or an event gives its resource slot back, and takes one again when it continues, ahead of queued starts. If the resource is full when it is ready, it continues within seconds once there is room. The two limits differ on purpose: `runs` protects the machine from runs that all wake together.
- **A run whose process died still counts.** Archon cannot tell it from a slow one. Check that the process is gone, then `archon workflow abandon --run <id>`. That deletes uncommitted files in its worktree.
- **The items limit is full.** See [below](#limit-the-items-in-work).
- **A hold, not a limit, keeps the starts back.** See `archon hold list` and [starts](/guides/starts/).
- **Nothing drains the queue.** Queued starts begin when a run ends, a server or wake job passes, or you raise the number with a command.
- **A resource has capacity 1** because nobody set another number.

Raise a resource:

```bash
archon capacity set --resource build --limit 5
```

After an edit to the file by hand, queued starts wait for the next pass.

A start by hand queues too, unless you pass `--no-queue`.

## Limit the items in work

`resources` limits how many runs hold a resource. It does not limit how many items were begun there and are not finished, and every open change can conflict with every other. Set that number on the resource where an item begins:

```bash
archon capacity set --resource build --items 20
archon capacity list --resource build       # how many are in work, and which
archon capacity set --resource build --clear-items
```

At that number no new item begins on the resource. Items already begun there go on: their repairs start, and so do runs that are on no item or only observe one. An item with priority begins anyway, and then counts. Lowering the number stops nothing.

An item counts from its first run on the resource until it ends, or until its pull request has merged and no run of it is left there. A newer pull request on it makes it count again. It does not count while it rests:

- A hold keeps it, or its project.
- It waits for a person: an open question, a run you paused, or a run nothing can continue.
- It stopped or failed. It counts again once a repair is queued or runs.
- Other items are part of it. They count themselves.

An item that waits for an event, such as its checks, still counts. When resting items come back, more items than the number can be in work.

A new item that waits shows `waits for the items limit` with the number, in `archon workflow get`, `archon item list` and the console; `archon start inspect` and `archon trigger list` give the number too. When its rule says `overlap: skip`, it waits in the queue only if nothing else holds it: one whose slot is also taken is skipped. To make room, finish, hold or end an item that `capacity list` names. An item that rests with nothing recorded counts until you do: `archon item end`. When a run's end brings the count below the number, the next item starts at once. After a hold, `archon item end` or a merge recorded by hand, the next server or wake pass does.

## Which start goes next

Starts that wait for the same resource go in this order:

1. Starts on an item with priority, in the order of the priority list.
2. Starts on an item that has already run on this resource, such as a repair of a change that was built there.
3. All others. An item that ended, or whose pull request merged, and was ordered again counts as new.

Starts of one item or one work order, and those in groups 2 and 3, go oldest first. No start takes a slot that is held. New work waits longer while work underway keeps coming. With `runs` set, the same order holds for the starts of one host across its resources.

The priority list is one list for all projects. You set its order:

```bash
archon item priority-set --project my-app --item issue-42                     # at the end
archon item priority-set --project my-app --item issue-41 --before issue-42   # in front of issue-42
archon item priority-list
```

- To go before an item of another project, add `--before-project <project>`.
- An item that is part of a work order takes the order's place, or its own when that is earlier. `priority-list` shows it there when it has priority itself.
- `--before` a part of a work order puts the item in front of the place the part takes, which can be that of the whole order.
- Without `--before`, an item that is on the list stays where it is. To move it to the end, use `archon item priority-withdraw`, then set it again.
- `priority-list` leaves out finished items. A work order that you ended stays listed while a part of it is open. Finished items keep their place, for when they are opened again.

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

`runs`, `items` and `providers` need `store: database`. With `store: files` they stop Archon at startup.
