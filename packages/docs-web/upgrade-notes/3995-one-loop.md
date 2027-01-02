## Every workflow with a loop: one `loop:`, with nodes inside (issue 3995)

**Before you update: every unfinished run of a workflow with a loop must have ended.** That
covers `loop:` and `loop_group:`, and every such run, not only one that stopped inside the loop.
A run keeps the workflow file it started with, and this version no longer loads that file. A start
that waits, in a queue or under a hold, may have read its file already, so it must run or be
withdrawn too.

List what is unfinished, in all projects:

```bash
archon workflow runs --all --limit 500 --status running --status pending --status paused
archon workflow runs --all --limit 500 --open      # failed runs that nobody took over
archon trigger list --limit 1000                   # starts: look for queued, pending and holds
```

Find the workflows with a loop. Run this in each project; the second folder holds the workflows
and packs of the whole machine:

```bash
grep -rnE --include='*.yaml' --include='*.yml' '(^|[[:space:]{,-])(loop|loop_group):' \
  .archon/workflows ~/.archon/workflows
```

A workflow that includes one of these has the loop too. Let its runs finish: answer the paused
ones, and resume the failed ones you still want. End the others with
`archon workflow abandon --run <run-id>`, which also deletes the uncommitted files in the run's
worktree. `archon start inspect <start-id>` names a waiting start's workflow, and
`archon start withdraw --start <start-id>` withdraws it.

A run that is left over does not go on. `archon workflow attention`, `archon workflow get` and the
run's page in the console say that this version no longer loads its workflow. A paused run offers
only to abandon it, and an answer to its question is refused. A failed run is abandoned too, or
started again with `archon workflow restart --run <run-id>` once the workflow is changed. Resuming
either is refused with `workflow_not_loadable` and the load error. A start that was still waiting
fails with the same error when its turn comes.

**What breaks.** There were two loops: `loop:` repeated one prompt, `loop_group:` a list of nodes.
Now there is one, `loop:`, and it always has `nodes:`. `loop_group:`, `loop.prompt`, `loop.command`
and `loop.until_field` do not load. The error shows your node in the new form.

**What to do.** Run `archon validate workflows` in each project, and paste the node from each
error. Where the error says `# node 'review' as it is now`, keep that node as you have it.

A list of nodes: rename the key.

```yaml
# Before
- id: rounds
  loop_group:
    max_iterations: 3
    until_bash: 'ready=$review.output.ready; [ "$ready" = true ]'
    nodes: [...]

# Now
- id: rounds
  loop:
    max_iterations: 3
    until_bash: 'ready=$review.output.ready; [ "$ready" = true ]'
    nodes: [...]
```

One prompt or command: write it as a node inside. What belongs to the agent's turn moves with it.

```yaml
# Before
- id: work
  allowed_tools: [Read, Edit]
  retry: { max_attempts: 2 }
  loop:
    prompt: "Do the next step. Last time: $LOOP_PREV_OUTPUT"
    until_bash: bun run test
    max_iterations: 5

# Now
- id: work
  loop:
    max_iterations: 5
    until_bash: bun run test
    nodes:
      - id: step
        allowed_tools: [Read, Edit]
        retry: { max_attempts: 2 }
        prompt: "Do the next step. Last time: $LOOP_PREV.step.output"
```

`until_field`: read the field in `until_bash`.

```yaml
# Before
- id: work
  output_format:
    type: object
    properties: { done: { type: boolean } }
    required: [done]
  loop:
    prompt: Do the next step.
    until_field: done
    max_iterations: 5

# Now
- id: work
  loop:
    max_iterations: 5
    until_bash: 'stop=$step.output.done; [ "$stop" = true ]'
    nodes:
      - id: step
        prompt: Do the next step.
        output_format:
          type: object
          properties: { done: { type: boolean } }
          required: [done]
```

With both `until_field` and `until_bash`, the field came first and a pass skipped the script. The
same is `stop=$step.output.done; [ "$stop" = true ] || { <the old check>; }`.

**What behaves differently:**

- **The node after a loop no longer continues the loop's conversation.** It did after a
  single-prompt `loop:`. A node without `context:` now continues the agent before the loop, if
  there is one. Write `context: { resume: work }` to continue the loop's last round, or
  `context: fresh` to start new.
- **A loop has the `output_format` of the one node that ends its round.** `returns:` can take an
  `outcome`, `summary` or `asks` from it. A wrong field in `$rounds.output.<field>`, or question
  options that lack an `id`, `label` or `does` in their schema, used to load after a `loop_group:` and
  no longer does.
- **A failed loop resumes in the round that stopped.** A single-prompt `loop:` started again at
  round one. So a loop that ran out of rounds gets no new ones from a resume, and its failure says
  so. Raise `max_iterations` and restart the run.
- **Fields that did nothing on `loop:` take effect once they are on the node:** `mcp`, `skills`,
  `hooks`, `effort`, `maxBudgetUsd` and the others. Check that you want them.
- A failed round now writes `loop_iteration_failed` and sends `workflow_step` with `failed`,
  whichever node in it failed. Stored rounds have their time in `duration_ms`; older rows keep
  `duration`.

**What is gone, and what to use instead:**

| Gone | Use |
|---|---|
| `idle_timeout`, `allowed_tools`, `denied_tools`, `pi` and `retry` on the loop: they no longer load | The same field on the node inside. `provider` and `model` on the loop stay, as defaults for the nodes inside |
| `$LOOP_PREV_OUTPUT` in a prompt or command file: it no longer loads | `$LOOP_PREV.<id>.output`. In `until_bash` both work |
| One `$NODE_SCRATCH_DIR` for all rounds of a `loop:` | `$ARTIFACTS_DIR`. Each node has a new scratch directory in each round |
| `$work.execution.checkoutStart`, where `work` is a `loop:` | The same on a node before the loop, or on the node inside for its own round |
| `retry.delay_ms: 0` | 1000 or more |
| The load check that `until_field` names a required boolean | A field the schema does not declare still fails at load. Declare it as `boolean` and put it in `required` yourself |
| A dry-run stub for the loop's id, and the generated one that ended the loop | A stub under the id of the node inside. `iteration-stubs` and `until_bash` with `--exec-code` test more than one round |
| The step name `work` on the turns of a `loop:` in events, records and logs | `work.step`. Change what reads records by step |

Runs that ended before the update stay as they were: their events, costs and records still show.
Their graph cannot be drawn again, and the API answers 409 with the load error.
