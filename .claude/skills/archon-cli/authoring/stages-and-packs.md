---
name: archon-cli-stages-and-packs
description: Write a stage that works on an item and the pack.yaml that chains stages with bindings. Read when a workflow should hand work to another, leave a decision for an operator, or run as part of a pack.
---

# Stages and packs

A pack carries one piece of work, an item such as `issue-42`, through stages. Each
stage is a workflow that ends with an outcome. Bindings in the pack's `.pack/pack.yaml`
start the next stage. Stages never call each other and never pause for an operator.

The model, with the bundled `sdlc-reference` pack as the example, is in the docs page
"Items, stages and bindings": `archon docs guides/items-and-stages`, or
https://archon.diy/guides/items-and-stages/. Read it before writing a pack. Copy
`.archon/workflows/sdlc-reference/` rather than starting from nothing; its README says
how to make it yours.

## A stage

```yaml
name: acme-review
description: Review one built change. Starts when acme-build ends built.
model: ['@review', large]          # an alias, then a tier; never a model id
mutates_checkout: false            # it reads the checkout and changes nothing
inputs:
  issue: { description: The issue number. }
  answers: { default: "None.", description: Every answer on this item. }
  build: { result_of: acme-build, description: What the build returned. }
returns:
  node: verdict
  outcome: outcome                 # the field bindings route on
  asks: asks                       # the engine adds this property's schema; do not declare it
  summary: summary                 # what an operator sees if the item stops
  options:                         # optional: the ids every ask offers, when answers route
    - { id: send-back, does: 'The builder continues with your answer.', cost: 'One more round.' }
    - { id: take-as-is, does: 'The change goes on as it is.', cost: 'The findings stay.' }
nodes:
  - id: verdict
    command: review
    output_format:
      type: object
      additionalProperties: false
      properties:
        outcome: { type: string, enum: [approve, return, ask] }
        summary: { type: string }
      required: [outcome, summary]
```

- **Every ending is handled.** After a run completes, a binding starts the next stage,
  the outcome is in `returns.ends` (the item is finished), the run left an ask, or the
  item is `stopped` and `archon workflow attention` lists it. Decide which for every
  outcome in the `enum`.
- **A decision that is not the stage's own is an ask**, not a `wait:` node. The stage
  ends; the ask opens on the item; the answer starts the next stage through an
  `asks_settled` binding.
- **`result_of: <workflow>`** reads the latest completed result of that workflow on the
  item, or `null`. Prefer it to passing results through bindings.
- **`context: same`** on an agent node continues the session it last had on the item,
  so a fix round keeps what the first round learned.
- **A stage needs an item.** Run it by hand with
  `archon workflow run <stage> --item issue-42 --input issue=42`.

## The pack.yaml

```yaml
# .archon/workflows/acme/.pack/pack.yaml
inputs:                    # settings every workflow reads as $INPUTS.<name>
  ci: { type: enum, values: [forge, none], default: forge }
forge:                     # forge operations the agents call, checked before each run
  repository: { host: repo_host, path: repo_path }
  operations: [pr.view, pr.create, pr.merge]
bindings:
  review-after-build:
    workflow: acme-review
    resource: acme-review  # runs holding one resource share its slots
    capacity: 3
    overlap: queue
    run_ended: { workflow: acme-build, outcome: built, checkout: ended-run }
    inputs:
      issue: { input: issue }        # an input of the run that ended
      answers: { item: answers }     # every answer on the item
  build-after-review:
    workflow: acme-build
    resource: acme-build
    capacity: 3
    overlap: queue
    limit: { starts: 3, reset_on: acme-plan }   # every way back gets a limit
    run_ended: { workflow: acme-review, outcome: return, checkout: ended-run }
    inputs: &returned
      issue: { input: issue }
      answers: { item: answers }
      returned: { result: "" }       # the ended run's whole result
  build-after-review-answers:        # an operator chose send-back on a review ask
    workflow: acme-build
    resource: acme-build
    capacity: 3
    overlap: queue
    asks_settled: { workflow: acme-review, settled: answered, option: send-back, checkout: asking-run }
    inputs: *returned
```

A project sets settings in `.archon/packs/<pack>.yaml` under `settings:`. A label or
other forge event starts the first stage through an `event:` binding with
`item: { field: subject.number, prefix: issue- }`; copy `triage-on-label` from the
reference pack.

## Check the wiring

```bash
archon validate workflows                       # warns for each outcome that would stop an item
archon pack graph <pack>                        # stages, arrows, outcomes that start nothing
archon pack bindings <pack> --repo github.com/<owner>/<name>   # writes trigger files, registers nothing
archon trigger add <file>                       # register each run-ended and asks-settled file
archon trigger check
```

Field reference: `archon docs reference/workflow-language` (sections "Workflow
Signature", "Asks", "Pack settings", "Pack bindings") and
`archon docs guides/workflow-triggers`, or the same pages under https://archon.diy/.
