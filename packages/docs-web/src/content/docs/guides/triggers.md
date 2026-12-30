---
title: Start workflows by rule
description: Read this when a workflow should start by itself, on a timer, after another run, or from the rules a pack ships.
category: guides
area: workflows
audience: [user, operator]
status: current
sidebar:
  order: 22
---

A rule says "when X happens, start this workflow on this item". Rules are JSON files on your install, not workflow YAML, because they name your machine, your checkout and the user whose credentials a run spends. Most of them you never write: a workflow pack declares its rules and one command registers them.

## Where rules live

| What starts the work | Where the file is | How to register it |
|---|---|---|
| A run that ended, answers to a run's questions, or a command | `~/.archon/triggers/` | `archon trigger add <file>` |
| A GitHub event or a signed webhook | `~/.archon/events/` | `archon event add <file>`, see [event sources](/guides/event-sources/) |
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

- The label rules start nothing until a watcher runs: `archon serve`, or the job that `archon workflow wake schedule install` installs. `trigger check` exits 0 without one.
- Without `--labellers`, anyone who may label an issue in the repository can start the pack's label rules.
- Run it once per repository, and again after every pack update. It adds and replaces rules, removes those the pack dropped, and keeps files you edited and your labellers.
- **A rule you removed stays off.** The output lists it as left out, with the command that brings it back. A rule the pack gained is added, marked `(new in the pack)`: read the dry run first.
- The files in the `--out` folder record what you turned off. Keep them, use the same `--out` each time, and give the `trigger` and `event` commands those files.
- Timers are installed only when you add `--schedule`.
- When the install has no GitHub event source, the command adds one that polls every 60 seconds.
- `archon pack graph <pack>` shows how the pack's stages connect.

## Write a rule

This rule runs a workflow every 30 minutes. Save it anywhere, for example as `refresh.json`:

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

`trigger schedule status` and `trigger schedule remove` take the same `--config`. Use `--binding` for a fire by hand: `trigger fire --config refresh.json` is how the timer's own job fires, so Archon counts it as [a run of the timer](#what-a-timer-needs).

### At a time of day

A timer is an interval, not a time of day. For "weekdays at 8", let a workflow wait for that moment, start the work and start itself again. Put it in a [pack](/guides/workflow-packs/), here `mornings`, beside the `report` workflow it starts:

```yaml
name: weekday-8
description: Wait for the next weekday at 8, then start the report
worktree: { enabled: false }
mutates_checkout: false
nodes:
  - id: next
    runtime: bun
    script: |
      import { emit } from 'archon:script';
      const at = new Date();
      at.setHours(8, 0, 0, 0);
      while (at <= new Date() || [0, 6].includes(at.getDay())) at.setDate(at.getDate() + 1);
      emit({ until: at.toISOString() });
    output_format:
      type: object
      properties: { until: { type: string } }
      required: [until]
  - id: sleep
    depends_on: [next]
    wait: { until: $next.output.until }
  - id: start
    depends_on: [sleep]
    runtime: bun
    with: { morning: $next.output.until }
    script: |
      import { emit, input, trigger } from 'archon:script';
      const once = { deliveryId: input('morning') };
      trigger.fire({ rule: 'weekday-8' }, {}, once);   // the next morning first
      emit(trigger.fire({ rule: 'report' }, {}, once));
```

The pack declares both rules in `.pack/pack.yaml`, without a `schedule`:

```yaml
bindings:
  weekday-8:
    workflow: weekday-8
    resource: clock
    overlap: queue
    isolation: { kind: in-place }
  report:
    workflow: report
    resource: report
    overlap: queue
```

In the checkout, register the project and [the rules](#register-a-packs-rules), then fire the clock once to begin:

```bash
archon project add --path .
archon pack bindings mornings --repo github.com/acme/widgets --apply
archon trigger fire --rule mornings/weekday-8 --project acme/widgets
```

- The clock's `overlap` must be `queue`. It fires its successor while it still runs, and `skip` would drop that start.
- The [delivery id](#fire-a-rule-from-a-script) makes each morning start once, also when you resume a failed `start`.
- To end the chain, abandon the waiting run. To begin again, fire the clock without a delivery id, as above: the id of an abandoned run starts nothing, although the reply says `admitted`.
- Let the clock only start other workflows. When it fails, attention lists that run until you resume, restart or abandon it: the next morning does not close it.
- It needs a [waker](/guides/starts/#who-starts-the-work). If none runs at 8, the work starts when one does.

### Rules without a timer

Leave out `schedule` and the rule starts only when something fires it. Such a rule can take its item from an input. With this beside `binding`, a fire with `--input number=42` runs on item `issue-42`:

```json
"item": { "field": "number", "prefix": "issue-" }
```

Replace `schedule` with `on` and the rule starts from a run on an item:

| `on` | Starts when |
|---|---|
| `runEnded: { workflowName, outcome }` | A run of that workflow completes with that outcome |
| `asksSettled: { workflowName, settled: "answered" }` | The questions a run left are answered |
| `runFailed: { workflowName }` | A run of that workflow fails after it began work. A pack cannot declare this one |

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
- `trigger add` does not check what the file says. `trigger check` does: it finds a missing workflow, an input that is not declared, and a file that does not read. It also lists the outcomes that no rule follows.
- A clean check does not prove that a start will be accepted. It does not test the run-as user, for example.
- Before you remove a rule that has a timer, run `archon trigger schedule remove --config <file>`. The timer stays otherwise.
- Removing a rule cancels nothing that it already started. A pack's rule [stays off](#register-a-packs-rules) at the next `--apply`.

## What a timer needs

- The failures of a timer are [one entry in attention](/getting-started/operate/#when-a-failure-on-no-item-closes), until a later run of it completes. A fire by hand with `--binding` or `--rule`, or from inside a run, does not count as the timer's: each of its failures is an entry that you close yourself.
- To run the file from a scheduler of your own, such as cron, give the file a `schedule` and run `archon trigger fire --config <file>`. Only then does Archon count the fire as the timer's. Use full paths for `archon` and the file, and set the `PATH` that your workflow needs, and `ARCHON_HOME` if it is not `~/.archon`. Do not install the timer too: both would fire.
- Missed ticks are not replayed, for example while the computer is off. Let the workflow read the current state instead of counting ticks.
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
- `priority: true`, or `--priority`, puts the item of the start ahead of others. Without an item it is refused.

A rule file that you [wrote yourself](#write-a-rule) belongs to no pack. Fire it by its path, with `--binding <file>` or `trigger.fire('<file>')`.

## Fire a rule from a script

```bash
archon trigger fire --binding process-order.json --delivery-id order-123 --input order_id=123
```

`--delivery-id` makes a repeat safe. For one rule, the same id with the same inputs starts nothing new, and with other inputs it is refused. Without it, every fire is a new start. A script that fires can run again on a resume, so give it an id made from values that stay the same.

Values given with `--input` and `--inputs` reach only inputs that the workflow declares. They stay in the start's record, which nothing deletes, so never pass a secret.

Inside a workflow, call `archon trigger fire` in a `bash:` node, or `trigger.fire` from `archon:script` in a Bun script. The new run is on the same item as the run that fired it, unless you pass `--item` or `--no-item`. It uses the rule's user and not the credentials of the calling run. In a dry run it starts nothing and is [listed instead](/guides/testing-workflows/#test-steps-that-fire-a-rule).

When a rule started nothing, [starts](/guides/starts/#why-a-start-has-not-run) has the steps to find out why.
