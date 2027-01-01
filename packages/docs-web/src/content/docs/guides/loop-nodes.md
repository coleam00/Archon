---
title: Repeat work in a loop
description: Read this when work in a workflow must repeat until something is true, such as tests passing, a review accepting or an operator agreeing.
category: guides
area: workflows
audience: [user]
status: current
sidebar:
  order: 14
---

A loop repeats work until a condition holds or the rounds run out. `loop:` repeats one prompt. `loop_group:` repeats several nodes together, such as build, test and review.

## Repeat one prompt

```yaml
name: change-until-green
description: Make a change and try again until the tests pass
nodes:
  - id: change
    timeout: 900000              # limits each until_bash check
    loop:
      prompt: |
        Make this change: $ARGUMENTS
        If $ARTIFACTS_DIR/test.log exists, the tests failed after your last try. Read it and
        fix the cause. Do not weaken a test.
      until_bash: bun run test > "$ARTIFACTS_DIR/test.log" 2>&1
      max_iterations: 3
```

Each round is a full agent turn. After it, `until_bash` runs in the checkout, and exit code 0 ends the loop. The agent does not see what the check printed, so write that to a file in `$ARTIFACTS_DIR`, as here. `command:` in place of `prompt:` names a [command file](/guides/authoring-commands/).

## Say when it is done

A loop needs at least one of these:

| The end is | Use |
|---|---|
| Something code can check | `until_bash` |
| A judgment the agent makes | `until_field`, on `loop:` only |
| An answer from an operator | A `loop_group` that ends in a question, as [below](#ask-between-rounds) |

`until_field` names a boolean of the node's `output_format`. It must be in `required`, and only the value `true` ends the loop:

```yaml
name: work-through-backlog
description: Work through the backlog file one entry at a time
nodes:
  - id: work
    output_format:
      type: object
      properties:
        done: { type: boolean }
        summary: { type: string }
      required: [done, summary]
    loop:
      prompt: |
        You are in a new session. Read BACKLOG.md, do the next open entry, commit it and mark it done.
        Set done to true only when no entry is open. Put what you did in summary.
      until_field: done
      max_iterations: 15
      fresh_context: true

  - id: report
    depends_on: [work]
    prompt: "Write a short report of this: $work.output.summary"
```

**Either condition ends the loop. One cannot overrule the other.** With both `until_field: done` and `until_bash: bun run test`, an agent that says it is done ends the loop while tests still fail. If the tests decide, declare only `until_bash`.

Let `until_bash` change nothing but files in `$ARTIFACTS_DIR`. It does not run in a round that `until_field` already ended. It has no time limit unless the node sets `timeout`.

## When the rounds run out

`max_iterations` is required. Reaching it fails the node. Set `on_exhausted: complete` when running out is a normal ending: the node then completes with the output of the last round, and a later node tests the field that never became true. [Two agents disagree, then an operator decides](/guides/agree-or-ask/) is a complete example. A round that fails still fails the node.

## What a loop gives back

The output is **the last round's only**. With `output_format` it is that JSON. To collect something from every round, have each round write to a file in `$ARTIFACTS_DIR`.

## What carries over between rounds

- `fresh_context: false` is the default: each round continues the agent's conversation. Use it when the agent should remember what it tried.
- `fresh_context: true` starts a new conversation each round. Use it for long loops. The prompt must then say where the work stands: a file, git, or `$LOOP_PREV_OUTPUT`, the output of the round before.

## Fields a loop reads

Of the agent fields, `loop:` reads `provider`, `model`, `pi`, `allowed_tools`, `denied_tools` and `output_format`. The rest of them, such as `mcp`, `skills`, `plugins`, `tools`, `hooks`, `effort` and `maxBudgetUsd`, are dropped with a warning. **So a loop has no cost cap of its own**: `max_iterations` is the limit. `agents:` fails to load. When a round needs those, use a `loop_group` with a `prompt:` node in it.

A failed round is retried like any agent node, also once when its output does not fit `output_format`, and a retry does not use up a round. `retry:` on the loop changes what is retried, with at most `on_error: schema_unmet`; `on_error: all` is refused. See [Failure and resume](/guides/failure-and-resume/).

`idle_timeout` counts per round.

## Repeat several nodes

```yaml
name: build-and-review
description: Build a change and review it until the review accepts
nodes:
  - id: rounds
    loop_group:
      max_iterations: 3
      until_bash: 'ready=$review.output.ready; [ "$ready" = true ]'
      nodes:
        - id: build
          context: same
          prompt: |
            Build this change: $ARGUMENTS
            Fix what the last review found, if anything: $LOOP_PREV.review.output.findings
        - id: test
          depends_on: [build]
          bash: bun run test > "$ARTIFACTS_DIR/test.log" 2>&1 && echo passed || echo failed
        - id: review
          depends_on: [test]
          context: fresh
          prompt: |
            Review the uncommitted change. The test suite $test.output.
            Set ready to true only when nothing must change.
          output_format:
            type: object
            properties:
              ready: { type: boolean }
              findings: { type: string }
            required: [ready, findings]

  - id: summary
    depends_on: [rounds]
    prompt: "Summarize the change for a pull request. The last review said: $rounds.output.findings"
```

- The nodes inside form their own graph and all run again each round. Their `depends_on` can name only each other. They can still read the output of nodes before the loop.
- `until_bash` is the only end condition. Assign a reference to a variable first and quote the variable, as above: `"$review.output.ready"` would compare a value with quote marks in it.
- `$LOOP_PREV.<id>.output` is a node's output in the round before. **It is empty in round one, and also after a round that skipped the node**, so empty does not mean "first round". To keep a value for longer, let a node that runs every round return it again. It works in prompts, command files, `when:` and `with:`.
- `$rounds.output` is the output of the node that nothing else inside depends on, here `review`.
- One failed node inside fails the whole loop. In the example the test node prints `failed` and exits 0, so the review still runs.
- `provider` and `model` on the loop are the defaults for the agents inside.
- `context: same` lets the builder continue its own conversation from round to round, and `context: fresh` gives each review a new one. [Sessions](/guides/sessions/) explains both.

A `loop_group` takes no `retry`, `output_format` or `until_field`: put them on the nodes inside. It can hold an `include:` but not a `workflow:` node.

## Ask between rounds

End the group in a [question](/guides/waits/). The run pauses there, and the next round reads the answer:

```yaml
name: release-notes
description: Draft release notes until an operator approves them
nodes:
  - id: notes
    loop_group:
      max_iterations: 5
      until_bash: 'decision=$review.output.decision; [ "$decision" = approve ]'
      nodes:
        - id: draft
          prompt: |
            Write the release notes for $ARGUMENTS.
            What to change in the last draft, if anything: $LOOP_PREV.review.output.text
        - id: review
          depends_on: [draft]
          wait:
            form: approval
            attention: "Approve these notes, or reject them and say what to change: $draft.output"
```

- The question must be the one last node, with every other node leading to it.
- `until_bash` must read the answer. Otherwise the answers never end the loop, and validation warns.
- `$notes.output` is the draft, not the answer.
- An answer always allows one more round, even past `max_iterations`. A question that [expired](/guides/waits/#when-nobody-answers-in-time) does not. Let `until_bash` accept `expired` if the loop should end on it.
- To ask only when needed, give the question a `when:` and let `until_bash` test a field of the work. An `until_bash` that reads a skipped question fails the loop.

## Pause a loop

`archon workflow pause --run <run-id>` takes effect between two rounds. The running round finishes, its completion check included, and the next one starts only after `archon workflow resume`. The loop then goes on as if it had not been paused: with the output and, unless each round starts fresh, the conversation of the finished rounds.

A loop inside a round of another loop, or inside an item of a list, does not stop by itself. It finishes with that round or item.

## Resume a failed loop

`archon workflow resume --run <run-id>` continues a `loop_group` in the round that stopped. Finished rounds stay done, and the unfinished one starts over. Used rounds still count, so a `loop_group` that failed because its rounds ran out fails again at once. To start it again from round one, resume with [`--rerun`](/guides/failure-and-resume/#run-a-completed-node-again) on a node before the loop, if that node can run again. Or raise `max_iterations` in the workflow and use `archon workflow restart`.

A `loop:` that failed or whose process died starts again at round one. It runs, and pays for, all its rounds again.

## Test a loop

A fixture gives each round its own output with `iteration-stubs`. Without `exec-code: true`, `until_bash` does not run and the loop is taken as done after round one. See [Test a workflow](/guides/testing-workflows/).
