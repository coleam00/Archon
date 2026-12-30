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
archon item list --project my-app       # where each open item stands
archon workflow runs --item issue-42    # one item: runs, questions, answers, what it waits for
```

| State | Meaning |
|---|---|
| `running`, `queued` | A run is at work, or a start waits for its slot |
| `waiting` | It waits for an answer, an event, or an item it depends on |
| `failed` | Its last run failed |
| `stopped` | Nothing moves it. Someone must decide what is next |
| `done` | Its change merged, an outcome finished it, or all its parts are done |
| `resting` | An operator ended it, or its work goes on in its parts |

`archon workflow items` lists the items of the last 30 days with all that happened on them. `item list` leaves out `done` and `resting` unless you ask for them with `--state`.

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
- `asks` and `waits` name where the stage puts questions and events to wait for. Both are below. Archon adds their shape to `output_format`, so do not declare them there.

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
| None of these | Something fires it, or `archon item order` when it has `order` | none |

`resource`, `capacity` and `overlap` limit [how many run at once](/guides/starts/#limit-how-many-run-at-once). `sdlc-land` has one slot, so each change is judged against a branch that already holds the one before it.

### What a rule can pass on

| Value | Gives the new run |
|---|---|
| `{ input: issue }` | An input of the run that ended |
| `{ result: "" }`, `{ result: /head }` | The result of that run, whole or one part by JSON Pointer |
| `{ item: answers }` | Every answer and ruling on the item so far, oldest first |
| `{ item: key }` | The item's key. Only in `run_ended` |
| `{ answers: true }` | The answers just given, in the shape below. Only in `asks_settled` |
| `{ event: subject.number }` | A field of the event |
| `{ repo: host }`, `{ repo: path }` | The repository the rules were registered for |

The values are fixed at the moment it happens. A later answer is not in them.

`{ answers: true }` is a list with one entry per question:

```json
[{ "question": "Delete the old exports?", "closedAs": "answered",
   "answer": { "decision": "keep", "text": "Until June." },
   "option": { "id": "keep", "does": "Changes nothing." },
   "by": { "declared": "alice" }, "via": "cli", "at": "2027-03-01T08:00:00.000Z" }]
```

`by` is `{ "declared": <name> }` for an operator, `{ "userId": <id> }` for a signed-in or chat user, or `null`. Handle all three. A question with a [name](#name-the-questions) also has `name`. When `closedAs` is `withdrawn`, `answer` and `option` are `null`. `{ item: answers }` has these entries with a `workflowName`, and others with a `kind`, such as `ruling`.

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

The fourth return on one item starts nothing, and the item stops with the reason. A completed run of `sdlc-plan` starts the count again. To allow one more round, an admin runs the `archon trigger retry` command with `--grant` that attention prints. A pack can also let an answer allow it: an `asks_settled` binding with `grants: build-after-review`.

## Ask without waiting

When a stage needs a decision that is not its own, it finishes, puts the question in its `asks` and ends. Archon tells the agent their shape. The questions open on the item when the run completes, and a failed run opens none.

A stage that ends in a `bash:` or `script:` node prints that shape itself:

```json
{
  "outcome": "ask",
  "asks": [
    {
      "question": "Delete the old exports?",
      "context": "They are 40 GB, and nothing has read them since May.",
      "options": [
        { "id": "delete", "does": "Deletes the exports.", "cost": "They cannot be restored." },
        { "id": "keep", "does": "Changes nothing.", "cost": "40 GB of disk." }
      ],
      "recommendation": { "option": "keep", "why": "The disk is not full." },
      "artifacts": []
    }
  ]
}
```

All five fields are required, and no others are allowed, except the `name` [below](#name-the-questions). To recommend nothing, set `option` to null and say why. Leave `options` out only when the workflow declares them, also below.

```bash
archon workflow attention
archon workflow answer --ref ask:<id> --choose send-back --text "Fix the null check first"
archon workflow answer --ref ask:<id> --choose other --text "Split it in two"
archon workflow withdraw --ref ask:<id>
```

When every question of that run is answered or withdrawn, the `asks_settled` rules start the next stage with the answers. If a newer run of the same stage completes first, its questions replace the open ones.

When the answer decides what happens next, the workflow fixes the options, so the agent can recommend one but not invent one. From `sdlc-review`:

```yaml
returns:
  node: verdict
  outcome: outcome
  asks: asks
  summary: summary
  options:
    - { id: send-back, does: 'The builder continues the change.', cost: 'One more build and review round.' }
    - { id: take-as-is, does: 'The change goes to the land stage as it is.', cost: 'The findings stay in the change.' }
    - { id: stop, does: 'Nothing more runs.', cost: 'The item stops here.' }
```

Each option can have a rule:

```yaml
  land-after-review-answers:
    workflow: sdlc-land
    resource: sdlc-land
    overlap: queue
    asks_settled: { workflow: sdlc-review, settled: answered, option: take-as-is, checkout: asking-run }
```

With `option`, the rule starts only when every answered question of the set chose it. No rule names `stop`, so that answer starts nothing, and the reply to the answer says so. A stage that must start again whatever was chosen leaves `option` out.

An operator can also answer `other`, in their own words, and a rule can name it as its `option`. To make the declared options the only answers, add `other: false` beside `options`. No surface then offers `other`, and an answer with it is refused with the options. Withdrawing still works.

### Name the questions

A stage that acts on one answer should not look for it by the question's text, which the agent may word differently in the next run. Give the questions names:

```yaml
returns: { node: decide, asks: asks, names: [route, scope] }
```

- With a list, each question carries one of these names. They are kebab-case.
- With `names: true`, the run chooses each name, for questions about things known only at run time, such as one per package. A name is one line of at most 200 characters, such as `@acme/ui`. Archon tells the agent to name what the question is about, so that the same thing gets the same name in every run.

`name` is then a required field of each question. It is `null` when no name fits. Two questions of a run with the same name fail the run, and the error names it.

The next stage finds the answer by the name. Here the rule passes `decisions: { answers: true }`:

```yaml
inputs:
  decisions: { required: true, description: The answers just given. }
nodes:
  - id: route
    runtime: bun
    script: |
      import { emit, input } from 'archon:script';
      const route = JSON.parse(input('decisions')).find(answer => answer.name === 'route');
      emit({ route: route?.option?.id ?? null });
```

`{ item: answers }`, `history_of` and `item()` carry the name too. The text that commands print, the console and comments show the question, not the name.

### Ask in the middle of a run

To ask in the middle of a run, use a [wait](/guides/waits/). Prefer an ask.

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
- The landing branch is where the item's change goes. New runs on the item and its parts start from it and get it as `$BASE_BRANCH`. `--from` creates it on the remote first. Without it, nothing checks that the branch exists, and a later run is refused when it does not.

A `run_ended` rule with `linked: { kind: part_of, holder: to }` starts its stage on the order each time a part ends with the outcome. Archon does not count parts. The stage ends early when the order is not ready.

## Decide and correct by hand

| You want | Command |
|---|---|
| Say that nothing more will happen on an item | `archon item end` |
| Record a decision nobody asked for, which later stages read with the answers | `archon ruling record` |
| Record a merge that happened after the item's last run | `archon item merge-record` |
| Let Archon see how a pull request merged | `archon item change-record` |
| Change the models or config for the item's next runs | `archon workflow config` with `--item`. Without it, every open item of the project changes |
| Start an issue by its address | `archon item order --url <issue-url>` |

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
