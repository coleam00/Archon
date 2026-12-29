# Troubleshooting workflows

Where to look when a workflow fails, hangs, or does the wrong thing.

## Logs

Each run writes a JSONL transcript. `archon workflow logs <run-id>` prints it
(`--follow` streams a live run; `--format text` renders progress lines for a person).
Each line is a structured event. The discriminator is
the `type` field:

| `type` | Meaning |
|--------|---------|
| `workflow_start` / `workflow_complete` / `workflow_error` | Run lifecycle |
| `workflow_resume` | A resumed execution picked the run back up here. The first execution writes `workflow_start`; every resume writes one `workflow_resume` instead, so the rows after the n-th one belong to the run's (n+1)-th segment. Transcripts written before this row existed repeat `workflow_start` on resume |
| `node_start` / `node_complete` / `node_error` / `node_skipped` | Node lifecycle |
| `node_suspended` | A node paused the run; `content` names why: `wait`; `child_workflow` / `fan_out` for a node waiting on sub-runs; `iteration` for a loop an operator paused between two rounds, and `fan_out` for a list paused between two items (a run from before 0.20 may also show `approval`, `interactive_loop` or `writeback`) |
| `gate_decision` | Written only by versions before 0.20, at the approval gate 0.20 removed. How that gate was resolved: `step` (the gate node), `decision` (`approved`, `rejected`, or an author-declared decision), and `content` (the operator's comment or rejection reason, as the run's `approval_received` event stores it: an approve without a comment records `Approved`, and the field is absent when the event stores neither). No actor is recorded. Written by the process that approved or rejected, which is often not the one running the workflow |
| `assistant` | AI assistant message; has `content` field with the full AI output |
| `tool` | SDK tool invocation; has `tool_name` and `tool_input` |
| `provider_event` | One event the provider streamed, unchanged, under `event`, with `attemptId`, `seq` and `observedAt` |
| `stall_message` | The engine's message to a stalled session, or why it sent none, under `stall_message` |
| `exec_output` | What a `bash`/`script` node or `until_bash` probe printed: `stdout_tail`, `stderr_tail`, `exit_code` |
| `watchdog_reset` | A streamed chunk renewed a node's idle watchdog, `chunk_type` only, never content. Renewals close together form a burst, recorded as its first and last renewal; `chunk_count` is the renewals since the node's previous record (absent on older transcripts, which wrote one row per renewal). A burst's last record can land after later rows, so order by `ts` |
| `validation` | Historical compatibility only; current runs do not emit this type |

> **Loop iteration lifecycle events are NOT in the JSONL file.** `loop_iteration_started` / `loop_iteration_completed` are run events, not transcript rows: read them with `archon workflow get <run-id> --verbose --events --json` or in the Web UI. Per-iteration rows that DO reach the JSONL are keyed `<node-id>-iteration-<n>`: a loop's `node_complete` row, its `watchdog_reset` rows, and the `exec_output` row for each `until_bash` probe.

Find the run ID, and why it failed, with `archon workflow runs --since 7d --failed` (or `archon workflow runs` for the most recent run of any status; `workflow status` only shows active runs). Then:

```bash
# Last assistant message (what the AI said before failure)
archon workflow logs <run-id> | jq -sr 'map(select(.type == "assistant") | .content) | last // empty'

# All error events (node failures + workflow-level failures)
archon workflow logs <run-id> | jq 'select(.type == "node_error" or .type == "workflow_error")'

# What a specific node actually printed (evidence for "did this really do X?")
archon workflow logs <run-id> | jq 'select(.type == "exec_output" and .step == "<node-id>")'

# Where the run was resumed
archon workflow logs <run-id> | jq 'select(.type == "workflow_resume")'

# When a node's stream last renewed its watchdog, and with what chunk type
archon workflow logs <run-id> | jq -s 'map(select(.type == "watchdog_reset" and .step == "<node-id>")) | sort_by(.ts) | last'

# Full event stream
archon workflow logs <run-id> | jq .
```

Adapter logs (Slack / Web / GitHub) are emitted to stderr when `LOG_LEVEL=debug` is set on the server.

## Artifacts

Inspect artifacts when a multi-node workflow produces wrong output. The failing node's upstream artifact is usually where the problem originated.

Nodes with `output_type:` also get engine-written sidecars under `nodes/` (`<node-id>.md` + `<node-id>.meta.json`).

```bash
archon workflow artifacts <run-id>                     # list the run's artifact files
archon workflow artifacts <run-id> review/report.md    # print one
```

Artifacts are **external** to the repo on purpose, so they don't pollute git. Run-file retention removes an ended run's artifacts, log and workflow snapshot after `retention.days` (14 by default; the run's row and events stay), so read what you need soon after the run ends; `archon home status` shows what the next pass frees. Separately, `.archon/scratch/` inside the run's directory which holds throwaway checkouts and installs and is deleted once the run is completed, failed or cancelled and its nodes have stopped (for a container run, when its container is removed). A run whose nodes Archon cannot confirm stopped keeps its scratch.

## Common failure modes

### "No base branch could be resolved"

A node references `$BASE_BRANCH`, but the run has no resolved base. Causes:
- A git run where no `--base`, `worktree.baseBranch`, or codebase default was set and git detection failed. A shared-checkout child inherits this from its parent.
- A folder project, which has no git base.
- An isolated child that reused an existing branch without its original child run record. Its historical base is unknown, so config and parent flags cannot recover it.

**Fix:**
1. For a top-level git run, pass `--base <branch>` on `archon workflow run`, or set `worktree.baseBranch: main` (or `dev`, or whatever) in `.archon/config.yaml`. `--from` picks the starting point and does not set `$BASE_BRANCH`.
2. For the reused-branch child, start a new parent run so the child cuts a new isolated branch with a known base.
3. Or remove the `$BASE_BRANCH` reference if the node doesn't need it.

A resumed run keeps its recorded base, even an unresolved one; `--base` is refused when continuing a run. To use a different base, start a new run. See [`$BASE_BRANCH` fail-fast](https://archon.diy/reference/variables/#base_branch-fail-fast).

### "Claude Code not found" / "Codex CLI binary not found"

Compiled-binary builds of Archon do not embed Claude Code or Codex: you install them separately and Archon resolves the binary via env var or config.

**Fix (Claude):**
- Install: `curl -fsSL https://claude.ai/install.sh | bash` (or `npm install -g @anthropic-ai/claude-code`)
- Set `CLAUDE_BIN_PATH=/path/to/claude` in `~/.archon/.env`, OR
- Set `assistants.claude.claudeBinaryPath: /absolute/path` in `.archon/config.yaml`
- Autodetect covers `$HOME/.local/bin/claude` (native installer), then `claude` on PATH (Homebrew, npm global); no config needed for either

**Fix (Codex):**
- Install: `npm install -g @openai/codex` (or platform-specific instructions)
- Set `CODEX_BIN_PATH=/path/to/codex` or `assistants.codex.codexBinaryPath` in config
- Autodetect covers the standard npm / Homebrew locations per platform

See [archon.diy/getting-started/installation/](https://archon.diy/getting-started/installation/) for full platform-specific install paths.

### "Provider '<id>' is not installed" or "Plugin unavailable ... uses protocol"

A release binary runs each provider as a plugin that must match its own version. After installing or updating Archon, add the providers you use: `archon provider add <id>` (for example `claude` or `codex`). The error names the exact command; `archon doctor` lists each installed provider's version. Docker and source installs run providers from source and skip this.

### Workflow shows `running` for a long time but nothing happens

Four possibilities:

1. **The AI is actually working.** Check `archon workflow logs <run-id> | tail`. If you see recent `tool` or `assistant` events, it's fine. Wait.
2. **The process that ran it died and left an orphan row.** Archon never marks a `running` row failed on its own, because it cannot tell a live owner from a dead one. `archon workflow status --lost` lists runs whose recorded owner on this host does not answer, and the attention stream reports them as `owner_lost`. Then choose:
   - Keep the work: `archon workflow resume --run <run-id>` continues it from its completed nodes in a background process. Resume refuses as `live_owner` while an owner still answers.
   - End it: any cancel (Web UI Cancel, `archon workflow cancel --run <run-id>`, Slack's Cancel button) stops a live owner process before marking the row cancelled, and refuses when no owner answers; an orphan row gets that refusal, with the host and pid it recorded. For a verified orphan, `archon workflow abandon --run <run-id>` (or Abandon in the Web UI after the refused Cancel) marks the row cancelled. A cancelled run cannot be resumed; `archon workflow restart --run <run-id>` starts it again from its record as a new run.
3. **A node is past its `idle_timeout`.** The default is 30 minutes of complete silence (the timer resets on every streamed message; it's a deadlock detector, not a work limiter). Override with per-node `idle_timeout` (ms) if a node legitimately goes quiet for longer.
4. **A tool call or background command never finished.** While the provider reports open work, `idle_timeout` does not fire. `archon workflow attention` lists a `stalled` item, and `archon workflow wait <run-id>` and `archon workflow status` show `stalled_tool_calls` attention, once that work has made no progress for `workflows.toolCallAttentionMs` (30 minutes by default). The engine first sends the agent up to `workflows.stallMessageLimit` messages in its session (shown in `workflow status`); if it still does not continue, `archon workflow end-turn --run <run-id>` ends that turn without cancelling the run; see `managing-runs.md`, "A stalled turn".

### Workflow fails mid-way; how do I resume?

Find the failed run, then resume it explicitly:

```bash
archon workflow runs --json
archon workflow get <run-id>
archon workflow resume --run <run-id>
archon workflow logs <run-id> --follow
```

`archon workflow resume --run <run-id>` targets that exact run, by its full id, and reuses its recorded working path/worktree. It takes a failed or paused run, or a run its killed process left `running` when no owner answers for it. `archon workflow run --workflow my-workflow --project <project>` always starts a fresh run.

**Session caveat:** A cold resume does not reconstruct the ambient sequential
`context: shared` cursor. Explicit `context: { resume: node-id }` ancestry is
restored from saved run-scoped handles, and a deprecated interactive loop with
`fresh_context: false` resumes its pre-pause session when the provider supports
it. Artifact-based handoff remains the provider-independent path.

### Paused run with no chat message

A run is paused at a gate or an attention wait, but no message reached the conversation that started it.

**Cause:** the platform could not deliver the pause notice. The run still waits. The failure is logged as `platform_message_send_failed` and recorded on the run as a `pause_notice_undelivered` event, which the console's run view shows. Answer it by its ref: `archon workflow attention <run-id>` shows what it waits on and the ref, then `archon workflow answer --ref <ref>` decides a gate or an attention wait (see `managing-runs.md`).

### `MCP server connection failed: <server>`

Archon reports only the MCP servers a node declares with `mcp:`. Status for any other server goes to the debug log as `dag.mcp_server_status`. A declared server is required: on Claude and Codex the node fails as `misconfigured` before its first model call, with an error naming the server and its cause. Check the config JSON path, the server's `command` and `args`, and any env vars it references.

### A node was skipped and I don't know why

Skips carry a **reason** in the persisted `node_skipped` event (`archon workflow get <run-id> --verbose --json`, or the `workflow_events` table):

| Reason | Meaning | Fix |
|--------|---------|-----|
| `trigger_rule` | Upstream states didn't satisfy the join rule (default `all_success`: a skipped upstream counts as not-success and cascades) | Use `one_success` / `none_failed_min_one_success` / `all_done` on merge nodes after `when:`-gated branches |
| `when_condition` | The `when:` expression evaluated false | Expected behavior; check the upstream output it compared against |
| `when_condition_parse_error` | The `when:` expression has invalid SYNTAX: fail-closed skip | Fix the expression (six operators, `&&`/`\|\|`, no parentheses) |
| `prior_success` | Resume: the node completed in a prior run | Expected; use `always_run: true` to force re-execution |

### Node FAILED with an `OutputRefError`-style message about `$node.output.field`

Not a skip. Strict field access failed loudly: the field isn't in the producer's `output_format` schema (typo), the schemaless producer's output isn't JSON / lacks the key, or the producer never ran. Fix the reference, add the field to the schema, or guard with `when:`/`trigger_rule`. (Only whole-text `$node.output` inside other text degrades silently to `''`; as a whole `with:` value it fails the node when the producer was skipped, unless `{from, if_skipped}` supplies a value.)

### Node output is empty / a declared-optional field resolves to empty string

Common causes:

1. Upstream node was **skipped**: whole-text `$node.output` in a prompt, body or mixed text is `''` for skipped producers.
2. The field is declared in the producer's `output_format` but was absent/null in the actual output (declared-optional → `''` by design).
3. Bash/script node printed to stderr, not stdout. Only stdout is captured.
4. The run started before Archon refused references to a node that is not upstream. There, a node missing from `depends_on` still reads as `''`. In a new run it is a load error that names the dependency to add.
5. For script nodes, non-zero exit on a non-existent file / missing import fails the node. Check the run log for `node_error` entries.

### A workflow-level field seems to have no effect

Invalid values for optional workflow-level fields (such as `effort`, `sandbox`, `fallbackModel`, `betas`, `tags`, `worktree.enabled`, `mutates_checkout`) are **warn-and-drop**: the workflow still loads and runs, the field is discarded, and a warn-level `*_ignored` loader log is written (stderr for CLI commands, the server log for `archon serve`). AI-only fields on bash/script nodes, unknown keys, and deprecations are parse warnings instead. A key that belongs to another node type, such as `timeout:` on a prompt node, is a load error that names the node, the key and the node types that accept it. Run `archon validate workflows` or `archon workflow list` to see the warnings, or set `LOG_LEVEL=debug` to see them in the logs. Check both before assuming the field is broken.

### Persisted session didn't restore (cold resume)

When a node resumes a session that no longer exists, what happens depends on the provider. Pi starts a fresh session with a warning. Claude rejects the resume; when Archon confirms on the host that the transcript is gone and the rejection came before any output or tool call, it runs the node once more on a fresh session with the same warning. A second rejection, a rejection after output, a container run, or a named resume (`context: { resume }`) fails the node. Codex fails the node every time, so clear its saved session with `archon workflow reset-sessions --workflow <workflow> --scope <key>` (or `--all-scopes`). The fresh-session warning includes pointers to prior typed artifacts (`output_type` sidecars in the cross-run scope dir) so the prompt/agent can re-read lost context. If sessions are repeatedly cold, check server logs; clear broken state with `archon workflow reset-sessions --workflow <workflow> --scope <key>` (or `--all-scopes`).

### `cannot fork a session` warning

The node's provider cannot fork a session (no `sessionFork` in the [provider capabilities](https://archon.diy/reference/provider-capabilities/)), so a `persist_session` node on it never continues an earlier run's session: every run starts fresh. `archon validate workflows` reports this when the provider is written in the workflow file. Once an earlier run has saved a session for this node and provider, each later run also posts this warning in chat and records a `node_session_not_continued` event naming the session it skipped. This is expected, not broken state, and `reset-sessions` does not change it. To carry context across runs, move the node to a provider that forks sessions, or have it write what the next run needs as an artifact and read that instead. If neither applies, remove `persist_session` from the node.

## Useful diagnostic commands

```bash
# Environment sanity first: providers, DB, adapters (forge access: archon forge check; see https://archon.diy/reference/forge/)
archon doctor

# One run, any status, with raw events: the fastest "why did node X skip/fail"
archon workflow get <run-id> --verbose --events --json | jq '.events[]'

# Recent runs for this project, all statuses ("did the review pass?")
archon workflow runs --json | jq '.runs[]'

# What failed since a time, and why (find a failed run's ID)
archon workflow runs --since 24h --failed

# Active runs for this project (running or paused only; finished runs never appear here)
archon workflow status --json | jq '.runs[]'

# Active runs across all projects
archon workflow status --all --json | jq '.runs[]'

# Human-readable status of any active runs
archon workflow status

# Active worktrees and their last activity
archon isolation list

# Validate a specific workflow before running
archon validate workflows my-workflow

# Validate a specific command
archon validate commands my-command

# Dump the last 50 lines of a workflow's log
archon workflow logs <run-id> | tail -n 50 | jq .

# Increase the CLI's own log verbosity; the run's output is in `workflow logs <run-id>`
archon workflow run --workflow my-workflow --project <project> --message "..." --verbose

# Increase server log verbosity
LOG_LEVEL=debug archon serve
```

## Escalation: when nothing makes sense

1. Run `archon version` and note the version.
2. Run `archon validate workflows <name>` and capture the output.
3. Grab the last ~50 lines of the run's JSONL log.
4. Check the release notes (https://github.com/coleam00/Archon/releases) for recent changes to the subsystem you're hitting.
5. File an issue at https://github.com/coleam00/Archon/issues with version, validate output, log tail, and the YAML.
