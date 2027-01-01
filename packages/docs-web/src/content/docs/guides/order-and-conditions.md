---
title: Order, conditions and joins
description: Read this when nodes should run in parallel and be joined, or when a node should run only sometimes, after a failure, or after branches that may not run.
category: guides
area: workflows
audience: [user, operator]
sidebar:
  order: 10
---

`depends_on` sets the order, `when:` decides whether a node runs, and `trigger_rule` decides what it needs from the nodes before it. A node that does not run is skipped, and by default so is everything that depends on it.

```yaml
name: check-and-fix
description: Run the tests, fix them if they fail, then report
nodes:
  - id: test
    bash: |
      if npm test >&2; then echo '{"passed":true}'; else echo '{"passed":false}'; fi
    output_format:
      type: object
      properties: { passed: { type: boolean } }
      required: [passed]

  - id: fix
    depends_on: [test]
    when: "$test.output.passed == false"
    prompt: The tests fail. Find the cause and fix it.

  - id: report
    depends_on: [test, fix]
    trigger_rule: none_failed_min_one_success
    prompt: Say in two sentences what changed on this branch.
```

Archon runs the graph in layers. Nodes whose dependencies are all in earlier layers form the next one and run at the same time, in the same checkout. If two of them write files, put one after the other. Nodes that only read can each get [a copy of their own](/guides/worktrees/#read-only-nodes-side-by-side). **A layer starts only when the whole layer before it has ended,** so a node can wait for a slow node that it does not depend on.

Two reviewers at the same time, and a third agent that decides:

```yaml
name: two-reviews
description: Review a change twice in parallel, then decide
mutates_checkout: false
nodes:
  - id: code
    prompt: Review the last commit for bugs.
  - id: tests
    prompt: Review whether the tests of the last commit prove its change.
  - id: decide
    depends_on: [code, tests]
    prompt: |
      Say whether this change is ready, and why.
      $code.output
      $tests.output
```

## Choose a join

`trigger_rule` looks at how the nodes in `depends_on` ended:

| Value | The node runs when |
|---|---|
| `all_success` (default) | all completed |
| `one_success` | at least one completed |
| `none_failed_min_one_success` | none failed, and at least one completed. Skipped by a condition is fine |
| `all_done` | all have ended, however |

**After an optional node, also depend on one that always runs.** In the example, `report` depends on `test` as well as `fix`. With `depends_on: [fix]` alone, nothing completed when `fix` is skipped, so `report` would never run then. Validation warns about this case.

Use `all_done` for a node that must also run after a failure, such as a cleanup or a report. The run still ends as failed. That node cannot read the output of the node that failed; see [passing data](/reference/variables/#read-another-nodes-output).

To run the same work once per item of a list, see [composition](/guides/composition/#run-once-per-item-of-a-list). Its `join` is a different setting, with a different default.

## Write a condition

```yaml
when: "$classify.output.kind == 'bug'"
when: "$score.output.value >= 80"
when: "$INPUTS.mode != 'fast' && $check.output.ok == true"
```

- The left side is a node's output or field, or an input. The right side is a text in quotes, a number, `true` or `false`. A reference on the right is plain text.
- The operators are `==`, `!=`, `<`, `>`, `<=` and `>=`.
- `&&` binds before `||`. There are no parentheses: write `a && (b || c)` as `a && b || a && c`.
- In the body of a `loop_group`, `$LOOP_PREV.<id>.output.<field>` reads the round before.

For anything more complex, compute a decision in a `script` node and compare that.

What happens when it does not fit:

| Case | Result |
|---|---|
| The condition is false | The node is skipped |
| `<` or `>` on something that is not a number | That comparison is false |
| The field or input does not exist, or is a list or an object | The node fails |
| The node it reads failed | The node fails |
| The syntax is wrong | The workflow does not load |

### Compare a field, not prose

A condition on the whole output of an agent does not load:

```yaml
when: "$analyze.output == 'BUG'"
```

The agent may write "This is a bug.", and the node would be skipped without an error. Give the agent an [`output_format`](/guides/results/) with an `enum` and compare the field. For a `loop_group`, compare a field of its last node, such as `$rounds.output.ready == true`. Whole output of a `bash` or `script` node is fine, because you control what it prints.

## End a run early

```yaml
- id: stop
  depends_on: [classify]
  when: "$classify.output.kind == 'question'"
  cancel: This is a question, not a change.
```

`cancel:` ends the run with this reason and stops the nodes running beside it in its layer. It cannot start before the layer before it has ended, so a slow node there still finishes and costs money. To avoid that, give the slow node a `when:` on the same decision. The run's status is `cancelled`, and you cannot resume it. `archon workflow run` still exits 0, because the workflow chose this end. If the run should count as finished work instead, end it with a normal node and an [outcome](/guides/results/#give-the-workflow-a-result).
