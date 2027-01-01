## `workflow get --json` prints a new shape (issue 8998)

**What breaks.** Scripts and workflows that read `archon workflow get <run-id> --json`. It
printed the stored row of the run. It now prints the document that the new operation `runGet`
returns over HTTP, MCP and chat. Without `--json` the command prints what it did, with the
same exit codes, for a queued start also the usage limit that holds it, for a failed run also
how to go on, and for a run that started others also those sub-runs.

**A `jq` filter for an old name gives `null` and does not fail.** A node that read a result
this way goes on with an empty one.

**A run**

Each run has the fields that `workflow runs --json` gives it, under the same names (issue
8993): `workflow`, `startedAt`, `parentRunId`, `project` and so on. Beside them:

| Before | Now |
|---|---|
| | `ok: true`, and `kind`: `run`, or `start` for a start that has no run yet |
| `user_message` | `message`, the whole of it. `subject` is its first line |
| `metadata.inputs` | `inputs`, by name. `{}` when there are none |
| `reason`, absent when there is none | `reason`: always a list |
| `metadata.error`, `terminal_record.error` | `error`: the whole recorded error, or null |
| `outcome`, `completed_outcome` | `outcome`: `succeeded`, `failed` or the named outcome, or null |
| `terminal_record.first_failed_node` | `firstFailedNode`, or null |
| | `refusedResume`: `{ lines, restartable }` of a failed run that cannot be resumed: why, and how to go on, in the words of attention. `restartable` is true when that is a restart. Null for any other run |
| `terminal_record.nodes` | `nodes`, for a run at any state: `nodeId`, `state`, and where recorded `error`, `failureKind`, `reason` and `cause` of a skip, and `fanOutOutcome` with the unfinished work of a fan-out |
| `terminal_record.returns.value` | `result.value`, when `result.kind` is `result` |
| `terminal_record.returns.reason`, `availability` | `result.reason`, when `result.kind` is `none` |
| `terminal_record.run_id`, `status`, `outcome`, `completed_outcome` | Gone: the run's own fields say it |
| `terminal_record.result_commit` | `resultCommit`: the commit, or null |
| `terminal_record.worktree_disposition` | Gone: internal |
| `terminal_record.artifacts`, `leave_behind.artifactFiles`, `leave_behind.artifactFilesOmitted` | Gone: `workflow artifacts <id> --json` lists the files |
| `usage.totals` | `spend`: `{ usd, inputTokens, outputTokens }` |
| `usage.coverage` | `spend.coverage` |
| `requested_by` | `requestedBy`: `{ runId, nodePath }`, or null |
| | `attentionItems`: what attention says this run itself needs. Empty when it needs nothing, and for a run that has ended |
| `metadata.wait` | `waits.on`: what a paused run waits for, or null. Its `kind` is `question`, `usage_limit`, `event`, `time` or `sub_runs`. The text and choices of a question are in `attentionItems` |
| `event_wait_ref` | `waits.ref`: the ref that signals an event wait, or null |
| `capacity_wait` | `waits.capacity`, in camel case, or null. `resource` and `queued` are now in its `slot` |
| `metadata.scheduled_resume` | `waits.resume`: `{ resumeAt, deadlineAt, attempt, maxAttempts }`, or null |
| `adopted_from_run_id`, `leave_behind.adopted_from` | `links.continues`, or null |
| `leave_behind.adopted_by` | `links.continuedBy`: the ids of every run that took this one over, newest first |
| | `links.subRuns`: `{ id, workflow, status, nodeId, index }` of every run it started directly, finished or not. `nodeId` is the step that started it, `index` its place in a fan-out, from 0, or null |
| `working_path`, `leave_behind.worktree` | `checkout.path`, or null |
| `leave_behind.worktreeLive` | `checkout.exists` |
| `leave_behind.branch` | `checkout.branch`, or null |
| `checkout_baseline` | `checkout.baseline`, its content unchanged |
| `metadata.checkout_handoff.runId` | `checkout.from`: the run whose checkout this one was given, or null |
| `metadata.checkout_handoff.lane` | `checkout.copy`: true when it was `copy`, so this run works on a copy and the run in `from` still holds the checkout |
| `metadata.asks_checkout` | `checkout.left`: `{ runId, branch, commit }` of the run that holds the checkout left for the next start, `{ refused }` with why none is left, or null |
| `transcript_path` | Gone: `workflow logs <id>` reads it |
| `notices`, absent when there are none | `notices`: always a list |
| `parseWarnings`, with `--verbose` | `ignoredKeys`: always a list |
| `loop_rounds`, with `--verbose` | `loopRounds`: always a list. Each round has its `path`, `[{ groupId, iteration }]`, and its `nodes` |
| `nodes`, with `--verbose` | The same details, added to `nodes`. `outputPreview` is gone: `output` has it all |
| | `archonBuilds`: each Archon that ran the run, in order: `{ version, commit, at, on }`, `on` being `start` or `resume`. A run that failed before it began has the Archon that failed it. Empty for a run that is pending, was cancelled before it began, or that only older versions ran |
| | `installedPack`: the installed pack its workflow came from: `{ id, commit, tag }`, `{ id, digest }` for one installed from a folder, or null |
| `throughput`, with `--throughput` | The same |
| | `unread`: the fields that could not be read this time, such as `checkout.branch` or `refusedResume`. Each of them is null, whatever it would say. Normally `[]` |
| The rest of `metadata` | Gone: it is internal |
| `user_id`, `conversation_id`, `parent_conversation_id`, `output_root`, `files_retired_at`, `active_phase_started_at` | Gone |

- **A run that failed has no result.** `terminal_record.returns` still gave the output when the
  node of `returns:` had completed before the failure. `result.kind` is then `none`, as in
  `workflow result`. With `--verbose`, that node's `output` in `nodes` has it.
- **Until a run ends, `spend` adds up what its nodes recorded so far.** `workflow runs` gives the
  total stored on the run, which is often still null then.

**An id that names a start**

| Before | Now |
|---|---|
| A start that waits: `status` `queued` or `pending`, which a run can have too | `kind: "start"`, with the same facts in camel case and `project` in place of `codebase_id`. Still exit 0 |
| | `usageLimit`, for a queued start: `{ provider, resetAt, runId }` of the provider's usage limit that holds it, with the paused run that waits for the same limit, or null. `archon start inspect` gives the same. Without `--json` the command names it too |
| A start that ended without a run, or an unknown id | Still the refusal `unknown_run` with exit 2. Its `message` is worded differently |

**Flags of `workflow get`**

| Flag | Now |
|---|---|
| `--verbose` | Adds `output`, timing, `execution` and provider sessions to the nodes |
| `--throughput` | The same. Together with `--events --json` it is refused |
| `--events` | With `--json` it prints `{ ok, runId, events }` and nothing else, with or without `--verbose`. Before, it needed `--verbose` and the events stood beside the run |
| `--data-file` | New: the input as JSON, in place of the id and the flags |
| `--chat-project-id` | Refused: the command reads the run its id names, in any project |

When the events of a run cannot be read, `--json` prints `{ ok: false, error }`, without the
`runId` it had beside them. It still exits 1.

**How to see it.** List the files that call the command, then the old names in them:

```bash
grep -rlE "workflow['\", ]+get" .archon scripts ~/.archon/workflows |
  xargs grep -nHE -e 'metadata|usage|userId|parseWarnings|outputPreview|artifactFiles|worktreeLive|--events' \
    -e '_(id|name|title|message|at|by|from|origin|type|node|nodes|outcome|path|root|index|baseline)\b' \
    -e '_(record|behind|ref|wait|rounds|holds|status)\b'
```

Name the folders where your own scripts and workflows are.

**What to do.** Change each name as the tables say. A workflow that has to run on both
versions can read either name:

```bash
archon workflow get "$id" --json | jq '(.result.value // .terminal_record.returns.value)'
```
