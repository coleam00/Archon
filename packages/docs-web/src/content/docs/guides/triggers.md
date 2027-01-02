---
title: Start workflows by rule
description: Read this when a workflow should start by itself, at a time of day, on a timer, after another run, or from the rules a pack ships.
category: guides
area: workflows
audience: [user, operator]
status: current
sidebar:
  order: 22
---

A rule says "when X happens, start this workflow on this item". Rules are JSON files on your install, because they name your machine, your checkout and the user whose credentials a run spends. Most of them you never write: a workflow pack declares its rules and one command registers them.

## Where rules live

| What starts the work | Where the file is | How to register it |
|---|---|---|
| A run that ended, answers to a run's questions, or a command | `~/.archon/triggers/` | `archon trigger add <file>` |
| A GitHub event or a signed webhook | `~/.archon/events/` | `archon event add <file>`, see [event sources](/guides/event-sources/) |
| A [time of day](#at-a-time-of-day) | `~/.archon/triggers/`, with a `clock` | `archon trigger add <file>` |
| [Something that needs someone](#when-something-needs-someone) | `~/.archon/triggers/`, with an `attention` | `archon trigger add <file>` |
| A timer | Any trigger file with a `schedule` | `archon trigger schedule install --config <file>` |

## Register a pack's rules

Registering a pack's rules can start agent work at once, and that work costs money. If you are an agent, ask the user before you run this. Run `pack bindings` in the checkout of that repository, or pass it `--cwd <checkout>`. Look at the plan first:

```bash
archon trigger whoami      # prints your runAsUserId
archon pack bindings <pack> --repo github.com/acme/widgets --run-as <user-id> \
  --labellers alice,bob --apply --dry-run
```

Then register, and check the result:

```bash
archon pack bindings <pack> --repo github.com/acme/widgets --labellers alice,bob --apply
archon trigger check
archon event list          # which watcher runs, and when each label was last read
```

- Label rules, and rules with a [time of day](/guides/workflow-packs/#set-the-time-of-a-rule), start nothing until a watcher runs: `archon serve`, or the job that `archon workflow wake schedule install` installs. `trigger check` exits 0 without one.
- Without `--labellers`, anyone who may label an issue in the repository can start the pack's label rules.
- Run it once per repository, and again after every pack update. It adds and replaces rules, removes those the pack dropped, and keeps files you edited and your labellers.
- **A rule you removed stays off.** The output lists it as left out, with the command that brings it back. A rule the pack gained is added, marked `(new in the pack)`: read the dry run first.
- The files in the `--out` folder record what you turned off. Keep them, use the same `--out` each time, and give the `trigger` and `event` commands those files.
- `archon pack graph <pack>` shows how the pack's stages connect.

## Write a rule

This rule runs a workflow every 30 minutes. Save it as `refresh.json`, anywhere:

```json
{
  "version": 1,
  "sourceInstanceId": "widgets-refresh",
  "binding": {
    "bindingId": "widgets-refresh",
    "bindingRevision": null,
    "hostId": "alice-macbook",
    "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a",
    "resource": "github:acme/widgets:refresh",
    "overlap": "skip",
    "launch": {
      "cwd": "/Users/alice/Projects/widgets",
      "workflowName": "refresh-state",
      "inputs": { "repository": "acme/widgets" },
      "isolation": { "kind": "default" }
    }
  },
  "schedule": { "intervalSeconds": 1800, "runAtLoad": true }
}
```

- `sourceInstanceId` and `bindingId` name the rule. Give every file its own.
- `hostId` and `runAsUserId` come from `archon trigger whoami`. The run uses that user's AI accounts and GitHub login, whoever caused the start. Run `whoami` on the install that will run the work.
- `launch.cwd` is the absolute path of a registered project's checkout.
- `isolation` is `default` (a worktree of its own, the usual choice), `in-place` (the checkout itself) or `worktree` with a `branch`.
- `resource` names work that must not overlap. `overlap` is `queue` or `skip`. [Starts](/guides/starts/#limit-how-many-run-at-once) says what each does.
- `inputs` are fixed values. An input the workflow does not declare refuses the start. A rule sends no message: when the workflow [requires one](/reference/workflow-language/#require-a-message), give the input it fills.

Fire it once by hand before you install the timer:

```bash
archon trigger fire --binding refresh.json
archon trigger schedule install --config refresh.json
```

`trigger schedule status` and `trigger schedule remove` take the same `--config`. Fire by hand with `--binding`: Archon counts `trigger fire --config` as [a run of the timer](#what-a-timer-needs).

### At a time of day

A timer is an interval. For "weekdays at 8", put `clock` in place of `schedule`:

```json
"clock": {
  "at": "08:00",
  "days": "weekdays",
  "timeZone": "Europe/Stockholm",
  "input": "scheduled_for"
}
```

Register it like any rule. No timer is installed: a [waker](/guides/starts/#who-starts-the-work) starts the work, and so does `archon serve --no-wake`.

```bash
archon trigger add weekday-report.json    # prints the next time
archon event list                         # the next and the last time of every rule
```

- `at` is one time or a list: `["07:00", "13:30"]`.
- `days` is `"daily"`, `"weekdays"`, a list such as `["monday", "thursday"]`, or a day of the month: `{ "monthDay": 1 }` to `28`, or `{ "monthDay": "last" }`.
- `timeZone` is an IANA name such as `UTC` or `Europe/Stockholm`, not an offset.
- `input` is optional. It names an input the workflow declares, which receives the time the start is for, such as `2026-12-29T08:00:00+01:00`.
- **A missed time starts once, late,** when a waker runs again. Of several only the last one starts. A workflow for which that is too late reads `input` and ends.
- **A new or changed rule starts nothing for a time already past.** Any change to the file counts, also restoring a backup, and drops a time that has not started yet.
- **Moving your own rule from `schedule` to `clock` does not remove its timer.** Remove it as the `fix` of `archon trigger check` says. A pack's `--apply` handles [moves both ways](/guides/workflow-packs/#set-the-time-of-a-rule).
- **To change the time,** run `archon trigger set <binding-id> --at 07:30`, with `--days` or `--time-zone` too. A pack's rule [keeps your choice](/guides/workflow-packs/#set-the-time-of-a-rule).
- **When the clocks change,** a time that is skipped starts at the change, and a time that comes twice starts once.
- Several wakers, also on several machines with one database, start each time once if the files have the same `sourceInstanceId` and `timeZone`.
- `archon serve` starts only rules whose `hostId` is the install's own, as `archon trigger whoami` prints it. The wake job starts every rule in the folder.
- A time that has not started after five minutes is in `archon workflow attention` as `overdue_clock`. While the machine is off, nobody is told.

### When something needs someone

To start an agent when a project has something new in `archon workflow attention`, replace `schedule` with `attention`:

```json
"attention": { "minIntervalSeconds": 3600, "input": "changes" }
```

Register it like a `clock` rule. `archon event list` shows its last start and how many open entries wait, not counting any the last start was told of.

**The gap sets cost and delay.** `minIntervalSeconds` is the shortest time from one start to the next, and has no default. At `3600` it starts at most 24 runs a day, and a change can wait an hour, or longer while its run lasts.

Optional `input` names the declared input that gets what changed:

```json
[{ "kind": "ask", "ref": "3dfa5f8d-...:6cf3b2be-...", "project": "acme/widgets", "item": "issue-42" }]
```

`item` can be null. The workflow reads the rest with `archon workflow attention --ref <ref>`.

- **One start takes everything new that is still open.** A refused start's changes are in the next one, unless you retry or withdraw it.
- **A new or changed rule starts with what opens from then on.** An entry without a time, such as a lost owner, counts as open before.
- **An entry counts again** when it is reopened or gets a new date, as when its timer fails again.
- **The rule does not wake itself** for what its own runs need. A run that one of them fires is not its own, so two rules can start each other, once per gap.
- Entries about the whole install, such as `no_waker`, never count.
- A start whose process died holds the rule until someone acts.
- Its waker reads the attention list whenever attention moves.
- It needs the database store, and `launch.cwd` must be a registered project.

### Rules without a timer

Leave out `schedule`, `clock` and `attention`, and the rule starts only when something fires it. Such a rule can take its item from an input. With this beside `binding`, a fire with `--input number=42` runs on item `issue-42`:

```json
"item": { "field": "number", "prefix": "issue-" }
```

Replace `schedule` with `on` and the rule starts from a run on an item:

| `on` | Starts when |
|---|---|
| `runEnded: { workflowName, outcome }` | A run of that workflow completes with that outcome |
| `asksSettled: { workflowName, settled: "answered" }` | The questions a run left are answered |
| `runFailed: { workflowName }` | A run of that workflow fails after it began work. A pack cannot declare this one |

A rule `pack bindings` wrote follows only its own pack's runs. One you wrote by hand follows every run of that name.

With `inputs`, each of the three can pass on an input the run was given: `"inputs": { "issue": { "input": "issue" } }`. If the run's workflow does not declare the name you read, the start is refused and `archon workflow attention` lists it. Only that start: the run's end, its failure or your answer still goes through.

A complete rule that reports a failed build:

```json
{
  "version": 1,
  "sourceInstanceId": "report-failed-build",
  "binding": {
    "bindingId": "report-failed-build",
    "bindingRevision": null,
    "hostId": "alice-macbook",
    "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a",
    "resource": "github:acme/widgets:report",
    "overlap": "queue",
    "launch": {
      "cwd": "/Users/alice/Projects/widgets",
      "workflowName": "report-failure",
      "inputs": {},
      "isolation": { "kind": "default" }
    }
  },
  "on": {
    "runFailed": {
      "workflowName": "build",
      "inputs": { "issue": { "item": "key" } }
    }
  }
}
```

These rules connect the stages of a pack. [Items and stages](/guides/items-and-stages/) explains them, in the shorter form a pack declares them in.

## Change, check and remove

```bash
archon trigger add report-failed-build.json     # adds the rule, or replaces the one of that name
archon trigger check                            # after every change and every update
archon trigger remove report-failed-build       # by binding id
```

- Never edit a file inside `~/.archon/triggers/`. Every run that ends reads that folder. Edit a copy and add it again.
- `trigger add` refuses a file that does not read, and says why. `trigger check` finds what keeps a rule from starting, such as another pack's workflow, and lists outcomes no rule follows. It starts nothing, posts nothing to a tracker, and fetches each rule's base branch to read its workflows.
- The `fix` of each entry repairs what its problem names: the base branch, the checkout, the config, or the rule. It offers `archon trigger remove` only for a file that does not read, for two rules that do the same work, or, beside the repair, when a workflow or directory is gone.
- A clean check does not prove that a start is accepted. It does not test the forge access that a pack requires.
- Before you remove a rule that has a timer, run `archon trigger schedule remove --config <file>`. The timer stays otherwise.
- Removing a rule cancels nothing it already started. A pack's rule [stays off](#register-a-packs-rules) at the next `--apply`.

## What a timer needs

- The failures of a timer are [one entry in attention](/getting-started/operate/#when-a-failure-on-no-item-closes), until a later run of it completes. A fire by hand with `--binding` or `--rule`, or from inside a run, does not count as the timer's: on no item, each of its failures is an entry that you close yourself.
- To run the file from a scheduler of your own, such as cron, give the file a `schedule` and run `archon trigger fire --config <file>`. Only then does Archon count the fire as the timer's. Use full paths for `archon` and the file, and set the `PATH` that your workflow needs, and `ARCHON_HOME` if it is not `~/.archon`. Do not install the timer too: both would fire.
- Missed ticks are not replayed. Let the workflow read the current state instead of counting ticks.
- On macOS and Windows, timers run only while you are logged in. On Linux they need a session, or `loginctl enable-linger`.
- Windows takes whole minutes, so `intervalSeconds` must be a multiple of 60.
- A tick knows only `ARCHON_HOME`, the working directory, the `PATH` recorded at install, and what `~/.archon/.env` holds. Put other variables in that file. After a changed `PATH` or interval, remove the timer and install it again.

## Fire a rule of your own pack by name

A rule that a pack declares under `bindings:` is fired by its name. In a script of that pack:

```ts
import { input, trigger } from 'archon:script';

const change = input('change');
trigger.fire({ rule: 'review-by-hand' }, { change }, { deliveryId: `review-${change}` });
```

In a `bash:` node of the pack, and anywhere else:

```bash
archon trigger fire --rule review-by-hand --input change=42
archon trigger fire --rule review-kit/review-by-hand --project acme/widgets --input change=42
```

- In a run, the name means the pack of the node's own workflow, and the project of the run. Write `<pack>/<rule>` for a rule of another pack. An installed pack is `<owner>.<name>` there, but its own scripts leave that out.
- `--project` names a project that `archon project list` shows. `pack bindings` does not register one: run `archon project add --path .` in the checkout first.
- The rule must be [registered](#register-a-packs-rules). A timer counts only while it is installed, so add `--schedule`. Where Archon cannot install timers, as in most containers, fire the timer's file by hand with `--binding`, or let [your own scheduler](#what-a-timer-needs) run it.
- No match, or more than one, is refused with the files that were found. A rule for several outcomes or options has a file for each: fire the one you mean with `--binding`.
- A rule that starts from an event cannot be fired.
- `priority: true`, or `--priority`, puts the item of the start ahead of those without, at the end of the [priority list](/reference/capacity/#which-start-goes-next). Without an item it is refused.

Fire a rule file that you [wrote yourself](#write-a-rule) by path, with `--binding <file>` or `trigger.fire('<file>')`.

## Fire a rule from a script

```bash
archon trigger fire --binding process-order.json --delivery-id order-123 --input order_id=123
```

`--delivery-id` makes a repeat safe. For one rule, the same id with the same inputs starts nothing new and [says what became of the first start](#fire-a-delivery-again). With other inputs it is refused. Without it, every fire is a new start. A script can run again on a resume, so make the id from values that stay the same.

Values given with `--input` and `--inputs` reach only inputs that the workflow declares. They stay in the start's record, which nothing deletes, so never pass a secret.

Inside a workflow, call `archon trigger fire` in a `bash:` node, or `trigger.fire` from `archon:script` in a Bun script. The new run is on the same item as the run that fired it, unless you pass `--item` or `--no-item`. It uses the rule's user and not the credentials of the calling run. In a dry run it starts nothing and is [listed instead](/guides/testing-workflows/#test-steps-that-fire-a-rule).

When a rule started nothing, [find out why](/guides/starts/#why-a-start-has-not-run).

### Fire a delivery again

A fire answers for where its start stands now, and a repeat of a delivery id answers for the first start:

| The start | The fire | What starts the work |
|---|---|---|
| Waits, or its run is waiting, running, paused or completed | Succeeds. `run` holds the run's id and status, once there is a run | Nothing to do |
| Could not be prepared | Waits while Archon [prepares it again](/guides/starts/#a-start-whose-preparation-failed). If that keeps failing, it is refused | Archon, unless it was refused (below) |
| Still waits after such a fault when the fire ends | Fails with the fault | The `archon trigger drain` it prints, from any time it names; do not start it again |
| Was refused | Fails with the refusal | The command it prints, usually `archon start retry` |
| Its run failed | Fails with the run and its error | The commands it prints: `archon workflow resume` when the run can go on, or `archon workflow restart`. When the run's record [refuses a restart](/guides/stop-and-resume/#the-run-failed), what it names instead |
| Its run was cancelled | Fails, and names the run | `archon workflow restart`, or what it names instead when the run's record refuses one |
| Was refused, and [later work replaced it](/guides/starts/#what-replaces-a-refused-start) | Fails, and names what replaced it | A fire with a new delivery id |
| Was withdrawn | Fails | A fire with a new delivery id |
| Was skipped (`overlap: skip`) | Succeeds, and `disposition.status` is `skipped` | A fire with a new delivery id |

- A fire that fails prints no receipt. It exits 2 when its start was refused, withdrawn or replaced, and with `--json` `refusal.code` says which. It exits 1 when its run failed or was cancelled, or a fault stopped its preparation. `trigger.fire` throws `HostCommandError` with the same text and exit code.
- A repeat never tries a refused start again by itself, so a node's `retry:` or a timer cannot turn a refusal into a loop.
- After a retry or a restart, the same id answers for the new start, with that start's receipt. After a resume, it answers for the same run.
- A retry starts the work as it was recorded. To use a corrected rule file, fire it with a new delivery id.
- A run that its own `cancel:` node ended counts as completed, and one that failed on a usage limit and resumes by itself counts as waiting. When the run was deleted, the fire succeeds with `run` null.
