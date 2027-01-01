---
title: Reuse workflows and fan out
description: Read this when you reuse a workflow inside another, start a child run, or run a workflow once per item of a list.
category: guides
area: workflows
audience: [user, operator]
sidebar:
  order: 17
---

There are two ways to use a workflow inside another. `include:` puts its nodes into your run. `workflow:` starts it as a child run of its own. Both can also run once per item of a list.

```yaml
name: ship
description: Implement a change, then review it
nodes:
  - id: build
    prompt: Implement this change and commit it. $ARGUMENTS
  - id: review
    include: review-change
    depends_on: [build]
    with: { style: strict }
  - id: fix
    depends_on: [review]
    when: "$review.output.ready == false"
    prompt: Fix what the review found. $review.output.notes
```

Here `review-change` is another workflow of yours, with an input `style` and a result with `ready` and `notes`.

## Choose

| | `include:` | `workflow:` |
|---|---|---|
| Runs | One: yours | Two: yours and the child's |
| Questions and pauses | On your run | On the child, answered there |
| Files, cost, log | Together | The child's own. Its cost also counts in yours |
| Worktree | Yours | Yours, or its own with `isolation: worktree` |
| Inside a `loop_group` | Yes | No |
| Inputs | `with:` | `with:`, or one text in `input:` |

**Use `include:` unless you need a separate run.** Use `workflow:` when the part must be answered, stopped or inspected by itself, needs its own worktree, or may pause while others go on.

Both name the workflow exactly, with no variables. Its result is `$<id>.output`: what its [`returns:`](/guides/results/#give-the-workflow-a-result) node gave. You cannot declare `output_format` on the calling node. You cannot read any other node of the included workflow.

## Include a workflow

The nodes are put in when your workflow loads, named `<include>__<node>`, such as `review__inspect`. You see these names in logs, stubs and `archon workflow get`. Includes can nest three levels deep.

**What comes along.** The nodes run on the `provider`, `model`, `effort` and other agent options of their own file. The included file's `worktree`, `container`, `budget`, `mutates_checkout`, `resource`, `observes` and `webSearchMode` are dropped: set them on the workflow you start. `archon validate workflows` says in an `INFO` line which ones that workflow does not set and what applies instead. It does not compare values, so a field you set yourself is not listed. Its `requires` counts for your run.

**Order.** A node that depends on the include waits for all of its last nodes. A `when:` on the include skips all of it. If both the include and its first node have a `when:`, and one contains `||`, the workflow does not load.

**Sessions.** The first agent node of an included workflow starts a new session.

### Pass values

Give each declared input in `with:`. A value may be a reference such as `$plan.output`, but the included workflow cannot refer to your nodes itself. Inside it:

- In a prompt or command file, use `$INPUTS.plan`.
- In bash, use `"$INPUTS_PLAN"` or `"$INPUTS.plan"`.
- In a script, use `input('plan')`.
- In `when:`, an input can only stand on the right: `when: "$probe.output == '$INPUTS.mode'"`. The other way round works in a workflow that runs by itself or as a child, but does not load in an include.

When the node behind a value may be skipped, pass `{ from: $fix.output.summary, if_skipped: "" }`. The included workflow can use such an input in prompts, `bash`, scripts and `with:`, not in `when:` or a loop's prompt.

## Start a child run

```yaml
- id: migrate
  workflow: migrate-module
  isolation: worktree
  depends_on: [plan]
  with: { plan: $plan.output }
```

- **The child pauses:** your run pauses too. Answer the child: `archon workflow attention` lists it. An answer is only recorded: `archon serve` or `archon workflow wake` then continues the child. Without one, run `archon workflow resume --run <child-run-id>`: the child, not your run. When the child ends, your run continues.
- **The child fails:** the node fails and so does your run. Resume your run, not the child. That runs the child's failed part again, from the child's workflow file as it is now, so you can fix that file first. If your run has its own worktree, fix it there: a resume does not read the project's copy. A child from an installed pack keeps the version your run started with. `retry:` is not allowed here. **What the child did stays**: its commits and files in a shared checkout, and everything it sent. Your run gets only the error, so look at the checkout before you report or go on.
- **You cancel or abandon your run:** its children end too.
- Children can start children, five levels deep. A workflow cannot start itself, directly or through another one: `archon validate workflows` reports it with the path, and a run refuses that start.
- The child is looked up when the node runs, so your run can write or fix its file first. `archon validate workflows` warns when that file does not load as it is now.

### Which checkout the child works in

By default a child works in your run's checkout and sees its uncommitted files. With `isolation: worktree` it gets a worktree and a branch of its own:

- The branch starts from the project's base branch. The child sees neither your run's edits nor its commits. Pass what it needs in `with:`.
- Nothing merges the branch back. The child pushes it and opens a pull request, or a later node does.
- A child that completes loses its worktree at its own end if the worktree is clean and every commit is on the remote.
- When your run completes, its completed children are checked again. A clean child whose commits are all on the remote or on your run's branch loses its worktree and its local branch. So merge a child's branch in a node of your run, or push it.
- The worktree and branch of a failed or paused child stay. So do those of a child with work that is held nowhere else, and your run says why. See [what is cleaned up](/guides/worktrees/#what-is-cleaned-up).
- It needs a Git project. In a folder project the node fails when it runs; validation cannot see that.

**Two `workflow:` nodes that run at the same time in one checkout collide.** One gets the checkout, the other is cancelled, and your run fails. Resuming does not help. Do one of these:

- If the children only read, or each writes only files of its own, set [`mutates_checkout: false`](/reference/workflow-language/#runs-that-share-a-folder) on the child workflow.
- If they write, give each `isolation: worktree`.
- Or put one after the other with `depends_on`.

## Run once per item of a list

`fan_out` runs the workflow once for each item of a JSON array. An earlier node makes it, as here, or a workflow input holds it (`items: $INPUTS.areas`):

```yaml
name: review-files
description: Review each changed file by itself, then sum up
nodes:
  - id: files
    bash: |
      git diff --name-only origin/main | head -20 \
        | jq -R -s -c 'split("\n") | map(select(length > 0))'
  - id: each
    include: review-file
    depends_on: [files]
    fan_out:
      items: $files.output
      as: file
      max_parallel: 3
  - id: summary
    depends_on: [each]
    prompt: |
      Sum up these reviews. An entry with archon_failed is a review that failed.
      $each.output
```

| Key | What it does |
|---|---|
| `items` | A whole output, one field of it, or an input (`$INPUTS.<name>`) that is a JSON array. Anything else fails the node. An empty array is fine |
| `as` | The input that gets the item. Required on `include`. On `workflow` the child also gets the item as `$ARGUMENTS` |
| `max_parallel` | How many run at the same time. Default 5. On `workflow`, also `all` |
| `join` | `all_done` (default) or `all_success` |

- **`max_parallel` does not limit how many run in total.** 400 items are 400 paid runs. Limit the list where you make it, as `head -20` does here.
- `$each.output` is an array in the order of the items.
- **An item whose last step was skipped because of a `when:` is finished**, with either `join`. It leaves an empty text (`""`) in its place, not an `archon_failed` entry. With `workflow`, this holds only when an earlier step of the child completed: a child is a run of its own, and a run in which no step completed is a failed run, so that item failed. When the workflow has several last steps, name the one that gives the result with `returns:`. Without it, `include` reads the first of them, also when that one was skipped.
- **With `all_done`, the node completes even when items failed.** A failed item leaves `{ "archon_failed": true, "error": ..., "status": ... }` in its place, where `error` holds the failing step's own message. Check for `archon_failed` before you use the results, and remember that [what the item did stays](#start-a-child-run). If no child run could start at all, a `workflow` node fails, also with `all_done`.
- **`fan_out` does not stop at a failure.** With `all_success`, one failed item fails the node, but the others still run. To stop, go [one by one](#one-by-one-until-something-fails).
- The items share your checkout. If they write to the same files, use `max_parallel: 1`, or `workflow:` with `isolation: worktree`.

Use `include` for small steps that belong to your run. An included workflow that fans out cannot hold a `wait:`, and you cannot [dry-run](/guides/testing-workflows/) the node. Use `workflow` when each item needs its own run, may pause, or needs its own worktree.

`archon workflow pause` takes effect between items: the running ones finish and no other starts until you resume. The resume goes on with the items that had not had their turn. An item that failed in its turn stays failed.

On a resume, completed items are not run again, and interrupted ones are. Failed items run again when the fan-out node itself failed or a crash interrupted it. If you pause while they do, the next resume runs the ones that are left. Keep the list the same between tries: make it once and do not set `always_run` on that node. After a crash, see [the process of a run is gone](/guides/stop-and-resume/#the-process-of-a-run-is-gone).

### One by one, until something fails

Put the work in a [loop](/guides/loop-nodes/#repeat-several-nodes) that takes the next item each round. A failed node in the round fails the loop, and no later item starts:

```yaml
name: one-by-one
description: Make each change on top of the one before, and stop at the first failure
inputs:
  changes: { required: true, description: "JSON list of texts" }
nodes:
  - id: each
    loop_group:
      max_iterations: 20
      until_bash: 'left=$pick.output.left; [ "$left" = 0 ]'
      nodes:
        - id: pick
          runtime: bun
          with: { list: $INPUTS.changes, done: $LOOP_PREV.pick.output.next }
          script: |
            import { emit, input } from 'archon:script';
            const list = JSON.parse(input('list'));
            const n = Number(input('done') || 0);
            emit({ change: list[n], next: n + 1, left: list.length - n - 1 });
          output_format:
            type: object
            properties: { change: { type: string }, next: { type: integer }, left: { type: integer } }
            required: [change, next, left]
        - id: one
          depends_on: [pick]
          include: change-one
          with: { change: $pick.output.change }
```

A result that is bad without a failure, such as a rejected review, must fail a node to stop the loop: end the included workflow with a script that exits 1. If each item needs a run of its own, chain `workflow:` nodes with `depends_on` and a `when:` on the outcome before. The length of the list is then fixed.

### Ask several questions at once

A run asks one question at a time. To put several in front of an operator together, start one child per question with `max_parallel: all`. With a number, a paused child keeps its place and later questions wait.

```yaml
name: ask-all
description: Ask every open question at once
nodes:
  - id: list
    bash: echo '["Drop the old API?", "Rename the package?"]'
  - id: answers
    workflow: ask-one
    depends_on: [list]
    fan_out:
      items: $list.output
      as: question
      max_parallel: all
```

```yaml
name: ask-one
description: Ask one question and return the answer
inputs:
  question: { required: true }
returns: ask
nodes:
  - id: ask
    wait:
      attention: $INPUTS.question
      form: approval
```

Your run goes on when every child has ended. Each answered child needs a waker or a resume, as [above](#start-a-child-run). If the questions belong to one issue and the work can stop until then, leaving them as [asks](/guides/asks/) is usually better.
