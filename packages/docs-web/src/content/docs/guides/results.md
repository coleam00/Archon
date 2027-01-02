---
title: Results and structured output
description: Read this when a node or a workflow must return JSON, or point at a large file.
category: guides
area: workflows
audience: [user, operator]
sidebar:
  order: 9
---

A node returns text unless you give it an `output_format`. With one, the output must be JSON that fits the schema, or the node fails. Use it whenever another node, a condition or a caller reads the output as data.

```yaml
name: triage
description: Classify an issue and say what to do with it
returns: { node: classify, outcome: decision }
nodes:
  - id: classify
    prompt: |
      Read this issue. Say what kind it is and whether we should take it.
      $ARGUMENTS
    output_format:
      type: object
      properties:
        kind: { type: string, enum: [bug, feature, question] }
        decision: { type: string, enum: [accept, decline] }
        why: { type: string }
      required: [kind, decision, why]
      additionalProperties: false

  - id: reproduce
    depends_on: [classify]
    when: "$classify.output.kind == 'bug'"
    prompt: Reproduce the bug. The reason we took it is $classify.output.why
```

## Write the schema

`output_format` is a JSON Schema. The node that makes the value declares it, and nobody repeats it: a condition, a later node and a caller all read the producer's schema.

- Put every field that someone reads in `required`, and set `additionalProperties: false`. `archon validate workflows` warns about a schema that has neither.
- Use `enum` for a decision, so that a condition can compare it.
- **Codex needs every property in `required`,** at every level. For an optional value write `type: ["string", "null"]`. Codex also refuses `allOf`, `not`, `if`, `contains` and a few more. Archon says so before the run starts.
- `metrics` is a reserved field: it must hold [metric records](/guides/metrics/).

To use one schema in several workflows of a pack, save it as `.shared/schemas/verdict.yaml` in the pack and write `output_format: verdict`.

`archon workflow types <pack>` writes TypeScript types for every `output_format` in the pack, so a script does not repeat a schema. It looks for the pack in the project, then in `~/.archon/workflows/`. `--check` fails when the file is old.

## What happens when the output does not fit

Archon checks the output against the schema on every provider, before another node sees it. How hard the model is held to the schema, and what follows a miss, differs:

| Node | How the schema is applied | After a miss |
|---|---|---|
| Agent on Claude | Enforced while the model writes | When the output does not fit the schema, Claude itself tries again. When it breaks a rule that only Archon checks, for [asks](/guides/asks/) or [metric records](/guides/metrics/), Archon asks up to 3 times more, in the same session |
| Agent on Codex | Enforced while the model writes | Archon asks up to 3 times more, in the same session, so the agent keeps its work |
| Agent on Pi | Only asked for: the model is told to call a tool that takes the schema. The schema needs `type: object` at its root; validation does not check that | Archon asks up to 3 times more, in a new session with the prompt and the errors |
| `bash`, `script` | Not at all: you print it | None, also with `retry:`. The script is wrong |

Enforced is not a promise: a refusal or a cut-off reply can still miss the schema. Asking again does not use up a round of a loop, and its tokens count for the node. With `maxBudgetUsd`, each question gets only what is left of it. A Claude agent that ends without an answer, or whose own tries ran out, is not asked again in the session.

After that an agent node starts again once, with the files it changed still there. If that output does not fit either, the node fails. For more tries, set `retry: { max_attempts: 3, on_error: schema_unmet }`. For none, when what the node does outside the run must not happen twice, set `retry: { max_attempts: 2, on_error: transient }`. See [when a node fails](/guides/failure-and-resume/#retry-a-node). A reply cut off at the provider's output limit fails without another question or try, even when it is valid JSON: return less, or write a file.

A `bash` or `script` node must print exactly one JSON document on stdout. Send anything else to stderr:

```yaml
- id: count
  bash: |
    echo "counting" >&2
    printf '{"files": %d}' "$(git ls-files | wc -l)"
  output_format:
    type: object
    properties: { files: { type: integer } }
    required: [files]
```

## The right shape is not the truth

A schema cannot tell whether an answer is true. When it matters, let the agent quote its source, and let a script check that the quote is in there. That proves only that the words exist: "do not load the good rows" contains "load the good rows". So give a second agent, with [`context: fresh`](/guides/sessions/#choose), only the question, the answer and the paragraph around the quote, let it say whether that proves the answer, and let a script withhold what fails. [A complete example](/guides/checked-answer/) does this in four nodes.

## Read a field

`$classify.output.kind` reads a field in a prompt, a condition, a script or `with:`. `$review.output.finding.severity` goes deeper, through objects but not into arrays.

- A field that the schema does not declare is an error, when the workflow loads or at the latest when the node runs.
- A declared field that the output leaves out reads as empty text.
- Without an `output_format`, Archon reads the output as JSON when you ask for a field, and fails the reader if it is not JSON or lacks the field.
- A `loop:` gives the output of its last node in the last round, with its fields: `$rounds.output.ready`. When one node ends the round, the loop has that node's `output_format`, so an `outcome` can come from the loop too.

## Give the workflow a result

`returns: <node>` makes that node's output the result of the workflow. Without `returns:`, the result is the output of the last node.

```yaml
returns: { node: classify, outcome: decision }
```

`outcome` names the field that says how the run ended. It must be in `required`, and be one of:

- a string with an `enum`: the outcome is that value, such as `accept`;
- a boolean: `true` is the outcome `succeeded`, `false` is `failed`.

For a workflow that a rule of its pack starts, validation warns that an outcome "stops its item" when nothing follows it and [`stops`](/guides/items-and-stages/#a-stage-ends-with-an-outcome) does not list it.

The outcome and the run's status are separate. A run that worked through all its nodes is `completed`, also when its outcome is `decline` or `failed`. A run that failed, was cancelled or is paused has no outcome. To make a bad result fail the run, end a script with an error.

`archon workflow get <run-id> --json` has both: `outcome`, and the result under `result.value`. How a workflow that calls another reads its result is in [composition](/guides/composition/). The other keys of `returns` are for [items and stages](/guides/items-and-stages/).

## Return a large file

Write the file to `$ARTIFACTS_DIR` and return a pointer to it:

```yaml
- id: plan
  prompt: |
    Write a plan for this change to $ARTIFACTS_DIR/plan.md. $ARGUMENTS
    In your answer, set plan to
    { "type": "archon_artifact", "run_id": "$WORKFLOW_ID", "path": "plan.md" }.
  output_format:
    type: object
    properties:
      ready: { type: boolean }
      plan:
        type: object
        properties:
          type: { type: string, enum: [archon_artifact] }
          run_id: { type: string }
          path: { type: string }
        required: [type, run_id, path]
        additionalProperties: false
    required: [ready, plan]
    additionalProperties: false
```

Archon checks each such object when the node ends. The file must exist in this run's artifacts, and the path must be relative. If not, the node fails. Archon never opens the file for you: a later node of the run reads `$ARTIFACTS_DIR/plan.md`, and another program runs `archon workflow artifacts <run-id> plan.md`.

## Report on a failed run

When a node fails, the nodes after it are skipped, the `returns` node among them. To return something anyway, add a last node that always runs:

```yaml
name: failure-report
description: Return a report whether or not the work succeeded
returns: report
nodes:
  - id: work
    bash: exit 1
  - id: result
    depends_on: [work]
    bash: echo '{"ok":true,"summary":"Done"}'
  - id: report
    depends_on: [result]
    trigger_rule: all_done
    always_run: true
    runtime: bun
    with:
      result: { from: $result.output, if_skipped: "" }
    script: |
      import { input } from 'archon:script';
      console.log(input('result') || JSON.stringify({ ok: false, summary: 'A step failed.' }));
    output_format:
      type: object
      properties:
        ok: { type: boolean }
        summary: { type: string }
      required: [ok, summary]
```

The run still ends as `failed`, so it has no outcome. `always_run: true` makes the report again when you resume the run.
