## `workflow runs --json` prints a new shape (issue 8993)

**What breaks.** Scripts that read `archon workflow runs --json`. It printed the stored
row of each run. It now prints the document that the new operation `runList` returns over
HTTP, MCP and chat. `workflow get --json` has these fields too, with more about the one run
(issue 8998), and so does `workflow status --json`, which adds to them (issue 8999).
`workflow runs` with `--item`, `--item-of` or `--since` does not take this shape. One field of
`--since` changes, see "Flags".

**A `jq` filter for an old name gives `null` and does not fail.** A sum then reads 0,
and a `select` matches nothing or everything.

**Beside the runs**

| Before | Now |
|---|---|
| | `ok: true` |
| `runs` | `runs`, newest start first |
| `total` | The same. With `--open` it counts all open runs; before, only the listed ones |
| `counts` | The same: every run of the project or install by status, whatever the filter. Now also with `--open` |
| `scopeFallback` | Gone. `project` says what was listed: `{ id, name, key }`, or null for the whole install |
| | `next`: pass it as `--after` for the following page. Null at the end |
| | `degraded`: the runs of this page that could not be read. Before, one such run failed the whole list, or `--open` left it out |
| `throughput`, with `--throughput` | Gone, see "Flags" |

**Each run**

| Before | Now |
|---|---|
| `id`, `status` | The same |
| `workflow_name` | `workflow`. New beside it: `pack` |
| `outcome`, `completed_outcome` | `outcome`: `succeeded`, `failed` or the named outcome |
| `started_at`, `completed_at`, `last_activity_at` | `startedAt`, `completedAt`, `lastActivityAt` |
| `codebase_id`, `codebase_name` | `project`: `{ id, name, key }`, or null |
| `item`: `{ project, key }`, absent on a run on no item; `item_title` | `item`: `{ project, key, title, pullRequest }`, or null. `pullRequest` is the item's current pull request as Archon recorded it, `{ url, number, merged }`, or null |
| `item_id` | Gone: `item.key` names it |
| `parent_run_id` | `parentRunId` |
| `active_nodes` | `activeNodes` |
| `queued_nodes`: `{ node_id, provider }` | `queuedNodes`: `{ nodeId, provider }` |
| `start_origin` | `origin`: `{ bindingId, cause, text }`, where `text` says the cause in words, or null |
| `user_message` | `subject`: its first line, or why the run started. The whole message is in `workflow get` |
| `owner_seen_at` | `owner`: `reachable`, `unreachable` or `unknown`, as `workflow status` says it. Null when the run needs no process now |
| `metadata.total_cost_usd`, `metadata.total_tokens_in`, `metadata.total_tokens_out` | `spend`: `{ usd, inputTokens, outputTokens }`, each null when unknown |
| `metadata.operator_pause` | `operatorPause`: `{ state, requested, pausedAt }`, or null |
| `metadata.stop_requested` | `stopRequested`: `{ at, by }`, with `inherited: true` when it came from a cancelled run above it, or null |
| `metadata.cancelled_by_node` | `cancelledByNode`, or null |
| `metadata.stop_reason` | `stopReason`: `{ reason, signal }`, absent when none was recorded; `signal` only when a signal stopped the run |
| `adopted_from_run_id`, `working_path`, `checkout_baseline` | Gone from the list: `workflow get --json` has them, as `links.continues`, `checkout.path` and `checkout.baseline` |
| The rest of `metadata` | Gone: it is internal |
| `origin.userId`, `user_id` | Gone |
| `conversation_id`, `parent_conversation_id`, `platform_type`, `worker_platform_id`, `parent_platform_id` | Gone: conversations are private to their owner |
| `output_root`, `files_retired_at`, `active_phase_started_at`, `current_step_index` | Gone: internal |
| `nodes`, `attention`, with `--verbose` | Gone: `workflow get <id> --verbose --json` has the nodes, `workflow attention <id> --json` what the run needs |

**Flags of `workflow runs`**

| Flag | Now |
|---|---|
| `--project` | New here. It takes an id, a name or a key |
| `--status` | Can be repeated |
| `--limit` | At most 500. More is refused; read the next page with `--after` |
| `--after` | New: `next` of the page before |
| `--open` | Not together with `--status` |
| `--since` with `--failed` or `--outcome` | The `project` of each run was its name. It is now `{ id, name, key }`, or null |
| `--throughput` | Text only. With `--json` it is refused; use `workflow get <id> --throughput --json` |
| `--verbose` | Adds nothing |
| `--data-file` | The input of the list. With `--since`, use flags |
| `--chat-project-id` | Refused: use `--project` |
| `--item` with `--limit` | Refused. The limit was ignored before: `--item` prints every run on the item |

**Also different**

- A wrong `--status` or `--limit`, or `--open` with `--status`, exits 2 with the refusal
  `input_invalid`. It exited 1.
- In a folder that is no git repository, `workflow runs` lists the whole install. It failed
  before.
- Runs that started in the same second can stand in another order than before.
- The first start after the update builds two indexes on the runs. On a database of
  several gigabytes this can take a minute.

**How to see it.** List the files that call the command, then the old names in them:

```bash
grep -rlE "workflow['\", ]+runs" .archon scripts ~/.archon/workflows |
  xargs grep -nE 'workflow_name|_at\b|codebase_|item_|parent_run_id|_nodes|start_origin|user_message|completed_outcome|metadata|scopeFallback|throughput|--limit'
```

Name the folders where your own scripts and workflows are.

**What to do.** Change each name as the tables say. The cost of the newest runs by
workflow, for example, is now:

```bash
archon workflow runs --all --limit 500 --json | jq '[.runs[] | select(.parentRunId == null)]
  | group_by(.workflow)[]
  | {workflow: .[0].workflow, runs: length, usd: (map(.spend.usd // 0) | add)}'
```
