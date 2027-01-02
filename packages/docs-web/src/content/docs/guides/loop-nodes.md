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

A `loop:` repeats a list of nodes until a check passes or the rounds run out. The list can be one agent, or a small graph such as build, test and review.

The loop says how often: its nodes, when it stops, how many rounds, and what running out means. Each node inside is an ordinary node, with every field it has outside a loop.

## Repeat one agent

```yaml
name: change-until-green
description: Make a change and try again until the tests pass
nodes:
  - id: change
    timeout: 900000              # limits each until_bash check
    loop:
      max_iterations: 3
      until_bash: bun run test > "$ARTIFACTS_DIR/test.log" 2>&1
      nodes:
        - id: step
          prompt: |
            Make this change: $ARGUMENTS
            If $ARTIFACTS_DIR/test.log exists, the tests failed after your last try. Read it and
            fix the cause. Do not weaken a test.
```

Each round is a full agent turn. After it, `until_bash` runs in the checkout, and exit code 0 ends the loop. The agent does not see what the check printed, so write that to a file in `$ARTIFACTS_DIR`, as here.

## Say when it is done

`until_bash` is required, and it is the only thing that ends a loop early. What it looks at is up to you:

| The end is | Let `until_bash` |
|---|---|
| Something code can check | run that check |
| A judgment an agent makes | read a field of that agent's `output_format` |
| An answer from an operator | read the answer of a question at the end of the round, as [below](#ask-between-rounds) |

```yaml
name: work-through-backlog
description: Work through the backlog file one entry at a time
nodes:
  - id: work
    loop:
      max_iterations: 15
      fresh_context: true
      until_bash: 'done=$step.output.done; [ "$done" = true ]'
      nodes:
        - id: step
          prompt: |
            You are in a new session. Read BACKLOG.md, do the next open entry, commit it and mark it done.
            Set done to true only when no entry is open. Put what you did in summary.
          output_format:
            type: object
            properties:
              done: { type: boolean }
              summary: { type: string }
            required: [done, summary]

  - id: report
    depends_on: [work]
    prompt: "Write a short report of this: $work.output.summary"
```

- Assign a reference to a variable first and quote the variable, as here. Archon quotes a text it puts into a script, so `"$step.output.summary"` would hold quote marks.
- **Decide which word counts.** When the tests decide, do not also ask the agent whether it is done: with `[ "$done" = true ] || bun run test`, an agent that says so ends the loop while tests still fail.
- Let `until_bash` change nothing but files in `$ARTIFACTS_DIR`. It has no time limit unless the loop sets `timeout`.
- `until_bash` cannot read a node that was skipped in the round: that fails the loop. End the round in a `script` node that reads it with [`if_skipped`](/reference/variables/#bind-values-with-with), and check the output of that.

## When the rounds run out

`max_iterations` is required. Reaching it fails the loop. Set `on_exhausted: complete` when running out is a normal ending: the loop then completes with the output of the last round, and a later node tests the field that never became true. [Two agents disagree, then an operator decides](/guides/agree-or-ask/) is a complete example. A round that fails still fails the loop.

## What a loop gives back

The output is **the last round's only**, and it is the output of the node that nothing else inside depends on. In the example above `$work.output` is the output of `step`.

When that is one node, the loop also has its `output_format`. So a wrong field such as `$work.output.sumary` does not load, and [`returns:`](/guides/results/#give-the-workflow-a-result) can name the loop and take the `outcome`, `summary` or `asks` from its fields. When several nodes end the round, the loop has no format of its own.

To collect something from every round, have each round write to a file in `$ARTIFACTS_DIR`, or [bind all outputs of a type](/reference/variables/#collect-every-output-of-one-type).

## What carries over between rounds

- **The conversation.** `fresh_context: false` is the default: the first agent of a round continues the conversation of the round before. Use it when the agent should remember what it tried. `fresh_context: true` starts each round new. Use it for long loops. The prompt must then say where the work stands: a file, git, or an output of the round before.
- **Outputs.** `$LOOP_PREV.<id>.output` is what a node returned in the round before. **It is empty in round one, and also after a round that skipped the node**, so empty does not mean "first round". To keep a value for longer, let a node that runs every round return it again. It works in prompts, command files, `when:` and `with:`.
- **Files** in the worktree and in `$ARTIFACTS_DIR`. `$NODE_SCRATCH_DIR` is new for each node in each round.

[`context:`](/guides/sessions/) on a node inside chooses more exactly: `same` continues that node's own conversation, `fresh` starts a new one, and `{ resume: plan }` goes on from a node before the loop.

A node after the loop does not continue the loop's conversation by itself. `context: { resume: work }` does, when the round ends in one `prompt:` or `command:` node. Otherwise a node that continues by default goes on from the agent before the loop.

## Repeat several nodes

```yaml
name: build-and-review
description: Build a change and review it until the review accepts
nodes:
  - id: rounds
    loop:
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
- `$rounds.output` is the output of the node that nothing else inside depends on, here `review`.
- One failed node inside fails the round, and with it the loop. In the example the test node prints `failed` and exits 0, so the review still runs.
- `context: same` lets the builder continue its own conversation from round to round, and `context: fresh` gives each review a new one.

## Settings on the loop or on a node

`provider` and `model` on the loop are the defaults for the agents inside. Everything else about an agent's turn belongs on the node: its tools, `mcp`, `skills`, `hooks`, `output_format`, `maxBudgetUsd` and so on. `idle_timeout`, `allowed_tools`, `denied_tools`, `pi` and `retry` on a loop do not load. The other agent fields do nothing there, with a warning.

A failed node is [retried](/guides/failure-and-resume/#which-failures-are-retried) as outside a loop, also once when its output does not fit `output_format`, and a retry does not use up a round. The loop has no cost cap of its own: `max_iterations` is the limit, and `maxBudgetUsd` on a node counts per round.

A loop can hold an `include:` or another loop, but not a `workflow:` node.

## Ask between rounds

End the round in a [question](/guides/waits/). The run pauses there, and the next round reads the answer:

```yaml
name: release-notes
description: Draft release notes until an operator approves them
nodes:
  - id: notes
    loop:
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

`archon workflow resume --run <run-id>` continues a loop in the round that stopped. Finished rounds stay done, and the unfinished one starts over. Used rounds still count, so a loop that failed because its rounds ran out fails again at once. To start it again from round one, resume with [`--rerun`](/guides/failure-and-resume/#run-a-completed-node-again) on a node before the loop, if that node can run again. Or raise `max_iterations` in the workflow and start a new run with `archon workflow restart --run <run-id>`.

## Test a loop

A fixture gives each round its own output with `iteration-stubs`. Without `exec-code: true`, `until_bash` does not run and the loop is taken as done after round one. See [Test a workflow](/guides/testing-workflows/).
