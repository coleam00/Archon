---
title: Items and stages
description: Read this when several runs should carry one issue, order or other piece of work from start to finish.
category: guides
area: workflows
audience: [user, developer]
status: current
sidebar:
  order: 20
---

An item is one piece of work that several runs share, such as an issue. A stage is a workflow that does one job on an item and ends with an outcome. Rules decide which stage each outcome starts, so the stages never call each other, and nothing keeps running while the work waits for an answer or for CI.

The example on this page is `sdlc-reference`, a small pack that Archon bundles. It takes an issue with the label `sdlc-triage` to a merged pull request, and asks you before it merges:

```text
label -> triage -plan-> plan -planned-> build -built-> review -approve-> land -merged-> done
         triage -build-> build                     small work skips the plan
review -return-> build        land -return-> build        the same builder fixes it
build -replan-> plan          review -replan-> plan       the plan was wrong
land -waiting-> (its checks finish) -> land
```

To run a software factory, use [archon-software-factory](https://github.com/dynamous-community/archon-software-factory). For the older `sdlc` pack, see [0.22](/upgrading/0-22/).

**By default the pack asks an operator before every merge.** To let it merge some changes by itself, say which in `.archon/sdlc/policy/land.md` on the repository's base branch. An agent reads and applies that text. A script checks what it can: an approved review, passing checks, no conflict. For a limit no agent can pass, protect the branch on GitHub with a required review, and do not let Archon's account bypass it.

Items need the database store, which is the default, and a registered project.

## Items

An item is a key in a project, such as `issue-42`. Archon gives the key no meaning. The first start that names it creates it:

```bash
archon workflow run --workflow sdlc-triage --project my-app --item issue-42 --input issue=42
```

Every run that a rule starts from there on stays on that item. Only one run of a workflow works on an item at a time.

```bash
archon item list --project my-app                    # where each open item stands
archon item get --project my-app --item issue-42     # one item: runs, questions, answers, what it waits for
```

| State | Meaning |
|---|---|
| `running`, `queued` | A run is at work, or a start waits for its slot |
| `waiting` | It waits for an answer, an event, or an item it depends on |
| `failed` | Its last run failed |
| `stopped` | Nothing moves it. Someone must decide what is next |
| `done` | Its change merged, an outcome finished it, or all its parts are done |
| `resting` | An operator ended it, or its work goes on in its parts |

`archon workflow items` lists the items of the last 30 days with all that happened on them. `item list` leaves out `done` and `resting` unless you pass `--state`, and shows priority, the item's own or its work order's.

These reads and `archon workflow runs` name the item's pull request: its address and number, and whether Archon recorded its merge. They never ask the forge. It is the item's current one, so a later run may have opened it. A run on an item records it when it opens one with `archon forge pr.create`; for any other, use `archon item change-record`.

## A stage ends with an outcome

`returns:` tells Archon how to read a stage's result. From `sdlc-triage`:

```yaml
returns:
  node: triage
  outcome: outcome
  asks: asks
  ends: [questions, blocked, close]
  stops: [ask, not_triaged]
  summary: summary

nodes:
  - id: triage
    command: triage
    output_format:
      type: object
      additionalProperties: false
      properties:
        outcome:
          type: string
          enum: [plan, build, questions, blocked, close, ask, not_triaged]
        summary: { type: string }
        report: { type: string }
      required: [outcome, summary, report]
```

- `node` is the node whose output is the run's result.
- `outcome` names a required property of it, an `enum` or a boolean. A run cannot complete with a value the workflow did not declare.
- `ends` lists the outcomes that finish the item.
- `stops` lists the outcomes you mean to stop it. `archon validate workflows` then warns only about an outcome you forgot. A run still stops the item, and attention and `archon trigger check` still list it.
- `summary` is the text an operator sees when the item stops.
- `asks` and `waits` name where the stage puts questions and events to wait for. See [asks](/guides/asks/) and [waits](#wait-for-something-outside). Archon adds their shape to `output_format`, so do not declare them there.

When a stage completes, one of these holds:

1. A rule starts the next stage.
2. The outcome is in `ends`. The item is finished.
3. The stage left a question or a wait.
4. None of these. The item is `stopped`, and attention lists it until a new stage runs on it, it merges, or someone ends it with `archon item end`. A stage that failed stays listed [until a later one completes](/getting-started/operate/#when-a-failure-on-an-item-closes).

A failed or cancelled run has no outcome, so it starts no next stage, and its item stops too.

A workflow that only looks at an item, such as a report, declares `observes: true`. Its runs neither move nor stop the item. One that fails is listed as [`run_failed`](/getting-started/operate/#when-a-failure-on-an-item-closes).

## Rules connect the stages

A pack declares its rules under `bindings:` in `.pack/pack.yaml`. They start nothing until you [register them](/guides/triggers/#register-a-packs-rules) for a repository. This one starts the build when a plan ends `planned`:

```yaml
bindings:
  build-after-plan:
    workflow: sdlc-build
    resource: sdlc-build
    capacity: 3
    overlap: queue
    run_ended: { workflow: sdlc-plan, outcome: planned, checkout: ended-run }
    inputs:
      issue: { input: issue }
      repo_host: { repo: host }
      repo_path: { repo: path }
      answers: { item: answers }
```

The start is written together with the end of the plan run, so a hand-off cannot be lost. A rule reacts once to each run that ends. Runs that are on no item start nothing, and that includes every sub-run.

| A binding has | It starts when | In the pack |
|---|---|---|
| `event` | A [GitHub event](/guides/event-sources/) arrives | `triage-on-label` |
| `run_ended` | A run of a stage ends with the outcome | `build-after-plan` |
| `asks_settled` | The questions a run left are all answered or withdrawn | `plan-after-answers` |
| `event` and `wake` | An event arrives that an item waits for | `land-after-checks` |
| `schedule` | A timer ticks | none |
| `clock` | A [time of day](/guides/workflow-packs/#start-at-a-time-of-day) comes | none |
| None of these | Something fires it, or `archon item order` when it [has `order`](#take-orders-by-url) | none |

`resource`, `capacity` and `overlap` limit [how many run at once](/guides/starts/#limit-how-many-run-at-once). `sdlc-land` has one slot, so each change is judged against a branch that already holds the one before it.

### Take orders by URL

`archon item order --url <issue-url>` needs a rule with `order`. The bundled pack has none, so add one under `bindings:` in `.pack/pack.yaml` of [your copy](#check-a-pack):

```yaml
  triage-on-order:
    workflow: sdlc-triage
    resource: sdlc-triage
    capacity: 3
    overlap: queue
    item: { field: item }
    order:
      kind: issue
      item: { field: subject.number, prefix: issue- }
      inputs:
        issue: { event: subject.number }
    inputs:
      repo_host: { repo: host }
      repo_path: { repo: path }
```

The workflow must declare the input `item`, or every order is refused. Add it under `inputs:` in `triage/sdlc-triage.yaml`:

```yaml
  item:
    default: ""
    description: The key of the ordered item, such as issue-42.
```

- `order.kind` is what the URL must name: `issue` or `pr`.
- `order.item` makes the item's key from `subject.number`, `subject.url` or `subject.kind`. `triage-on-label` has the same prefix, so an ordered and a labelled issue are one item.
- `order.inputs` fills workflow inputs from the same fields. The rule's own `inputs` cannot, because an order has no event.
- `order.accepts` lists the inputs an operator may add with `--input`, such as `accepts: [answers]`. Without it, none.
- The rule's own `item` names the input that receives that key, and so puts the run on the item. It takes no prefix, and `order.inputs` and `order.accepts` cannot name that input.

[Register the pack's rules](/guides/triggers/#register-a-packs-rules), then order an issue:

```bash
archon pack bindings sdlc-reference --repo <host>/<owner>/<name> --apply
archon item order --url <issue-url>
```

`--apply` registers every rule of the pack. Keep one rule with `order` per repository: with two, every order is refused.

### What a rule can pass on

| Value | Gives the new run |
|---|---|
| `{ input: issue }` | An input of the run that ended |
| `{ result: "" }`, `{ result: /head }` | The result of that run, whole or one part by JSON Pointer |
| `{ item: answers }` | Every answer and ruling on the item so far, oldest first |
| `{ item: key }` | The item's key. Only in `run_ended` |
| `{ answers: true }` | The [answers just given](/guides/asks/#read-the-answers). Only in `asks_settled` |
| `{ event: subject.number }` | A field of the event |
| `{ repo: host }`, `{ repo: path }` | The repository the rules were registered for |

The values are fixed at the moment it happens. A later answer is not in them.

### Keep the change on one branch

By default each run gets a new worktree from the base branch. To continue a change, take the earlier run's checkout: `checkout: ended-run` in `run_ended`, `asking-run` in `asks_settled`, `waiting-run` in `wake`. Then review and land see exactly the commit the build ended on.

- A stage that changes files works on the same branch.
- A stage with `mutates_checkout: false`, such as review, gets a copy at that commit.
- Leave `isolation` out.
- If the branch is gone or has moved since, the start is refused or its run fails before the first node.

### Limit every way back

Review can return a change to build, and build starts review again. A limit ends that loop:

```yaml
  build-after-review:
    workflow: sdlc-build
    resource: sdlc-build
    capacity: 3
    overlap: queue
    limit: { starts: 3, reset_on: sdlc-plan }
    run_ended: { workflow: sdlc-review, outcome: return, checkout: ended-run }
    inputs:
      issue: { input: issue }
      returned: { result: "" }
```

The fourth return on one item starts nothing, and the item stops with the reason. A completed run of `sdlc-plan` starts the count again. To allow one more round, an admin runs the `archon start retry` command with `--grant` that attention prints. A pack can also let an answer allow it: an `asks_settled` binding with `grants: build-after-review`.

To start another stage when the limit is used up instead of stopping the item, add a rule with `limit_used_up` naming that binding's limit:

```yaml
  ask-after-build-limit:
    workflow: sdlc-ask
    resource: sdlc-ask
    overlap: queue
    limit_used_up: { limit: build-after-review, checkout: ended-run }
    inputs:
      issue: { input: issue }
      returned: { result: "" }
```

The refused start stays recorded on the item, and `archon start retry --grant` still allows one more start. A `limit_used_up` rule cannot lead back to a rule under the same limit.

## Ask without waiting

When a stage needs a decision that is not its own, it finishes, puts the question in its `asks` and ends. When every question of the run is answered or withdrawn, the `asks_settled` rules start the next stage with the answers. [Ask at the end of a stage](/guides/asks/) shows the question's shape, options with a rule each, names for questions, and what the next stage receives.

## Wait for something outside

A stage does not sleep until CI finishes. It ends and says what the item waits for. Declare `waits: waits` in `returns`, and the run's result carries a list like this:

```json
{
  "outcome": "waiting",
  "waits": [
    {
      "event": "checks",
      "about": "<full commit id>",
      "subject": { "kind": "pr", "number": 7 },
      "within_minutes": 120
    }
  ]
}
```

A rule with `wake` starts the next stage when that happens:

```yaml
  land-after-checks:
    workflow: sdlc-land
    resource: sdlc-land
    overlap: queue
    event: { kind: checks.settled, actions: [settled] }
    wake: { workflow: sdlc-land, wait: checks, about: checks.revision, checkout: waiting-run }
    inputs:
      issue: { input: issue }
```

`wait` is the `event` name in the list. `about` names the field of the event that must equal the wait's `about`, so checks of another commit start nothing.

| To wait for | Bind | `about` in the wait |
|---|---|---|
| All checks of a pull request at a commit | `checks.settled` on `checks.revision` | The commit. Name the pull request in `subject` |
| A review | `review.changed` on `review.commit` | The commit. Name the pull request in `subject` |
| A branch to turn green | `branch.checks.settled` on `branch.name` | `{ "branch": "dev" }`, with `subject: null`. Green means the newest commit |

- `checks.settled` means that no check is still running and every required one has reported, not that they passed. Read `checks.result`. Without required checks, it can settle too early.
- On a busy branch, add `since_commit`, the full id of the red commit: green at it or a newer one then counts.
- Several waits are alternatives: the first one met closes the others.
- Past `within_minutes` nothing starts. Attention shows `overdue_wait`, and the event can still arrive.
- When a wait cannot end, such as when the required checks cannot be read, attention and `archon item get` show the reason until a read succeeds.
- Someone has to read GitHub: the [source must poll](/guides/event-sources/#which-events-need-a-webhook).

## Read what earlier stages returned

A stage can read the item instead of having every value passed along:

```yaml
inputs:
  plan:
    result_of: sdlc-plan
    description: The latest plan of the item.
  rounds:
    history_of: sdlc-review
    reset_on: sdlc-plan
    description: The earlier reviews of this change, oldest first.
```

- `result_of` is the result of the latest completed run of that workflow on the item, or `null` when there is none.
- `history_of` is every completed run, oldest first, as `{ run_id, completed_at, result, asks }`. Each of `asks` has the `question`, its `name` when it has one, and an `answer` of `{ option, text }`, or `null` when nobody answered. `reset_on` starts the list again after a new plan.
- `result_of` with `at: checkout` gives `{ commit, result }` only for a result that is true for the commit this run started on. Use it before a merge, and merge that `commit`, not whatever `HEAD` is by then.

For a result to count for a commit, its stage must have a clean checkout at its `returns` node, and that node must be alone in its layer.

Scripts read the same facts with `item()`, `items()` and `runResult()` from `archon:script`, on the host and not in a container.

`context: same` on a node continues the agent session that this node last had on the item. The builder of the reference pack uses it, so a fix starts with everything the first build learned. See [sessions](/guides/sessions/).

## Work orders and links

A link relates two items of a project:

```bash
archon link record --project my-app --item issue-42 --kind part_of --to order-7
archon link record --project my-app --item issue-43 --kind depends_on --to issue-42
archon landing record --project my-app --item order-7 --branch feat/checkout --from origin/main
```

- `part_of` makes the target a work order. It stays open while a part is open, and its landing branch, priority and holds also apply to its parts.
- While an item that it `depends_on` is open, an item that stopped with nothing owed stays out of attention.
- `duplicate_of` only records the fact.
- No link keeps a start back. To make an item wait until another has landed, set a [hold with `--until-item`](/guides/starts/#hold-an-item-until-something-has-landed), also from a stage.
- The landing branch is where the item's change goes. New runs on the item and its parts get it as `$BASE_BRANCH`, and their worktrees start from it. `--from` creates it on the remote first. Without it, nothing checks that the branch exists, and a later run is refused when it does not.
- A run that works in the project's own checkout cannot start from the landing branch, so it is refused, unless its workflow declares `mutates_checkout: false`. Then it runs and `$BASE_BRANCH` is the landing branch, but the files on disk are whatever that checkout has, not that branch.

A `run_ended` rule with `linked: { kind: part_of, holder: to }` starts its stage on the order each time a part ends with the outcome. Archon does not count parts. The stage ends early when the order is not ready.

## Decide and correct by hand

| You want | Command |
|---|---|
| Say that nothing more will happen on an item | `archon item end` |
| Record a decision nobody asked for, which later stages read with the answers | `archon ruling record` |
| Record a merge now, or one that Archon cannot read | `archon item merge-record` |
| Name the item's pull request, so the lists show it and Archon sees how it merged | `archon item change-record`, with `--number` |
| Change the models or config for the item's next runs | `archon workflow config` with `--item`. Without it, every open item of the project changes |
| Start an issue by its address | `archon item order --url <issue-url>` |

While a [waker](/guides/starts/#who-starts-the-work) runs, Archon reads the recorded pull request of an item with no active run about once an hour, and records its merge, whoever made it. It does not read an item that has ended, or one that already has a merge: the merge of a later pull request needs a run's end or `archon item merge-record`.

`item end` is refused while something on the item is active, and a later stage opens the item again. A ruling does not reach starts that are already waiting; the reply lists them.

## Check a pack

```bash
archon validate workflows          # warns [stops] for each outcome that no rule follows and `stops` does not list, of a stage a rule starts; an installed pack needs --all
archon pack graph <pack>           # stages, outcomes, and which arrows are registered here
archon pack bindings <pack> --repo <host>/<owner>/<name>   # checks every rule, registers none
archon trigger check               # the registered rules
```

`validate` does not find every bad binding, so run the `pack bindings` line as well. It only writes the rule files.

To build your own, run `archon plugin copy sdlc-reference` in your project and change the copy in `.archon/workflows/`. [Workflow packs](/guides/workflow-packs/) describes the layout.
