## A node that starts a run its own run keeps waiting is refused (issue 8854)

**What breaks.**

- A `bash:` or `script:` node that calls `archon workflow run`, and follows a
  start that waits for the node's own run or for a run that one is inside of, now
  fails: the command ends the start and exits 2. Before, both waited until the
  node's `timeout`, or forever. `archon chat` in a node ends it too, and exits 1. With
  `concurrency.runs: 1` every start a node follows waits this way, since its own
  run holds the only place (issue 8950).
- **An embedder:** `submit` and `executeWorkflow` no longer take `noWait` or
  `callerRunId`. A start waits for what another run holds. To stop one, cancel it.
  A store of your own must implement `listRunHeldStarts`. It also lists
  the starts the run limit holds, with `holds: 'run-limit'`.

**What to do.** Use a `workflow:` node, or pass `--no-follow` when the run may
start after its caller has ended.

See [Start a workflow from a workflow](/guides/start-a-run/#start-a-workflow-from-a-workflow).
