---
title: Items, stages and bindings
description: How a workflow pack moves one piece of work through stages - items, outcomes, asks, bindings, earlier results and limits - using the bundled sdlc-reference pack as the example.
category: guides
area: workflows
audience: [user]
status: current
sidebar:
  order: 1
---

A workflow pack that carries work from start to finish is a set of stages that never call each other. Each stage is one workflow that runs on an item and ends with an outcome. The engine records that outcome on the item, and a binding in the pack decides which stage starts next. When a stage needs a decision it cannot make, it ends with an ask on the item, and the answer starts the next stage.

This page explains that model with one worked example: the [`sdlc-reference` pack](/reference/sdlc-workflows/) Archon bundles, which turns a labelled issue into a merged pull request in five stages. Open [`.archon/workflows/sdlc-reference/`](https://github.com/coleam00/Archon/tree/dev/.archon/workflows/sdlc-reference) beside this page. Each section links to the reference that holds every field and rule.

## The pieces

| Piece | What it is | In the reference pack |
|---|---|---|
| Item | The durable thing runs are about, named by a key within a project | `issue-42` for issue 42 |
| Stage | A workflow that runs on an item and ends with an outcome | `archon-triage`, `archon-plan`, `archon-build`, `archon-review`, `archon-land` |
| Outcome | The value a completed run ends with, declared in `returns:` | `planned`, `built`, `approve`, `return`, `merged` |
| Ask | A decision a completed run leaves on its item for an operator | "Take the change with two open findings, or send it back?" |
| Binding | A declaration in `.pack/pack.yaml` of what starts a stage | `build-after-plan` starts `archon-build` when a plan run ends `planned` |

The stages of the reference pack connect like this:

```text
label archon-triage → triage ─plan→ plan ─planned→ build ─built→ review ─approve→ land ─merged→ done
                      triage ─build→ build
                                     build ─replan→ plan
                     review ─return→ build,  land ─return→ build
```

## An item

An [item](/reference/cli/#items) is a key, such as `issue-42`, within a project. The engine gives the key no meaning. It is created the first time a run or a start names it, and every run on it is part of its history: its runs, the asks they left, the answers, and whether its change merged.

A run is on an item when you start it with `--item`, or when a binding puts it there:

```bash
archon workflow run archon-triage --item issue-42 --input issue=42
```

In the pack, the label binding maps the item from the event, `item: { field: subject.number, prefix: issue- }`, and every later stage starts on the item of the run that started it. One item has at most one active run of a given workflow at a time.

Read an item with `archon workflow runs --item issue-42`: its runs in order, what started each one, the asks still open and the answers given.

## A stage ends with an outcome

A stage declares what the engine reads from its result in `returns:`. This is `archon-triage`:

```yaml
returns: { node: triage, outcome: outcome, asks: asks, ends: [questions, blocked, close], summary: summary }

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
- `outcome` names a required property of that output: a string with an `enum`, or a boolean. The run completes with its value, written in the same write that completes the run. The engine validates the output against the schema, so a run cannot end with an outcome the workflow did not declare.
- `asks` names the property that holds the run's asks. The engine adds its schema to the node's `output_format`, so the workflow does not declare it.
- `ends` lists the outcomes after which the item is finished. Triage ends the item when it asks the issue's author questions, finds it blocked, or closes it. Land ends it on `merged`.
- `summary` names a string property an operator sees when the item stops, and that an end gives as its reason.

After a run completes, one of four things holds for its item:

1. A binding starts the next stage. `plan` from triage starts `archon-plan`.
2. The outcome is in `ends`, so the item is finished.
3. The run left an ask, so the item waits for its answer.
4. None of these. The item is stopped, and [`archon workflow attention`](/reference/cli/#workflow-attention) lists it as `stopped` with the stage, its outcome and its summary until a new run starts on the item or someone ends it with [`archon workflow end`](/reference/cli/#workflow-end).

A failed or cancelled run has no outcome and starts nothing. A failed run also leaves its item stopped, and `archon workflow attention` gives the command that starts it again.

Reference: [`returns:`](/reference/workflow-language/#workflow-signature-inputs-returns-and-inputs), [when nothing follows a run](/guides/workflow-triggers/#when-nothing-follows-a-run).

## Asks and answers

A stage never pauses to wait for an operator. When finishing its work needs a decision that is not its own, it finishes, puts the decision in its `asks` property and ends. In the reference pack every stage can end with the outcome `ask` for this. The outcome name is the pack's choice; what makes it an ask is the entry in `asks`.

An ask holds a `question`, its `context`, two to four `options` (each with an `id`, what it `does` and what it `cost`s), a `recommendation` and the `artifacts` to read. The schema's descriptions tell the model when an ask is justified, so the prompt does not need to.

When the ids of the options decide what starts next, the workflow owns them in `returns.options`. Then the model writes no options and can only recommend a declared id. `archon-review` declares three:

```yaml
returns:
  node: verdict
  outcome: outcome
  asks: asks
  summary: summary
  options:
    - { id: send-back, does: 'The builder continues the change with your answer and the review report, and it is reviewed again.', cost: 'One more build and review round.' }
    - { id: take-as-is, does: 'The change goes to the land stage as it is, with the open findings named in the review.', cost: 'The findings stay in the change.' }
    - { id: stop, does: 'Nothing more runs. An operator finishes or closes the change by hand.', cost: 'The item stops here unless someone takes it on.' }
```

Every ask also offers the reserved option `other`, answered with text.

When the run completes, each ask opens on the item and appears in `archon workflow attention` with a ref such as `ask:<id>`. An operator answers or withdraws it:

```bash
archon workflow attention
archon workflow answer --ref ask:<id> --choose send-back --text "Fix the null check first"
archon workflow answer --withdraw ask:<id>
```

When every ask a run left is answered or withdrawn, the set is settled, and an `asks_settled` binding can start a stage with the answers. A later completed run of the same workflow on the item replaces the asks it left that are still open.

Reference: [asks](/reference/workflow-language/#asks-decisions-a-run-leaves-on-its-item), [declared options](/reference/workflow-language/#declared-options-one-set-for-every-ask), [`workflow answer`](/reference/cli/#workflow-answer).

## Bindings connect the stages

The workflows never name each other. The pack's `.pack/pack.yaml` declares, under `bindings:`, what starts each stage. A declaration starts nothing by itself: [`archon pack bindings`](/reference/cli/#pack-bindings) turns it into trigger files for one repository, and the operator registers them. Every binding names the `workflow` it starts and its `inputs`, and takes one of these forms:

| Form | Starts the stage when | In the reference pack |
|---|---|---|
| `event:` | A source plugin's event matches, such as a label added on GitHub | `triage-on-label` |
| `run_ended:` | A run of a pack workflow completes on an item with the named outcome | `plan-after-triage`, `build-after-plan`, `review-after-build` |
| `asks_settled:` | The asks a run of a pack workflow left on an item are settled | `triage-after-answers`, `build-after-review-answers` |

A binding can also run on a clock (`schedule:`) or only when fired (`archon trigger fire`); the reference pack uses neither. See [pack bindings](/reference/workflow-language/#pack-bindings) for all forms.

### An outcome starts the next stage

```yaml
build-after-plan:
  workflow: archon-build
  resource: sdlc-build
  capacity: 3
  overlap: queue
  run_ended: { workflow: archon-plan, outcome: planned }
  inputs:
    issue: { input: issue }
    repo_host: { repo: host }
    repo_path: { repo: path }
    answers: { item: answers }
```

The started run is on the same item. Its inputs come from the binding:

- `{ input: issue }` passes one of the ended run's own inputs.
- `{ repo: host }` and `{ repo: path }` are filled from `--repo` when `archon pack bindings` writes the file.
- `{ item: answers }` passes every answer given on the item so far, so no stage asks again what was decided.
- `{ result: "" }` passes the ended run's whole result, or a JSON Pointer into it. The bindings back to the builder use it as `returned`, so the builder reads what the review or land stage found.

The start is written in the same transaction that completes the run, so a completed run never loses the start it owes.

Reference: [start a stage when a run on an item ends](/guides/workflow-triggers/#start-a-stage-when-a-run-on-an-item-ends).

### An answer starts a stage, chosen by option

The review's two options that continue the change each have a binding (resources and inputs left out here):

```yaml
build-after-review-answers:
  workflow: archon-build
  asks_settled: { workflow: archon-review, settled: answered, option: send-back, checkout: asking-run }
land-after-review-answers:
  workflow: archon-land
  asks_settled: { workflow: archon-review, settled: answered, option: take-as-is, checkout: asking-run }
```

`settled: answered` matches a set in which at least one ask was answered. With `option`, the binding starts only when every answered ask chose that option. `stop` has no binding, so choosing it starts nothing, and the answer says so. A binding without `option`, such as `plan-after-answers`, starts the same stage again with the answers.

Reference: [start a stage again when its asks are answered](/guides/workflow-triggers/#start-a-stage-again-when-its-asks-are-answered), [a different stage for each option](/guides/workflow-triggers/#start-a-different-stage-for-each-option).

### The change stays on one branch

`checkout: ended-run` on a `run_ended:` binding, or `checkout: asking-run` on an `asks_settled:` binding, starts the stage in the checkout the earlier run left: its branch, at the commit it ended on. From build on, every stage of the reference pack starts this way, so review and land judge the commit the build pushed. A stage that declares `mutates_checkout: false`, such as review, works in its own copy cut at that commit. With `checkout`, leave `isolation` out: the engine picks the start's checkout.

Reference: [work in the checkout the ended run left](/guides/workflow-triggers/#work-in-the-checkout-the-ended-run-left), [the checkout the asking run left](/guides/workflow-triggers/#work-in-the-checkout-the-asking-run-left).

### Every way back has a limit

A change that review returns to build, and build returns to review, would loop forever without a cap. `limit` caps how many times one binding starts its stage on one item:

```yaml
build-after-review:   # resource and inputs left out
  workflow: archon-build
  limit: { starts: 3, reset_on: archon-plan }
  run_ended: { workflow: archon-review, outcome: return, checkout: ended-run }
```

`reset_on` starts the count again when a run of that workflow completes on the item, here a new plan. Past the limit, admission refuses the start, and `archon workflow attention` lists the item as `stopped`, naming the limit. An operator then decides: start the stage by hand, or end the item. An `asks_settled:` binding with `grants: <binding id>` allows that binding one more start each time it starts; the reference pack does not use it.

Reference: [limit how often a stage starts on an item](/guides/workflow-triggers/#limit-how-often-a-stage-starts-on-an-item).

### Resources decide how many run at once

Every binding names a `resource`, and runs that hold the same resource share its slots:

- `capacity` is how many runs hold the resource at once. The reference pack allows three runs each of triage, plan, build and review, and one land run, so each change is judged against a branch that already has the one before it.
- `overlap` decides what happens to a start while the resource is full: `queue` keeps it in order, `skip` drops it.

`archon pack bindings` writes the resource as `<pack>:<host>/<owner>/<name>:<resource>`, so two repositories never share a slot. The install config `concurrency.resources.<resource>` overrides a capacity. A workflow can also declare its own top-level `resource:`, which every run of it holds however it was started.

Reference: [choose a resource, capacity and overlap policy](/guides/workflow-triggers/#choose-a-resource-capacity-and-overlap-policy).

## A stage reads earlier results with `result_of`

A stage that needs what an earlier stage returned on its item declares an input with `result_of`, and no binding has to carry the value:

```yaml
inputs:
  plan:
    result_of: archon-plan
    description: The latest plan of the item.
  triage:
    result_of: archon-triage
    description: What triage concluded about the item.
```

When the run starts, the engine fills each `result_of` input it was not given with the result of the latest completed run of that workflow on the item, or `null` when there is none. The engine never falls back to an older run. In a pack, a bare name is the pack's own workflow. A supplied value, such as a binding's mapping or `--input`, wins.

Add `at: checkout` to read only the result that holds at the commit the run's checkout started on, as `{ commit, result }`.

Reference: [reading an earlier run's result](/reference/workflow-language/#reading-an-earlier-runs-result).

## One agent session across rounds with `context: same`

The build's first round and every fix are the same node:

```yaml
- id: build
  command: build
  context: same
```

`context: same` continues the session this node last had on the item, so a fix starts with everything the builder already learned. A provider that cannot resume a session cannot use it, and a node whose provider or model changed since then starts fresh, with a notice.

Reference: [continuing a node's own session](/reference/workflow-language/#continuing-a-nodes-own-session).

## Pack settings and forge needs

`.pack/pack.yaml` holds two more blocks besides `bindings:`.

`inputs:` declares the pack's settings. Every workflow of the pack reads them as `$INPUTS.<name>`. The reference pack has one:

```yaml
inputs:
  ci:
    type: enum
    values: [forge, none]
    default: forge
```

A project sets the value in `.archon/packs/<pack>.yaml`, under `settings:`. A setting has a `type` (`string`, `bool`, `enum` or `list`), and the engine checks the value against it when a run starts.

`forge:` lists the forge operations the pack's agents call, such as `pr.create` and `pr.merge`, and `repository` names the inputs that carry the repository a run acts on. Before a run of any workflow of the pack starts, the engine checks that the project's forge plugin offers every operation with a working credential.

Reference: [pack settings](/reference/workflow-language/#pack-settings), [pack forge needs](/reference/workflow-language/#pack-forge-needs).

## See it all

| To see | Run |
|---|---|
| The stages, their outcomes and the arrows between them, and the outcomes that start nothing | `archon pack graph sdlc-reference` |
| What needs an operator: asks, stopped items, refused starts | `archon workflow attention` |
| One item's runs, open asks, answers and queued starts | `archon workflow runs --item issue-42` |
| The workflows load, with a warning for each outcome that would stop an item | `archon validate workflows` |
| Problems in the registered trigger files, and the outcomes after which an item would stop | `archon trigger check` |

`archon pack graph` marks each arrow as active in this install or declared and inactive, so it also shows which bindings are not registered yet.

To build a pack of your own, copy the reference pack and follow its [README](https://github.com/coleam00/Archon/tree/dev/.archon/workflows/sdlc-reference).
