---
title: Ask at the end of a stage
description: Read this when a workflow should end with a question and its answer should start the next stage.
category: guides
area: workflows
audience: [user, operator]
sidebar:
  order: 21
---

When a [stage](/guides/items-and-stages/) needs a decision that is not its own, it finishes, puts the question in its `asks` and ends. The questions open on the item when the run completes, and a failed run opens none. So the run must be on an item: a start without one is refused, and a `workflow:` child opens no questions. Nothing runs or waits until an operator answers, or a [deadline](#set-a-deadline) passes.

To ask in the middle of a run, use a [wait](/guides/waits/). Prefer an ask.

## Ask

Name the field that holds the questions: `returns: { node: verdict, asks: asks }`. Archon adds their shape to the node's `output_format` and tells the agent what an ask is for. A stage that ends in a `bash:` or `script:` node prints that shape itself:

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

All five fields are required, and no others are allowed, except the `name` [below](#name-the-questions). To recommend nothing, set `option` to null and say why. Leave `options` out only when the workflow [declares them](#fix-the-options).

`artifacts` names the files of this run that the operator should read, each as an [artifact pointer](/guides/results/#return-a-large-file). The console opens them beside the answer buttons, and every other surface lists them. A question that pauses a run can [name files too](/guides/waits/#name-the-files-to-read).

Do not write an option with the id `other`: Archon adds that answer itself. A question that breaks a rule on this page fails the node that wrote it, and none opens. An agent on Codex or Pi is [asked to correct it](/guides/results/#what-happens-when-the-output-does-not-fit) first.

```bash
archon workflow attention
archon workflow answer --ref ask:<id> --choose send-back --text "Fix the null check first"
archon workflow answer --ref ask:<id> --choose other --text "Split it in two"
archon workflow withdraw --ref ask:<id>
```

When every question of that run is answered or withdrawn, the `asks_settled` rules start the next stage with the answers. If a newer run of the same stage completes first, its questions replace the open ones.

## Fix the options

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

## Set a deadline

With `deadline_ms`, Archon answers the questions nobody has answered in time with `expired`. This stage asks for four hours:

```yaml
returns: { node: decide, asks: asks, deadline_ms: 14400000 }
```

A rule can start the next stage on that answer:

```yaml
  remind-after-silence:
    workflow: remind
    resource: remind
    overlap: queue
    asks_settled: { workflow: decide, settled: answered, option: expired }
```

- The time is one number for all questions of the run, counted from its completion. It cannot be changed later.
- **When some questions were answered and others expired, no rule with an `option` starts**, as for any mixed set. A rule without `option` starts.
- The first of an answer and the expiry counts. A late answer still counts until the expiry is recorded. A claim does not stop the clock.
- Nobody can choose `expired`, and no option of these questions can have that id.
- A deadline passes only while a [waker](/guides/starts/#who-starts-the-work) runs in the Archon home that ran the stage. Without one the questions stay open, and attention shows `no_waker`.
- While the item is [ended](/guides/items-and-stages/#decide-and-correct-by-hand), its questions do not expire. When work starts on it again, those past their deadline expire.
- An older Archon does not load a workflow with `deadline_ms` here, and never expires a question. Update every install on the database first.

A question that pauses a run can have [a deadline too](/guides/waits/#when-nobody-answers-in-time).

## Name the questions

A stage that acts on one answer should not look for it by the question's text, which the agent may word differently in the next run. Give the questions names:

```yaml
returns: { node: decide, asks: asks, names: [route, scope] }
```

- With a list, each question carries one of these names. They are kebab-case.
- With `names: true`, the run chooses each name, for questions about things known only at run time, such as one per package. A name is one line of at most 200 characters, such as `@acme/ui`. Archon tells the agent to name what the question is about, so that the same thing gets the same name in every run.

`name` is then a required field of each question. It is `null` when no name fits. Two questions with the same name fail the node that wrote them, and the error names it.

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

## Read the answers

A rule passes the answers on as `{ answers: true }`, a list with one entry per question:

```json
[{ "question": "Delete the old exports?", "closedAs": "answered",
   "answer": { "decision": "keep", "text": "Until June." },
   "option": { "id": "keep", "does": "Changes nothing." },
   "by": { "declared": "alice" }, "via": "cli", "at": "2027-03-01T08:00:00.000Z" }]
```

`by` is `{ "declared": <name> }` for an operator, `{ "userId": <id> }` for a signed-in or chat user, or `null`. Handle all three. A question with a [name](#name-the-questions) also has `name`. When `closedAs` is `withdrawn`, `answer` and `option` are `null`. `{ item: answers }` has these entries with a `workflowName`, and others with a `kind`, such as `ruling`.
