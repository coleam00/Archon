---
title: Starts, holds and capacity
description: Read this when work should have started and did not, or when you want to limit, hold or withdraw starts.
category: guides
area: workflows
audience: [user, operator]
status: current
sidebar:
  order: 3
---

A start is one piece of work that is owed. Archon records it before anything runs, whether an operator, a timer, a GitHub event, a finished run or [something that needs someone](/guides/triggers/#when-something-needs-someone) asked for it. This page says what a start waits for, how to find out why one has not run, and how to keep work back.

## The words

- A **rule** says "when X happens, start Y on Z". [Rules](/guides/triggers/) hold no state.
- A **start** is one record of owed work. It waits, is prepared, may queue, and is handed to a process. From then on it is a run with its own status. It has one id, printed when it is recorded, and its run has the same id.
- A **hold** keeps starts back until someone withdraws it, or until the item it waits for has landed.
- A **resource** is a named slot. Runs that must not overlap share one.
- A **blocker** is another run that a start waits behind. It is never the start's own run.

A start ends without a run when it is skipped or withdrawn. A refused start did not run and will not run by itself: someone retries or withdraws it, or [later work replaces it](#what-replaces-a-refused-start). **`start_not_prepared` is different:** the start is recorded and is tried again, so do not start the work a second time. The refusal says who tries it, and `retry.command` does it: now, or from `retry.notBefore` on when that is set.

## Why a start has not run

```bash
archon workflow attention --all                      # refused starts, lost owners, hosts nobody drains
archon trigger list                                  # the latest starts and their ids, with refusals and holds
archon start inspect <start-id>                      # one start: its state, its blocker, what to do
archon item get --project <project> --item <key>     # everything started or waiting on one item
```

The start id is `startId` in what `workflow run --json`, `trigger list` and attention print. It stays the same when the start waits under a hold, queues or is prepared again, so `archon workflow get <start-id>` says what it waits for, and later shows the run. In the console, a project's **Runs** page lists the starts that wait, with what each waits for, and the refused ones with the reason.

One event can make several starts, one for each rule it matched. They share a receipt, and each has its own id. Every `archon start` command except `execute` also takes a receipt id; if the receipt made several starts, `retry`, `withdraw` and `recover-preparation` ask which with `--binding <binding-id>`. With a start id you need no binding, and one that did not make that start is refused. A start that Archon recorded before 0.22 may have no id of its own: name it by its receipt.

| What you see | Why | What to do |
|---|---|---|
| Waiting under a hold | An install, project or item hold keeps it | `archon hold list`, then withdraw the hold or allow this work through |
| Queued | The resource is full, another run of the workflow is on the item, or another run has the checkout | Wait, answer or end the blocker, or raise the capacity |
| Pending, left for the installed engine | Archon was updated, and the server that still runs the old version cannot prepare it. The reason names what failed. A queued start goes back to pending for this once its resource has room | [Restart `archon serve`](/getting-started/updating/#update-the-install), or run `archon workflow wake` |
| Pending, prepared again at a time | Its preparation failed without a known reason. The start says what failed, and when it is prepared again | Nothing: [Archon tries it again](#a-start-whose-preparation-failed) |
| Queued for the items limit | As many items are in work on its resource as it allows | It can start once the number in work is below the limit: items end, or come to rest. `archon capacity list` [names them](/reference/capacity/#limit-the-items-in-work) |
| Queued for a usage limit | A run is paused on the same provider credential's limit | Wait for the reset, or switch the default with `archon credential use` |
| Skipped | The rule says `overlap: skip` and something was in its way | It is gone. Fire the rule again, or use `queue` |
| Refused | Its workflow, inputs, checkout, credential or start limit did not allow it | Fix the cause, then retry it. If nobody wants it any more, [withdraw it](#withdraw-a-start) |
| Admitted, but nothing runs it | The process that should run it died | Check that the process is gone, then `archon start execute <start-id> --host <host-id>` |
| Nothing recorded | No watcher runs, the label was there before the first read, someone not in `labellers` added it, or no rule matched | `archon event list`, then [event sources](/guides/event-sources/) or [triggers](/guides/triggers/) |

Archon never decides that a run or a start is dead because time passed. When it cannot prove that an owner is gone, you decide.

### A start whose preparation failed

Before a run exists, Archon reads the workflows, fetches the base branch and stores what it read. When that fails without a known reason, such as a fetch that did not get through, Archon prepares the same start again after 15 seconds, then after 1 minute and after 3 minutes. Only when the fourth preparation fails is the start refused. A missing input, an unknown workflow or another known reason is refused at once.

A running server or wake watch does this, and so does the command that made the start. Attention lists the start when nothing prepared it within two minutes of its time.

### Retry a refused start

```bash
archon start retry --start <start-id>
```

A retry repeats the start as it was recorded. When a timer, an event or a fire made the start, later edits to the rule are not in it.

- To use the edits when a timer or a fire made the start, fire the rule again, with a new delivery id if the first fire had one.
- When an event made it, neither a fire nor the same event sent again starts it. Start the right workflow by hand with the inputs that `archon start inspect <start-id>` shows, in `binding.intent.launch.inputs` and `binding.intent.eventInputs`, or have the sender send the event as a new one, with a new id.

When the end of a run or an answer made the start, a retry works only while its trigger file is unchanged. If you fixed the file, start the stage by hand with the inputs the rule would have passed:

```bash
archon trigger fire --binding <trigger-file> --item <key> --inputs inputs.json
```

A fire refuses a rule that takes the checkout of another run: one that ended, failed or left asks. For one of those, use `archon workflow run --workflow <name> --project <project> --item <key> --adopt <run-id> --input <name>=<value>`, naming the run whose branch holds the work. `--adopt` carries only the checkout, so pass every input the rule gives the stage. The refusal lists them and where to read each value.

A start refused at its limit needs `--grant`, which allows one more.

A [message that did not fit its event binding](/guides/event-sources/#when-a-message-does-not-fit-its-binding) has no recorded start. If Archon kept the message, a retry maps it with the binding as it is now. With `--same-fault`, one retry starts every kept message of the attention entry, each once.

### What replaces a refused start

- A start that an event of a source made, such as a GitHub label or a webhook: nothing. Later work cannot read the event, so the start stays in attention until you retry or [withdraw it](#withdraw-a-start).
- Any other start on an item: a later run of the same workflow there, or one that resumes. Other work on the item does not replace it, so a missing step stays in attention while the item goes on, and after it merged. A run with the same cause does not count.
- A start on an item that a run's end, its failure or its settled asks made: also the next start of its rule on that item.
- A restart of a failed run: also [what closes the failure](/getting-started/operate/#when-a-failure-on-an-item-closes), such as a later step that completes, or the item's merge. The state is then `withdrawn`.
- A [timer's start](/guides/triggers/#what-a-timer-needs): the next start of its rule on the same item, or on no item. A timer refused on every tick is one entry in attention, its newest.
- Any other start on no item: nothing. Each start stays in attention until you retry or withdraw it.

`archon start inspect <start-id>` then shows the state `replaced` and, in `by`, the id of the run or start that replaced it. `archon workflow get <id>` shows that one. A replaced start cannot be retried. If its work is still wanted, start it by hand.

### Withdraw a start

```bash
archon start withdraw --start <start-id>
```

This drops a start that has no run yet. `workflow cancel` refuses such a start, because there is no run to cancel.

It also takes a refused start off attention. Only a start that is the newest thing on a quiet item is refused, with `stops_item`, also while the project's folder is gone: without it, nothing would show that the item stands still. Retry it, or end the item with `archon item end`, which hides the start until work opens the item. Once a later step has started there, or while a run or a question is open, or after the item merged or ended, you can withdraw the start.

With `--same-fault`, it closes a whole entry of [messages that did not fit their binding](/guides/event-sources/#when-a-message-does-not-fit-its-binding).

## Who starts the work

Each start is recorded for one host id. Only a drain of that host admits it. `archon trigger whoami` prints this install's id as `triggerHost`.

These drain the install's hosts:

- `archon serve`, about every five seconds, for the install's own host.
- Each pass of `archon workflow wake`.
- Every CLI process that ends a run, just after the run ends.
- `archon trigger drain --host <host-id>`, once, by hand.

When machines share a database, attention can show a start that waits on another machine's host. If that machine serves the host, leave the start. Draining it here runs the work on this machine, and withdrawing drops it.

So work queued behind a run normally starts when that run ends, with no server. A paused run is different: after an answer, a due time or an event, it continues only while a waker runs. A waker is one of these:

```bash
archon serve                            # the server
archon workflow wake schedule install   # a background job of the operating system
archon workflow wake --watch            # in a terminal you leave open; installs nothing
```

Without one, `archon workflow attention` shows `no_waker`. The same process polls [event sources](/guides/event-sources/); there it is called a watcher.

- Restart `archon serve`, and any `wake --watch` you started by hand, after an update or a change to an `.env` file. The installed job restarts itself after both.
- The installed job keeps the `PATH` of the shell that installed it. After a change to it, run `archon workflow wake schedule remove` and then `install` again.
- On macOS and Windows the job runs only while you are logged in. On Linux it needs a session, or `loginctl enable-linger`.
- A container run is never continued by a waker. Continue it with `archon workflow resume --run <run-id>`.

Machines that share one database each need their own host id. Set `ARCHON_TRIGGER_HOST` when two would have the same one. Set it too in a container that has no volume for `ARCHON_HOME`, because the id is stored there and a new container would get a new one.

## Limit how many run at once

A resource admits one run at a time unless you say otherwise. A rule names its resource with `resource:`. A workflow can name one with a top-level `resource:`, which then holds for every way of starting it and replaces the one in the rule.

```bash
archon capacity list                                # limits, holders and what waits
archon capacity set --resource <name> --limit 3     # takes effect at once
```

The limit comes from the first of these that is set:

1. `concurrency.resources.<name>` in `~/.archon/config.yaml`, which `capacity set` writes.
2. The `capacity` that the rule declares, or else its workflow.
3. The number the resource recorded from an earlier start, which begins at 1.

Removing `capacity` from a rule therefore does not lower the limit. Set the new number. Lowering a limit ends no run; it only keeps new ones out until enough have finished.

Three things can keep a start waiting while a slot is free:

- **The item.** Only one run of a workflow works on an item at a time, also while that run is paused.
- **The checkout.** Two runs that change files never share a worktree.
- **The items limit.** When one is set on the resource and is full, a [new item](/reference/capacity/#limit-the-items-in-work) waits.

A run that pauses at a question, a time or an event gives its slot back and keeps its item and checkout. When it is ready again, it takes a slot before queued new starts. `archon capacity list` shows such runs as waiting to continue. A container run and a parent waiting for a sub-run ([useful around a question](/guides/waits/#keep-others-out-while-an-operator-decides)) keep their slot while they are paused, and so does a run you paused with `workflow pause`.

`overlap` in a rule decides what happens when the slot is taken. `queue` keeps the start in order. `skip` drops it for good and records what was in the way. A start that nothing holds but a provider's usage limit or the [items limit](/reference/capacity/#limit-the-items-in-work) is kept under both.

Queued starts on an item with priority go first, in the order of the priority list, then those on an item that has already run on the resource, then the rest ([the full order](/reference/capacity/#which-start-goes-next)). None takes a slot from a running run. To put an item on the list:

```bash
archon item priority-set --project my-app --item issue-42                     # at the end of the list
archon item priority-set --project my-app --item issue-41 --before issue-42   # in front of issue-42
archon item priority-list                                                     # read the order
```

To limit all runs of the install, see [capacity](/reference/capacity/).

## Hold new work

Use a hold when new work should wait: before an update, when the disk is full, or to stop spending. Nothing is lost. **A hold stops only new work.** Running runs go on, and the server and the wake job keep using the store. To move the database, follow [backup and restore](/getting-started/backup-and-restore/#move-to-another-machine) or [storage](/reference/storage/#move-postgresql-to-another-server).

```bash
archon hold set --install --reason "The disk is full"
archon hold set --project my-app --item issue-42 --reason "Waiting for a decision"
archon hold allow --project my-app       # let one project through the install hold
archon hold list
archon hold withdraw --install
```

- Starts are still recorded under a hold, and wait. They run when no hold keeps them.
- Paused runs still take answers and go on.
- A failed run cannot be resumed while it is held.
- An item hold also covers the items that are `part_of` it.
- Several holds can keep one start. Each must be withdrawn or allowed.
- A hold survives restarts. It stays until it is withdrawn, or its condition below is met.
- `hold withdraw` removes the hold whoever set it. To remove only the one you set, pass the `--set-id` that `hold set` printed.

A timer with `overlap: queue` records one start per tick while the hold lasts. Withdraw the extra ones before you lift the hold, or all of them run.

### Hold an item until something has landed

```bash
archon hold set --project my-app --item issue-42 --until-item issue-41 --reason "Needs its schema"
archon hold set --project my-app --item issue-42 --until-pull-request https://github.com/acme/widgets/pull/7
```

The first ends by itself when `issue-41` has landed: its merge is recorded, or every part of a work order has landed. The second ends when the pull request has merged, in any repository and whoever merges it. A [waker](#who-starts-the-work) looks about once a minute and starts what the hold kept.

When work that is underway needs another item first, put that item in front and hold the work until it has landed:

```bash
archon item priority-set --project my-app --item issue-41 --before issue-42
archon hold set --project my-app --item issue-42 --until-item issue-41
```

`--before` needs `issue-42` to have priority; leave it out when it has none. The first command also makes `issue-41` known to Archon, which the hold needs.

- A stage can set it in a `bash:` node and end. Its next start waits, then goes on in the same checkout.
- Archon must know the awaited item. If it does not, record something on it first, such as a title: `archon item title-set`.
- The hold stays when the awaited item or pull request closes without a merge, when Archon cannot read the pull request, or when items wait on each other. Attention then shows `unmet_hold` with the cause and what to do about it.
- Withdrawing the hold starts the held work. If its URL is wrong, set a hold on the right one first.
- The log of the server and of `archon workflow wake` says when a pull request cannot be read. An installed wake job keeps no log: use `archon hold list`.
- Withdraw it with `--set-id`. A plain `hold withdraw --item` leaves it, and `hold allow` cannot except it.

### A hold on an ended run

When Archon ends a run and cannot confirm that all its processes stopped, it holds the slot and the checkout of that run. `archon hold list` says what it could not confirm. On Windows it names each process it can still list by number, program and start time. On macOS and Linux, find the processes, for example with `lsof +D <checkout>`. Stop them. Then release the run:

```bash
archon hold withdraw --run <run-id>
```
