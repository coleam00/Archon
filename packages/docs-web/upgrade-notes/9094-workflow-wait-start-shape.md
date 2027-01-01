## `workflow wait --json` describes a waiting start as `workflow get --json` does (issue 9094)

**What breaks.** Scripts that read `start` on the line that `archon workflow wait <id> --json`, or
`archon workflow wait --item <key> --json`, writes to stderr while a start has no run yet. `start`
is now the document that `workflow get <id> --json` prints for the same start, without its `ok`.
The other fields of that line, the text without `--json`, the exit codes and the document on
stdout are unchanged.

**A `jq` filter for an old name gives `null` and does not fail.**

| Before | Now |
|---|---|
| `workflow_name` | `workflow` |
| `codebase_id` | `project`: `{ id, name, key }`, or null for a start in no registered project |
| `host_id` | `hostId` |
| `run_holds` | `runHolds` |
| `blocker.run_status` | `blocker.runStatus` |
| `run_id`, `workflow_name` in `slot.holders` and `slot.waiters` | `runId`, `workflowName` |
| `receipt_id`, `binding_id` | `receiptId`, `bindingId` |
| | `kind`: always `start` |
| | `usageLimit`, for a queued start: `{ provider, resetAt, runId }` of the provider's usage limit that holds it, with the paused run that waits for the same limit, or null |
| | `slot.resource` and `slot.queued`, the starts queued for the slot |
| | `preparing`, for a start still to be prepared: whether a process prepares it now |

With `--item`, a start that an older version recorded without an id still has `id: null`, and its
`project` and `hostId` are null too. Its `receiptId` and `bindingId` name it.

**What to do.** Change each name as the table says.
