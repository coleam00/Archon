---
title: Asking for an Answer
description: Pause a workflow until it gets an answer with wait attention forms, and rewrite the approval gates and interactive loops that 0.20 removed.
category: guides
area: workflows
audience: [user]
status: current
sidebar:
  order: 4
---

A workflow that needs input pauses at a `wait: attention` node. The run stops,
the question waits in the attention queue, and the run continues once someone
answers it in the form the node declares. Archon does not route the question or
care who answers: a person in the console or chat, an agent through the CLI, or a
handler workflow all use the same answer channel.

Use it to review a generated plan before expensive work, to pick between options
an agent produced, or to collect instructions mid-run.

## Quick start

```yaml
name: plan-review-implement
description: Plan, pause for review, then implement

nodes:
  - id: plan
    prompt: |
      Analyze the codebase and create a detailed implementation plan.
      $USER_MESSAGE

  - id: review
    depends_on: [plan]
    wait:
      form: approval
      attention: |
        Review the plan before implementation starts:

        $plan.output

  - id: stop
    depends_on: [review]
    when: "$review.output.decision == 'reject'"
    cancel: The plan was rejected.

  - id: implement
    depends_on: [review]
    when: "$review.output.decision == 'approve'"
    prompt: |
      Implement the plan. Reviewer notes: $review.output.text
      $plan.output
```

When execution reaches `review`, the run pauses and the question is sent to the
conversation that started it. The pause is durable: it waits in the attention
queue until it is answered or its [deadline](#when-nobody-answers-in-time) passes,
whether the CLI followed the run, it started with
`--no-follow`, from the web console, or from a trigger. If the notice cannot be
delivered, the run still waits; the failed delivery is logged and recorded on
the run as a `pause_notice_undelivered` event. When web push is configured, the
owner of a run on a chat platform is then notified by push instead, once per pause.

`reject` is an answer like any other and never cancels the run by itself. The
`stop` node is what ends it; leave it out when a rejection should continue
somewhere else. A run ended by its `stop` node is recorded `cancelled`, but it is
not a failure: the Web UI labels the run `Ended by the workflow`. A followed
`archon workflow run` exits 0 for it and prints `Ended by the workflow at node ...`.

## Forms

`form` fixes what the wait accepts and what the next node reads:

| Form | Answer accepted | The next node reads |
|---|---|---|
| `message` (default) | free text, which may be empty | `{ text }` |
| `approval` | `approve` or `reject`, plus optional text | `{ decision, text }` |
| `select` | exactly one declared option id, plus optional text | `{ decision, text }` |
| `multi_select` | one or more distinct declared option ids, plus optional text | `{ decisions, text }` |

`select` and `multi_select` declare `options`, literally or as one whole
reference to an upstream output:

```yaml
- id: choose-base
  depends_on: [plan]
  wait:
    attention: "Which branch should the fix target?"
    form: select
    options:
      - { id: use-main, label: "Base on main" }
      - { id: use-dev }
```

The attention message accepts runtime references (`$plan.output`, `$INPUTS.x`).
See [Attention waits](/reference/workflow-language/#attention-waits) for the full
rules on forms, options and output.

## Answering

Every surface accepts the same answers. An undeclared option is refused on every
surface and the run stays paused.

- **CLI**: [`archon workflow answer --ref <ref>`](/reference/cli/#workflow-answer),
  with the ref `archon workflow attention <run-id>` prints, `<run-id>:<occurrence>`.

  ```bash
  archon workflow answer --ref <ref> --choose approve --text "Looks good"
  archon workflow answer --ref <ref> --choose reject --text "Needs tests"
  archon workflow answer --ref <ref> --choose use-dev
  ```

- **Chat**: say what you want in the conversation. The chat agent reads the
  open question and your full message, and answers through its `attentionAnswer` tool
  only when your message clearly is one. A continuation host (the server, or
  `archon workflow wake`) then continues the run. Slack's decision buttons answer
  by the same ref. A question or an
  ambiguous message leaves the run paused.
- **Web console**: open the paused run; it shows the question and the form's
  choices.
- **HTTP**: `POST /api/attention/answer` with `{ ref, choose?, text? }`.

The ref names the pause it was handed out for, so an answer to an earlier pause
of the same run is refused. An answer only records the decision: `archon serve`
or `archon workflow wake` continues the run, or `archon workflow resume --run <run-id>`
continues it by hand. Attention waits are not supported in container-isolated workflows.

Continuing after an answer picks the run up where it paused. Nodes that completed
replay their results, and a node that failed before the pause replays its failure
instead of running again, because the run had already moved past it. On the first
answer, if the question the wait would ask now differs from the one that was answered,
the wait discards the answer and asks again. Its notice names the changed dependencies
when the engine can identify them; otherwise it gives a generic notice that the
question changed. After one re-ask, the next answer is accepted even if the question
changes again. See [attention waits](/reference/workflow-language/#attention-waits).

## Reading the answer

Downstream nodes read the answer as `$<wait-id>.output.decision`,
`$<wait-id>.output.decisions` and `$<wait-id>.output.text`, depending on the
form. Every form records the answer's text, so there is nothing to opt into.

Route on the decision with `when:`:

```yaml
- id: implement
  depends_on: [review]
  when: "$review.output.decision == 'approve'"
  prompt: "Implement the plan. Notes: $review.output.text"
```

## When nobody answers in time

An `approval` or `select` question may set `deadline_ms`. When it passes, the engine
answers `expired` and the run goes on along that route. A reminder, a next question and
a fallback are ordinary steps after it:

```yaml
name: ask-about-rollback
description: Ask whether to roll back, remind once, and roll back when nobody answers

nodes:
  - id: first
    wait:
      attention: "Checkout errors are rising. Roll back the release?"
      form: approval
      deadline_ms: 3600000          # one hour

  - id: remind
    depends_on: [first]
    when: "$first.output.decision == 'expired'"
    bash: echo "Nobody has answered about the rollback yet"   # send your reminder here

  - id: second
    depends_on: [remind]
    wait:
      attention: "Second request: roll back the release? It rolls back by itself in 30 minutes."
      form: approval
      deadline_ms: 1800000          # 30 minutes more

  - id: roll-back
    depends_on: [first, second]
    trigger_rule: none_failed_min_one_success
    when: "$first.output.decision == 'approve' || $second.output.decision == 'approve' || $second.output.decision == 'expired'"
    bash: echo "Rolling back"
```

- A deadline passes only while something continues waiting runs: `archon serve`, or
  `archon workflow wake` with `--watch` or on a schedule. Without one the question stays
  open, and attention lists the run under
  [`no_waker`](/getting-started/operate/#find-the-runs-that-need-you) once it is overdue.
- The first of an answer and the expiry counts. An answer just after the deadline still
  counts when no expiry is recorded yet.
- Claiming the question does not stop its deadline.
- Nobody can choose `expired`, and an option cannot take that id on a question with a
  deadline. The record says that the engine answered: `via` is `engine`.
- In a [`loop_group`](#rework-until-approved), an answer allows one more round past
  `max_iterations`, but an expiry does not. Let `until_bash` accept `expired` where the
  loop should end on it.
- An Archon older than this feature that shares the database drops the deadline when it
  changes a label on the open question. Update every binary first.

## Rework until approved

To revise and ask again, put the work and the question in a `loop_group` whose
body ends in the wait. The next iteration reads the previous answer as
`$LOOP_PREV.<wait-id>.output`, and `until_bash` ends the loop on approval:

```yaml
- id: refine-plan
  depends_on: [plan]
  loop_group:
    max_iterations: 3
    until_bash: 'decision=$review.output.decision; [ "$decision" = "approve" ]'
    nodes:
      - id: revise
        prompt: |
          Improve this plan: $plan.output
          Feedback on the previous revision, if any: $LOOP_PREV.review.output.text
      - id: review
        depends_on: [revise]
        wait:
          form: approval
          attention: |
            Review the revised plan:

            $revise.output
```

The wait must be the body's sole terminal sink. The loader warns when
`until_bash` does not reference the wait's output, because the loop would then
ignore every answer. See
[Pausing to ask inside the body](/guides/loop-nodes/#pausing-to-ask-inside-the-body)
for how a paused loop group continues.

## Engine-initiated pauses

Two pauses are created by the engine, not authored:

- **Container write-back**: a container run pauses at an attention wait
  before applying its changes to the checkout. Answering `apply` writes the overlay
  to the live folder and `discard` drops it. See
  [Container isolation](/guides/container-isolation/).
- **A parent blocked on a `workflow:` child**: the child run pauses with its own
  question. Answer the child by its own ref (`archon workflow answer --ref <ref>`,
  with the ref `archon workflow attention` lists for the child); answering the
  parent is refused with a redirect to the child, and the parent continues when
  the child finishes.

## The removed approval gate

`approval:` gates, loop and `loop_group` `interactive:` gates, and workflow-level
`interactive:` were removed in 0.20. A workflow that declares any of them fails
to load, and the error names the replacement: an attention wait, plus a
`cancel:` node where a reject should end the run. The old gate's reject cancelled
the run; a reject at an attention wait continues with `decision: reject`, so add
the `cancel:` node wherever rejecting should stop.

A container-isolated run refuses any `wait:` node before it starts, so a
container-isolated workflow has no authored pause in 0.20.

A run an older version paused at an old gate is not continued. Attention lists it
as needing the operator, with the reason and `archon workflow abandon --run <run-id>`.
Finish or abandon such runs before upgrading; see
[Upgrading to 0.20](/upgrading/0-20/).

For repeated rework, see [Rework until approved](#rework-until-approved).

A plain gate, before and after:

```yaml
# Before: reject cancels the run
- id: review
  depends_on: [plan]
  approval:
    message: "Review the plan."
    capture_response: true

# After: the decision is routed explicitly
- id: review
  depends_on: [plan]
  wait:
    form: approval
    attention: "Review the plan."

- id: stop
  depends_on: [review]
  when: "$review.output.decision == 'reject'"
  cancel: The plan was rejected.
```

Nodes that depended on the gate and should only run on approval need
`when: "$review.output.decision == 'approve'"`. A downstream reference to
`$review.output` from a `capture_response` gate becomes `$review.output.text`.
An `on_reject` rework becomes a `loop_group` whose body ends in the wait, as in
[Rework until approved](#rework-until-approved).

A gate with authored decisions maps one to one:

```yaml
# Before
approval:
  message: "CI failed. What next?"
  decisions:
    - { id: rerun-ci, label: "Re-run CI" }
    - { id: give-up }

# After
wait:
  attention: "CI failed. What next?"
  form: select
  options:
    - { id: rerun-ci, label: "Re-run CI" }
    - { id: give-up }
```

### Dry runs and fixtures

`archon workflow dry-run` pauses the simulation at an attention wait, unless
the stubs give the wait node a value: that stub stands in for the answer and must
match the form's output, for example `review: { decision: approve, text: "" }`. On a
question with a deadline, `{ decision: expired, text: "" }` takes the route of a
question nobody answered.
