---
title: Database
description: Persistence selection and database setup for files, SQLite, and PostgreSQL.
category: reference
area: database
audience: [developer, operator]
status: current
sidebar:
  order: 5
---

Archon supports two database backends: **SQLite** (default, zero setup) and **PostgreSQL** (optional, for cloud/advanced deployments). The database backend is selected automatically based on whether the `DATABASE_URL` environment variable is set.

## File storage for CLI workflows

Database storage remains the default. For a CLI-only install, opt into file storage in
`~/.archon/config.yaml` (or `$ARCHON_HOME/config.yaml`):

```yaml
store: files
```

Use `store: database` or remove the key to return to database storage. `DATABASE_URL`
together with `store: files` is refused because it selects two stores. Switching stores
starts a separate, empty history; Archon does not import existing data. Returning to the
previous store reveals its existing history again.

File storage supports workflow runs, attention waits, resume, events, node sessions, codebases
and isolation records without creating `archon.db`. It stores records under
`$ARCHON_HOME/store`:

```text
head.json                format version and commit sequence
intent.json              pending commit, present during writes or crash recovery
feed-index.json          derived latest event commit per run, rebuilt from logs when missing
runs/<id>/log.jsonl       append-only run records, events and event retractions
runs/<id>/run.json        derived snapshot, rebuilt when missing or behind the log
archived-runs/<id>/log.jsonl  retained feed log after run deletion
runs/<id>/node-sessions.json
node-sessions/<hash>.json
state/<document-hash>/name.json scope and document name
state/<document-hash>/<revision>.json immutable state revisions
host/codebases.json       project records with per-project envVars
host/isolation.json       isolation records
host/users.json           trigger run-as identities
resource/slots/<hash>.json resource capacity, holders and FIFO request IDs
resource/requests/<hash>.json prepared start requests
resource/receipts/<hash>.json receipts and preparation ownership
resource/deliveries/<hash>.json delivery deduplication identities
```

Every write uses one store-wide lock and a recoverable intent. The next writer or a
reader that sees an intent redoes the committed operation exactly once. A torn final
log line is ignored by readers and truncated only under the lock by the next writer.
Committed lines are never rewritten; cancellation recovery appends event retractions.
File-store run IDs are unique for the store's lifetime: creating a run with an ID
already held by a live or archived run fails, including caller-reserved IDs.

Run cleanup transfers a terminal run's log to `archived-runs` before removing its
current-state directory. The event feed reads its derived index to find changed
runs, then reads their live or archived logs. Writers update the index
under the same lock before publishing the head; a missing or stale index is rebuilt
from the logs.

Use a local filesystem that supports hard links. Network filesystems are unsupported.
The lock records its host, PID and process instance. Archon breaks it only when its owner
is provably gone. A live or unprovable owner produces `FileStoreLockHeldError` with the
owner and path. Inspect the named process before manually removing a lock. A stranded
`lock.break` needs operator inspection; time alone never proves ownership has ended.
An owner record whose PID is not a positive integer, in the lock or in a resource-slot
holder, fails the operation with `ProcessOwnerRecordError` naming its source; it is never
read as a dead owner. `archon ai capacity` lists such a provider-attempt holder with the
error, and `archon capacity release --attempt <attempt-id>` removes it. Each operation under the store lock removes `.lock-*` and
`.probe-*` scratch files left by a crashed process once their owner is provably gone.
New scratch names carry owner identity, allowing cleanup even when a crash leaves empty
or torn contents. Older UUID-only scratch files still require readable owner contents;
unreadable legacy residue stays and logs a warning on each locked operation.

The intent and file synchronization protect against process crashes. Power-loss durability
is limited by the platform's `fsync` guarantees; macOS does not force drive caches with
`fsync`, and Windows does not support directory `fsync` through this API.

Triggers work with file storage: `archon trigger whoami` records a local run-as identity,
and timer fire, admission, queueing, inspection and drain use the file store. Admission
commits the run, request and resource holder together. A terminal or missing run releases
its slot, and so does a run paused at a host-continued wait. A run paused because
its source is unreadable keeps its slot, including while waiting for a host that can read it.
A wait resume takes a slot again ahead of queued requests. When a resume of a run whose wait is due or
signaled, or whose pause is answered, is refused, the run records `capacity_wait` and
waits; a refused early resume records nothing.
Failed-run resume respects live holders, those waiting runs and queued requests.

The server refuses file storage because its routes read SQL. Provider concurrency caps
(`concurrency.providers`) and the run limit (`concurrency.runs`) require `store: database`
and fail at startup.
Per-user GitHub identity (`GITHUB_APP_ID` with `TOKEN_ENCRYPTION_KEY`) fails at startup under
file storage, because files hold no user tokens and a run would otherwise use the shared
token. A GitHub App without `TOKEN_ENCRYPTION_KEY` works. File-store runs never select or
deliver a stored AI credential (`archon ai key set`, `archon ai login`): providers
authenticate through their own login and environment credentials. Preflight checks environment credentials and the provider's
own login, including when the CLI supplies a user identity. State documents (`archon state`)
use the selected store. Files keep immutable JSON revisions under `state/<document-hash>/<revision>.json`, with a `name.json` record
containing the scope and name. Writes publish through the store-wide lock and recovery
intent. `workflow cleanup --yes` removes old revisions while keeping each document's latest
revision, including tombstones. User and stored credential management still require
database storage.

## SQLite (Default - No Setup Required)

With `store: database` (the default), **leave `DATABASE_URL` unset** in your shell and Archon's environment files. The app will automatically:
- Create a SQLite database at `~/.archon/archon.db`
- Initialize the schema on first run and skip startup writes when its completion proof is current
- Use this database for operations with `store: database`

A build running from inside an Archon home's `workspaces/` directory, such as a run's worktree or a managed clone, refuses to open any database, SQLite or PostgreSQL, while `ARCHON_HOME` names that home, because opening it would apply that build's migrations to the live database. Set `ARCHON_HOME` to a scratch directory to run such a checkout. The check reads only the home: with a scratch `ARCHON_HOME`, a set `DATABASE_URL` is opened as given, so unset it or point it at a scratch database.

**Pros:**
- Zero configuration required
- No external database needed
- Perfect for single-user CLI usage

**Cons:**
- Not suitable for multi-container deployments
- No network access (CLI and server can't share database across different hosts)

Every Archon process on a machine shares one SQLite file, and SQLite lets one writer at a
time hold its lock. A write transaction takes that lock when it begins (`BEGIN IMMEDIATE`),
so it never has to roll back because another process wrote between its reads and its
writes. The reports of the run limit, usage-limited starts and holds are the exception:
each runs as a read-only snapshot that does not wait on another connection's writer lock. When another process holds the lock past
the 5-second busy timeout, a statement or a write transaction's `BEGIN` keeps waiting
instead of failing: it retries with a growing pause of up to 2 seconds between attempts.
There is no deadline, so a run whose write is waiting stays alive until the lock clears.
While it waits, Archon logs `db.sqlite_busy_waiting` at warn level every 30 seconds. A
repeating warning points at a process that is holding the lock. Other SQLite errors still
fail right away. Schema convergence uses the same retry policy during synchronous database
open (`operation: 'open'`); a needed upgrade waits for the writer before the constructor
returns.

Each process also runs its own database calls one at a time, in order. That is a separate
wait from the one for another connection's lock: a statement queued behind a transaction
whose `BEGIN` is already waiting, even a read, stays queued until that transaction finishes.

Worktree cleanup first claims the registration with a short write that records the
removing process in its metadata (`worktree_removal_owner`). Git and filesystem
removal then run with no database transaction open. A second short write retires the
registration after success, or releases the claim after a failure, leaving the
registration active and the error reported. While a claim is held, a same-workflow
registration, adoption, and a run start in that checkout are refused. A claim whose
process has exited on this host is released by the next write that meets it; one from
another host stays until an operator removes the key from the environment's metadata.

Cleanup's claim holds registration exclusion through local checkout and branch removal.
Completion and merged cleanup never delete remote branches, including with force,
and note one still on the remote, because registration ownership cannot be proved after the claim
commits. Enable GitHub's
**Automatically delete head branches** setting for merged pull requests, or follow [manual remote branch recovery](/reference/cli/#recovering-remote-branch-cleanup).

## Remote PostgreSQL (Supabase, Neon, etc.)

Set your remote connection string in `~/.archon/.env` for user-wide settings or `<cwd>/.archon/.env` for project overrides. A target repository's `<cwd>/.env` is stripped at startup. See [environment file locations and load order](/reference/configuration/#env-file-locations) for precedence and the source-server exception. For Docker, use the [Compose `.env` file](/deployment/docker/#configure-env).

```ini
DATABASE_URL=postgresql://user:password@host:5432/dbname
```

**No manual migration step is required.** On startup, the Postgres adapter applies the bundled `migrations/000_combined.sql` inside an advisory-lock transaction. The SQL is idempotent (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`), so both fresh installs and version upgrades converge automatically — including new tables and columns added in later releases. A process that finds the schema already current skips this step; see [Schema initialization and upgrades](#schema-initialization-and-upgrades).

When PostgreSQL picks a statement or transaction as a deadlock victim or fails it for serialization (SQLSTATE `40P01` or `40001`), the adapter reruns it, up to four attempts in all, with a short growing pause between attempts, and logs `db.postgres_query_retry` or `db.postgres_transaction_retry` at warn level. A transaction reruns from its start. Other errors fail right away.

Admission (claims, starts, resumes and hold changes) takes an install-wide advisory lock for its decision. The reports of the run limit, usage-limited starts and holds take no such lock: each reads one `REPEATABLE READ READ ONLY` snapshot, so the web UI never waits on admission. A report can be momentarily stale against an admission that has not committed yet.

Every claim, start, drain, resume and hold change on the install takes one admission lock (PostgreSQL advisory lock 1797) for the rest of its transaction, so a transaction that holds it delays every machine's admissions while it stays open. When the Archon process itself holds a transaction up for a second or more, the transaction logs `db.postgres_transaction_stalled` at warn level when it ends. The process holds it up either between two of its statements (it was doing other work) or by a late event loop, which also leaves a result that already arrived unread, so the server shows the transaction `idle in transaction`. The line names the transaction (`name`, such as `admission.claim`, `admission.start`, `admission.drain`, `admission.resume` or `hold.set`), the advisory locks it held (`advisoryLocks`, where `1797:exclusive` or `1797:shared` is the admission lock), its statement count (`statements`), its time open (`totalMs`), the longest wait between two statements (`longestGapMs`) and the longest the event loop ran late while it was open (`eventLoopDelayMs`). No SQL text or parameters are logged. A transaction that was open a second or more while the process kept up, its time in the server, lock waits or the network, logs the same fields as `db.postgres_transaction_slow` at debug level: a slow but normal admission against a distant database is one of these, not a warning.

Schema initialization is serialized rather than retried; the former
`db.postgres_schema_init_retry` event is no longer emitted. A schema failure logs
`db.postgres_schema_init_failed` and rejects operations waiting for initialization.

Upgrades are verified, not assumed: CI applies the current schema on top of a database built from
every distinct schema Archon has ever released, re-applies it to confirm idempotence, and compares
the result against a fresh install — columns, indexes, column comments, constraints and sequences.
Run the same check yourself with `bun run check:schema-upgrades`. It creates and drops databases, so
it runs only on a server you name, and that server should be a scratch PostgreSQL you started for
it: set `PGHOST` or `PGHOSTADDR`, or a `DATABASE_URL` that carries a host. With none of them it
exits before connecting. `PGPORT`, `PGUSER` and a hostless `DATABASE_URL` do not name a
server on their own, and a `DATABASE_URL` in `.env` is not read.

If schema application fails (permissions, syntax error, network), the process aborts at the first DB operation with the underlying Postgres error logged at `db.postgres_schema_init_failed`.

Prisma Postgres works with the connection string it issues. Keep `sslmode=require` in it: without the parameter the first database operation fails with `read ECONNRESET`. Point a server at the direct host (`db.prisma.io`). The pooled host (`pooled.db.prisma.io`) pools in transaction mode: schema initialization, CLI commands and the API work through it, but it does not deliver `LISTEN` notifications, so the server logs `pg_notify.listening` and the console still shows runs started from the CLI only when the dashboard poller's 10-second backstop reads them.

## Local PostgreSQL via Docker

Use the `with-db` Docker Compose profile for automatic PostgreSQL setup.

Set in `.env`:

```ini
DATABASE_URL=postgresql://postgres:postgres@postgres:5432/remote_coding_agent
```

The app converges the schema automatically on startup (see the note above for remote Postgres). Both fresh installs and upgrades are handled by the same path; the `docker-entrypoint-initdb.d` mount in `docker-compose.yml` is now redundant and is retained only as a no-op on fresh volumes.

## Verifying the Database

**Health check:**
```bash
archon doctor
# The Database check reports whether the database is reachable, its schema vintage,
# and every table the engine expects that is missing. A missing table fails the check
# and is named. On PostgreSQL, starting Archon does not recreate it: restore the database
# from a backup, or accept that its rows are gone and run `archon home recreate-tables`,
# which recreates it empty.
```

## Schema Overview

The tables defined in `migrations/000_combined.sql` are prefixed with `remote_agent_`:

- **`remote_agent_codebases`** - Repository metadata
  - Commands stored as JSONB: `{command_name: {path, description}}`
  - Optional explicit AI assistant choice; `NULL` follows project configuration for new conversations
  - Default working directory
  - `storage_key` is the project key, recorded at registration and kept by a rename or a move. It names the project's storage folder and scopes its items, holds, state documents and credential defaults. NULL on a project an older version registered, whose key is derived from its name and directory until it is renamed or moved
  - `kind` (`'repo'` | `'folder'`, default `'repo'`) discriminates repo projects with Archon-managed git from folder projects (which run in place without managed git machinery, whether or not the directory has git)
  - Optional explicit base branch; `NULL` resolves the remote default when needed. Existing stored values remain explicit.

- **`remote_agent_conversations`** - Platform conversation tracking
  - Platform type + conversation ID (unique constraint)
  - Linked to codebase via foreign key
  - AI assistant type locked at creation
  - Nullable `user_id` records the first user who created the conversation (first-user-wins; later replies in the same thread are attributed on the workflow_run, not here)

- **`remote_agent_sessions`** - AI session management
  - Active session flag (one per conversation)
  - Session ID for resume capability
  - Metadata JSONB for command context

- **`remote_agent_isolation_environments`** - Worktree isolation
  - Tracks the git worktrees runs work in
  - A conversation's `isolation_env_id` names the worktree its next start works in, found again by its branch
  - Nullable `created_by_user_id` preserves the original creator across re-activation (the `ON CONFLICT DO UPDATE` clause intentionally omits this column)

- **`remote_agent_workflow_runs`** - Workflow execution tracking
  - Tracks active workflows per conversation
  - One run at a time works in a checkout. A run holds its checkout from the decision that admits it until it completes, fails or is cancelled: admitted and pending, running, or paused, at any age. A `pending` row nothing has admitted holds nothing. The claim that moves a pending run to `running`, and the resume of a failed run, read who holds the checkout under the admission lock in the transaction that moves the run. A start through `runStart` (`archon workflow run`, the console, chat's `/workflow`, `POST /api/run/start`) onto a held checkout is queued as a start request, with no run row yet, and admitted once the holding run ends; `archon workflow run --no-queue` refuses it instead and withdraws the request (exit 2, `refused`). A start that waits in its own process waits as `pending` for the holding run to end; when the holder is the run that started it from a node or one of that run's ancestors, it is cancelled before it runs with the holder in `held_by_run_id`. An admitted trigger start that names a branch gets its path only when it runs; its claim decides that path too. When another run holds it, the start waits the same way, keeping the resource slot and item admission gave it. While a start waits, its row's `metadata.start_wait` records `{ kind, heldBy?, since }`: `kind` is `checkout`, `resource`, `item`, `install_hold`, `hold` or `run_limit` (`hold` is a start a project or item hold keeps, `install_hold` one only the install hold keeps), `heldBy` the run that holds it when one does, and `since` when it began waiting for that. The claim that makes the run `running` removes it; a reader ignores it on a run that is not `pending`, and ignores fields and kinds it does not know. A failed run whose checkout another run has taken stays `failed` and can be resumed once that run ends. Workflows declaring `mutates_checkout: false` skip the rule, also when they start with `--adopt`. [Trigger admission](/guides/workflow-triggers/#choose-a-resource-capacity-and-overlap-policy) queues or skips guarded starts on held checkouts according to `overlap`, including checkouts held by manual runs or other resources. Read-only starts may proceed beside foreign holders, and beside read-only runs of their own resource; a run of their resource that may change the checkout still holds it against them. A `workflow:` sub-run shares its parent's checkout unless the node declares `isolation: worktree`, so a run's ancestors and descendants (via `parent_run_id`) never hold it out. Children of the same `fan_out` node share the checkout by design, with their descendants; each such pair is recorded as `workflow.checkout_shared` events. Other runs on the path, including children of a different node, are held out.
  - Stores workflow state, step progress, and parent conversation linkage
  - Nullable `user_id` records which user triggered the run
  - Nullable `item_id` references the [item](/reference/cli/#items) the run belongs to. Written once at creation; null for a run started with no item
  - Nullable `completed_outcome` is the outcome the run completed with, from its workflow's [`returns.outcome`](/reference/workflow-language/#workflow-signature-inputs-returns-and-inputs): an enum value as it is, a boolean as `succeeded` or `failed`. Written only by the write that completes the run, so it is null on any run that has not completed. Nullable `outcome` holds the boolean form only (its constraint admits `succeeded` and `failed`) and is written by that same write; binaries before `completed_outcome` wrote it while the run was still running
  - The `item_stopped` key of `metadata`, `{ summary }`, is written by the write that completes a top-level run on an item that stopped the item: its outcome is not in [`returns.ends`](/reference/workflow-language/#workflow-signature-inputs-returns-and-inputs) and it left no ask or wait, whether or not its end started a stage. The attention queue lists the item as `stopped` for this record while that run is the item's last step, no step start on the item still waits to be prepared or in a resource queue, no ask or wait on the item is open, no other step of it is pending, running or paused, and no readable merge is recorded on the item. An older binary ignores the key, but lists such a run as stopped while the stage it started is still waiting
  - The `observes_item` key of `metadata`, `true`, is written when a run of a workflow that declares [`observes: true`](/reference/workflow-language/#workflow-fields) is created. Such a run is not a step of its item: it is never listed as stopped, it does not close a stop, and it neither opens an end nor keeps one from holding. Older binaries ignore the key and count the run as a step
  - The `run_failed` key of `metadata` says what became of a top-level run's failure. `true` is written in the update that marks the run failed when no stop shows its failure: a run that observes its item, or a run with no `item_id`. Attention lists the run by it. `false` means the failure has ended, and nothing lists it again: it is written in the update that completes a later step on the item, in the one that completes or fails another run of the same failure (a restart of the run, a run that supersedes it, or one of theirs), and when the failed run is abandoned; for a run with no `item_id`, when the later run of the same workflow that closed it is deleted. A failed step without the key has not ended. A resume removes it. A run that observes its item or has none and failed without the key is not listed, unless it failed at launch. An older binary ignores `false` on a step, and a step it completes ends no failure: that failure stays listed until the next step completes under this version
  - The `approval` key of `metadata` is written only by versions before 0.20, at the approval gate, interactive loop gate, sub-run gate or write-back gate those versions paused on. 0.20 keeps the key and reads only whether it is present, to list such a paused run in attention as `unreadable` with reason `removed_approval_gate`; nothing continues, answers or fails that run.
  - Nullable `parent_run_id` (#2121 Phase 2) — self-referential FK (`ON DELETE SET NULL`) linking a `workflow:` sub-run to the run that spawned it; null for top-level runs. Makes the run tree walkable (`findChildRuns`/`getRunAncestry`) for the abandon cascade and cost roll-up.
  - `conversation_id` cascades on conversation delete: a hard `DELETE` of a conversation would erase its run rows and silently drop the live-run cleanup pin for their isolation environments (#2868). Soft delete is the only supported path — a future hard-delete must resolve live runs first.
  - The partial indexes `idx_workflow_runs_live` on `(started_at, id)` and `idx_workflow_runs_live_path` on `working_path` hold only runs that are not terminal. Resource and run-limit admission read the live runs through the first inside their write transaction, and the checkout rule looks up one checkout's live runs through the second, so neither reads the run history. Their predicate, and the term these reads state, names the live statuses (`status IN ('pending', 'running', 'paused')`) rather than excluding the terminal ones. SQLite uses a partial index only when the query states its predicate as written. PostgreSQL, before it has statistics for a restored or bulk-loaded history, estimates a `NOT IN` as matching nearly every row and would scan that history. The admission read of one item's live runs also names `idx_workflow_runs_live` with `INDEXED BY` on SQLite, which would otherwise search `idx_workflow_runs_item_started` through every terminal run of a long-lived item
  - The partial index `idx_workflow_runs_item_steps` on `(item_id, started_at)` holds only the runs on an item that do not observe it (no `observes_item` key in `metadata`). The stopped-item read seeks an item's later steps and its last step through it, so an item that workflows keep observing adds nothing to the read, and the attention stream's per-tick read stays bounded by the runs and items it names. Its predicate is the read's step term as the read states it, which SQLite and PostgreSQL both need in order to use the index. The full `idx_workflow_runs_item_started` stays for reads of every run on an item
  - The partial index `idx_workflow_runs_open_failures` on `(item_id)` holds the failed top-level runs on an item whose failure has not ended (`run_failed` in `metadata` is not `false`), so a read of one item's failures does not visit its run history. Its absence also tells an upgrade that this database has not had its older failures marked: before it creates the index, the upgrade writes `run_failed: false` on the failures that a later run had already hidden under the rule before 0.22. Do not drop or rename it: the next upgrade would mark failures that are still open
  - Reading who holds a checkout, which every worktree removal does, looks up the runs attached to it through one index per way a run is attached: `idx_workflow_runs_env` and `idx_workflow_runs_owned_env` on the environment ids in `metadata`, `idx_workflow_runs_codebase_path` on `(codebase_id, working_path)`, and the conversation's environment. `idx_workflow_runs_handoff_from` and `idx_start_binding_checkout_from` find the runs and waiting starts those runs handed the checkout to, and `idx_workflow_runs_asks_worktree` the ended runs whose open asks or waits will hand it on. The cost follows the checkout's own runs, not the history of other checkouts. On PostgreSQL the read spells some equalities as a range, because the planner otherwise scans every run when one conversation or path holds most of them. On SQLite, a run whose `metadata` is not valid JSON is found through its path or conversation only
  - The partial index `idx_workflow_runs_wake` holds the wake pass's candidates: paused runs, and failed runs whose `scheduled_resume` (a quota resume an older binary scheduled) has a `resumeAt` and no `triggeredAt`. The 5-second wake query states that predicate as a term its branches already imply, and on SQLite names the index with `INDEXED BY`, because without `ANALYZE` statistics SQLite prefers the `status` index, and with them it scans the table

- **`remote_agent_workflow_events`** - Step-level workflow event log; see [node execution records](/reference/node-execution/) for payloads and resume compatibility
  - Records step transitions, artifacts, and errors per workflow run
  - Every provider event a workflow node streams, as `provider_event` rows: the engine envelope (`attemptId`, `seq`, `observedAt`, `event`) in `data`, the node in `step_name`. The same envelope is a `provider_event` line in the run's JSONL log. `GET /api/workflows/runs/{runId}/provider-events` serves them; the run-detail route leaves them out. [Run retention](/reference/configuration/#run-file-retention) deletes the streamed text and heartbeats among them except each attempt's first event (`seq` 0), so a cursor `after` an attempt keeps its place
  - Enables workflow run detail views and debugging
  - On PostgreSQL, `event_order` follows commit order: a row committed later always has a higher value. A deferred constraint trigger (`archon_workflow_event_order`) assigns it at commit while holding an advisory lock, so committing event writers draw values one at a time. Both SQL dialects retain the committed head in `remote_agent_workflow_event_sequence`, so event or run deletion never moves it backwards. PostgreSQL draws from its non-reusing sequence, which each convergence moves past the head and the archive if it is behind, as it is after the events table was lost and recreated; SQLite increments the high-water row under its single writer
  - Within one process, a run's standalone event writes (those not part of a larger transaction) go to the database one at a time, in the order they are issued, so they commit and read back in that order. Writes for the same run from two processes (for example the CLI and the server) are not ordered against each other
  - The dashboard event poller follows the store's commit-ordered event feed (`event_order`) across all runs and is the console dashboard stream's only source: it maps each dashboard-relevant row to one frame, whichever process wrote it. The server's own workflow events wake it at once. Delivery is best effort, not an event history: a reconnecting client gets frames sent while it was away only within the stream's short replay buffer, and should refetch state after a longer gap. On PostgreSQL an `AFTER INSERT` trigger (`archon_workflow_event_notify`) calls `pg_notify('archon_dashboard_event', …)` so runs started out of process (every `archon workflow run`, which executes in a detached process) stream live to the console; on SQLite the poller picks them up within its interval. The trigger is Postgres-only and best-effort (a role without `CREATE TRIGGER` degrades to poll-only, not a boot failure).
  - A `BEFORE DELETE` trigger copies each deleted row into `remote_agent_workflow_event_archive`, which has the same columns and no run foreign keys, so cursors saved before a deletion can still read the payload. Run retention is the exception: it deletes the streamed provider events (reply and reasoning text, heartbeats) of the runs it covers, and their archive copies with them, so the space becomes reusable (see [Store event feed](#store-event-feed) for which runs). Schema apply adds any column the events table gains to the archive as well
  - The partial index `idx_workflow_events_metrics` covers only `node_completed` rows whose `structured_output` has a `metrics` key, so [metric](/guides/metrics/) queries skip every other completion. Its predicate is textually the same as the metric records query's, which SQLite needs to use a partial index; SQLite also names it with `INDEXED BY`, because without `ANALYZE` statistics it prefers the `event_type` index
  - [Run retention](/reference/configuration/#run-file-retention) reads each batch through `idx_workflow_events_order`. SQLite names it with `INDEXED BY`, because without `ANALYZE` statistics it prefers the `event_type` index and would read every provider event in each batch
  - `idx_workflow_events_run_type` on `(workflow_run_id, event_type)` serves reads of chosen event types for a list of runs, such as run listings and the steps a metrics report reads. It reads only the requested types of each run, skipping its high-volume `provider_event` rows, and gives SQLite a better choice than walking the `event_type` index across every run

- **`remote_agent_workflow_event_sequence`** - Single-row high-water mark of committed `event_order` values; it never moves backwards when events or runs are deleted

- **`remote_agent_messages`** - Conversation message history
  - Persists user and assistant messages with timestamps
  - Stores tool call metadata (name, input, duration) in JSONB
  - The `nodeText` key of `metadata`, `{ stepName }`, marks a message that relays an agent node's own text, which the run also records as provider events under that step. The console's run log draws that text from the provider events and leaves the marked message out. Older binaries ignore the key
  - The `engineNotice` key, `true`, is on every other message the workflow engine sends. A message with either key tells the console the run was recorded by an engine that marks its relays, so an unmarked message in it is not one. Older binaries ignore the key
  - Enables message history in Web UI across page refreshes
  - Nullable `user_id` on user-role rows (NULL on assistant rows since the AI isn't a user)

- **`remote_agent_codebase_env_vars`** - Per-project env vars for workflow execution
  - Key-value pairs scoped to a codebase
  - Injected into Claude SDK subprocess environment at execution time
  - Managed by opening **Environment variables** from the project row in the console project rail; `env:` in `.archon/config.yaml` for CLI users

- **`remote_agent_users`** - Archon-internal user identity
  - One row per human (or bot) across all platforms
  - Created lazily on first sight by any chat/forge adapter
  - `display_name` and `email` are nullable until enrichment succeeds
  - `role` (`VARCHAR`, default `'admin'`) stores `admin` or `member`. Archon explicitly writes `member` when creating a user. The database default stays `admin` for older binaries; upgrading preserves every existing user's role. Operators manage roles with [`archon user`](/reference/cli/#user). Only a run's starter or an admin can act on it; see [Who can act on a run](/reference/security/#who-can-act-on-a-run). Existing multi-user installs remain unprotected until the operator demotes users who should not be admins

- **`remote_agent_user_identities`** - Platform-to-Archon user mapping
  - One row per `(platform, platform_user_id)` pair — Slack U-id, GitHub login, the `web` Better Auth user id, etc.
  - `UNIQUE(platform, platform_user_id)` enforces deduplication at the DB level
  - References `users.id` with `ON DELETE CASCADE` (deleting a user removes their identity mappings)
  - All user_id FKs on the four tables above use `ON DELETE SET NULL` so future user deletion never destructively cascades

- **`remote_agent_workflow_run_node_sessions`** - Private provider session handles within a workflow run
  - Keyed by `(workflow_run_id, node_id)`; deleted with the owning run
  - Stores the provider and session ID for same-run session lineage; excluded from run and event APIs

- **`remote_agent_workflow_node_sessions`** - Per-node provider session IDs persisted across workflow re-runs
  - Opt-in via `persist_session` or `context: same`; keyed by `(workflow_name, node_id, scope_key, provider)`
  - For `persist_session`, `scope_key` is the UUID of the conversation that launched the run (`parent_conversation_id`, else `conversation_id`). A run with neither has no scope, so it reads and writes no rows here
  - For `context: same`, `scope_key` is `item:<item_id>` and `node_id` is the node's qualified path (`<group>.<node>` inside a `loop_group`). A run without an item reads and writes no such rows
  - `model` is the model the session ran on, or NULL when the node resolved none; rows written before the column existed read as NULL. A `context: same` node does not continue a session recorded under another provider or model
  - A run reads its scope's rows once at start, and each node writes its finished session back, so concurrent runs end with the session that finished last
  - No FK on `scope_key`, so a conversation delete does not cascade here. Soft delete plus a never-reused UUID makes the leftovers harmless; a future hard-delete must delete by `scope_key` itself — the mirror of the cascade caveat on `remote_agent_workflow_runs` above.

- **`remote_agent_user_github_tokens`** - Per-user GitHub device-flow tokens
  - Encrypted at rest (AES-256-GCM); one row per Archon user (`UNIQUE(user_id)`), cascades on user deletion
  - Numeric `github_user_id` anchors the commit no-reply email

- **`remote_agent_user_provider_keys`** - Per-user AI-provider credentials older builds stored (API key or OAuth subscription blob). This build only reads it, once per row, to adopt each as a named credential; older binaries may still use it
  - Encrypted at rest (AES-256-GCM, same `TOKEN_ENCRYPTION_KEY`); one row per `(user_id, provider)`, cascades on user deletion
  - `provider` holds **vendor-canonical** credential ids (`anthropic`, `openai`, `github-copilot`, plus Pi backend vendors) — legacy `claude`/`codex`/`copilot` rows are renamed by an idempotent startup data fix (the vendor row wins when both exist)

- **`remote_agent_credentials`** - The install's named AI credentials (#6520): API keys, OAuth subscription blobs and Claude Code setup tokens
  - Encrypted at rest (AES-256-GCM, same key); one row per `(vendor, name)`; `kind` records `api_key` vs `oauth`
  - `vendor` has no CHECK, so a new vendor needs no schema change

- **`remote_agent_credential_defaults`** - Which credential the install (`project_key` NULL) or a project spends per vendor, by credential name
  - One install default per vendor and one per `(vendor, project_key)` (partial unique indexes); written only by `archon credential use` (`credentialUse`)
  - No foreign key to `remote_agent_credentials`: a default whose credential was removed stays, so the runs it covers refuse instead of falling back

- **`remote_agent_credential_adoptions`** - Each `remote_agent_user_provider_keys` row already adopted as a named credential, so the adoption runs once per row and a credential the operator removes never comes back. The adopted credential is named after its user's display name (lowercased, spaces as hyphens) when that is unique for the vendor, else the user id; a vendor with a single row also gets it as the install default

- **`remote_agent_user_ai_prefs`** - Per-user AI preferences (personal model tiers, `@custom` aliases, default assistant + default chat model)
  - NON-encrypted (model names aren't secrets); one row per user (`UNIQUE(user_id)`), cascades on user deletion
  - `tiers` / `aliases` are JSON-as-TEXT; folded into model resolution above the install and repo config. `default_provider` covers chat and, for `claude` and `codex`, the tiers nobody has set, unless the run's `--config` sets an assistant; a workflow node uses the install or repo default when it, its workflow and the run's config give no provider. `default_model` pins the user's direct-chat model (written atomically with `default_provider`; applied only when the effective chat provider matches, and never to workflow nodes). Resolution follows the **acting user**: workflow runs use the run starter; chat turns use the message **sender** (the conversation creator's row is only a fallback when no sender identity resolves)
  - Editable via the console "Just me" scope, `archon ai … --scope user`, or `/api/auth/me/ai-prefs*`

- **`remote_agent_operator_tokens`** - Named [operator tokens](/reference/api/#operator-tokens) (`archon operator token create`)
  - `token_hash` is the hex SHA-256 of the token (`UNIQUE`); the token itself is never stored. `name` is the declared name a request with the token records; names may repeat
  - Revoking a token deletes its row, so its next request is refused

- **`remote_agent_web_push_subscriptions`** - Browsers opted in to run-attention Web Push
  - One row per browser endpoint (`UNIQUE(endpoint)`), owned by the user who enabled it and cascaded on user deletion; only that owner can delete it
  - Stores the endpoint and its encryption keys; every row on the install receives notices, and the attention router removes rows the push service reports as expired (404/410)

- **`remote_agent_schema_version`** - Schema vintage and completion metadata
  - Records the Archon build that created the database and the build that last applied its schema
  - A single row (`id = 1`); databases predating this table retain an unknown creation version
  - Nullable `schema_fingerprint` is separate, adapter-owned completion metadata. Each adapter publishes it only after successful convergence. Older writers can omit it

- **`remote_agent_state_revisions`** - Durable project and install JSON documents and their audit history
  - Primary key: `(project_key, name, revision)`; optimistic writes append a revision
  - Full JSON value (up to 64 KiB), operation, writer identity or run/node, and creation time
  - SQL `NULL` value is a tombstone; run IDs have no foreign key so run cleanup preserves state

- **`remote_agent_start_receipts`** - Source delivery receipts
  - Records source instance, delivery ID, content digest, timestamps, and matching outcome
  - Nullable `item_key` is the key the start named (`trigger fire --item`, or inherited from the firing run), recorded before the item's project is known
  - `answer_owed` is true when the start's caller was answered before the start settled (it waits, is queued, or did not read) and has not been shown a refusal since; attention then lists a later refusal of a hand start that names no item. Null on every other receipt, and on one an older binary wrote, which no upgrade fills in
  - Deduplicates deliveries by `(source_instance_id, delivery_id)` when the source supplies a delivery ID; `delivery_id` is nullable, and the unique constraint does not deduplicate receipts without one

- **`remote_agent_items`** - The durable thing runs are about
  - `id`, `project_key`, `key`, `created_at` and `title`; `(project_key, key)` is unique. `title` is what the item is called, null until `archon item title-set` sets it. `project_key` is the engine's project key, the one `remote_agent_state_revisions` scopes by
  - Holds no status, stage or config. Where an item stands is derived from its runs
  - Written the first time a start, run, ruling or link names the key in a project; a start names it when it is accepted, before it is prepared, or when it is prepared if its checkout gave no project before. The engine gives `key` no meaning and never parses it

- **`remote_agent_item_rulings`** - Rulings on an item: decisions recorded without a question, and their withdrawals
  - Append-only: a row is a ruling (`text` set) or the withdrawal of one (`withdraws` names it); no row is updated, and no column records where the item stands
  - `item_id`, `text`, `by_declared` or `by_user_id` (who, when they said), `via` (the surface), `from_run_id` and `from_node_path` (the calling run and node, unverified, with no foreign key) and `created_at`
  - `UNIQUE(withdraws)` refuses a second withdrawal. `id` is text in both dialects. The engine stores the text and never reads it

- **`remote_agent_item_ends`** - Ends of an item: a statement that nothing more will happen on it, by an operator (`archon item end`) or by the engine when a run completes with an outcome its workflow lists in [`returns.ends`](/reference/workflow-language/#workflow-signature-inputs-returns-and-inputs) (`via` `engine`, `from_run_id` the run, `from_node_path` its `returns:` node, no `by_*`)
  - Append-only: no row is updated or deleted. `seq` is the recording order and `id` is text in both dialects
  - `item_id`, `reason`, `by_declared` or `by_user_id`, `via`, `from_run_id`, `from_node_path` and `created_at`, as for rulings
  - A binary that predates the table never reads it and shows the item as before
- **`remote_agent_item_end_runs`** - The runs an end saw on its item's steps and below them, copied in the transaction that records the end; an end a finishing outcome records copies only the steps that started no later than its run
  - One row per run: `end_id`, `run_id` (no foreign key) and `execution_claim`, the run's metadata claim, which every resume writes fresh
  - An end holds while every step on its item, and every run below one, is one it saw and not resumed since, none of them is live, and no start of a step is queued on the item. A run that records `observes_item` is not a step and is not read, and a queued start whose prepared launch records it counts for nothing; a binding not yet prepared has no role and does not open the end. A new step or a resume, even from a transaction that overlapped the end's, opens the item while that run exists. The rule reads only the runs that exist, so deleting runs the end saw leaves it holding, and deleting the run that opened the item makes it hold again
- **`remote_agent_refused_start_runs`** - The runs a refused binding start saw on the items with its key and below their steps, copied in the transaction that records the refusal, as an end's are
  - One row per run: `receipt_id` and `binding_id` (the refused binding row, deleted with it), `run_id` (no foreign key) and `execution_claim`
  - The refusal still stops its item while every step there, and every run below one, is one it saw and not resumed since; a step started by the same receipt, or by the same engine event (the same `source_actor` and `delivery_id` on a run-ended, run-failed or asks-settled receipt; each failure of a run is its own delivery), is left out of that comparison. `runs_seen_recorded` on the binding row marks the copy made, since an empty copy is valid. NULL means an older binary recorded the refusal, before the table or after it beside a newer binary; such a refusal is read by the rule that binary listed it by, a step started on the item after its row was last written
- **`remote_agent_item_merges`** - The merge of an item's change, as the forge reported it (`archon item merge-record`, a run's `pr.merge`, or, `via` `engine`, a run's end or the server's and `workflow wake`'s read of a pull request a hold waits for)
  - Append-only, one row per item: `item_id` is the primary key, so the fact is recorded once and a second report keeps the first
  - `change` (the forge's identity of the merged change, never parsed), `merge_commit` (nullable), `merged_at` (the forge's merge time), `via`, `from_run_id` and `from_node_path` (the calling run and node, unverified, with no foreign key) and `created_at`
- **`remote_agent_item_landings`** - The branch an item's change lands on (`archon landing record`)
  - One row per item: `item_id` is the primary key, and recording again replaces the row
  - `branch`, `from_run_id` and `from_node_path` (the calling run and node, unverified, with no foreign key) and `recorded_at`
- **`remote_agent_item_run_configs`** - The [run config](/reference/cli/#workflow-config) an item carries: a fresh start on the item that names no config runs on it (`archon workflow config`, or a start that names a config)
  - One row per item: `item_id` is the primary key, and recording again replaces the row. A run keeps the config it started with; only a later start reads the row
  - `run_config` is the layer sealed as a run's `metadata.run_config` is (JSONB on PostgreSQL, text on SQLite), so env values are never stored in plaintext
  - `by_declared` or `by_user_id`, `via`, `from_run_id`, `from_node_path` (the calling run and node, unverified, with no foreign key) and `created_at` record who set it, as for rulings
  - The table is created once, and that upgrade copies each item's config from its latest run (`via` `upgrade`, `created_at` that run's start). A later schema apply copies nothing. A binary that predates the table never reads it
- **`remote_agent_item_changes`** - The change proposed for an item, such as its pull request URL (`archon item change-record`, or an applied `archon forge pr.create` on a run with the item)
  - One row per item: `item_id` is the primary key, and recording again replaces the row
  - `change` (the forge's identity of the change, never parsed), `from_run_id` and `from_node_path` (the calling run and node, unverified, with no foreign key) and `recorded_at`
  - When a run on the item ends and the item has no merge, the engine reads the change's merge from the forge and records one it reports in `remote_agent_item_merges`. A binary that predates the table never reads it
- **`remote_agent_item_priorities`** - An item's own priority (`archon item priority-set`)
  - One row per item: `item_id` is the primary key, and the row existing means priority. Clearing deletes the row. An item `part_of` one with a row, through active links at any depth, has priority too; that is resolved on each read, never stored
  - `item_id` is its only column
  - Admission orders queued start requests by priority, then `queue_position`. No request column changes, so an older binary admits by `queue_position` alone
- **`remote_agent_item_tracker_destinations`** - One row per item tracker destination (`tracker:<project>`)
  - The row exists once the destination's activation baseline is committed (`activated_at`), so a later activation by any process does not baseline again
  - `pass_owner_host`, `pass_owner_pid`, `pass_owner_instance` and `pass_started_at` name the process running the destination's pass, all null when none runs; one pass runs at a time across the server and CLI processes. `pass_requested` is 1 when another process asked the holder for one more pass
  - What the tracker showed stays in its `attention_notice_sent` ledger rows, not here
- **`remote_agent_item_links`** - Links between items: accepted, directed relations
  - One row per link, read from `from_item_id` to `to_item_id`, with `kind` one of `depends_on`, `part_of` or `duplicate_of`. The engine acts on a link as the [CLI reference](/reference/cli/#link) describes; an active `part_of` carries the landing branch of the item it points at (`remote_agent_item_landings`). The kind is checked in code, not by a database constraint, so a later kind needs no schema change; a binary that reads a kind it does not know reports that link as unreadable and reads the rest of the item
  - `by_declared` or `by_user_id`, `via`, `from_run_id`, `from_node_path` and `created_at` record who recorded the link, as for rulings. They and the link itself are never updated
  - Ending a link writes the `ended_*` columns once (`ended_at`, `ended_via`, who, and the calling run); the row is kept, never deleted. `ended_at` and `ended_via` are set together
  - While `ended_at` is null, `(from_item_id, to_item_id, kind)` is unique (a partial unique index), so an active link is stored once. A link joins two different items. The schema allows the two items to be in different projects; the CLI records links within one
  - The partial index `idx_item_links_active_to` on `to_item_id` holds only links not ended. With `idx_item_links_active`, which leads with `from_item_id`, an item's active links are read from both sides without its ended link history; the attention stream reads them to find which items a run's change can show or hide a stopped item on
  - `seq` orders links as they were recorded. `id` is text in both dialects
- **`remote_agent_item_asks`** - Asks a completed run left on its item ([`returns.asks`](/reference/workflow-language/#asks-decisions-a-run-leaves-on-its-item))
  - Opened in the write that completes the run; `run_id` is the run that left the ask and names its set, `workflow_name` the run's workflow, `position` its place in the set and `ask` the JSON the run left
  - Closes once: `closed_as` is `answered`, `withdrawn` or `replaced`, NULL while open. An answer or withdrawal sets `answer` (answers only), `closed_at`, `closed_via`, `closed_by_declared` or `closed_by_user_id`, and `closed_from_run_id` and `closed_from_node_path` (unverified); a replacement sets `closed_at` and `replaced_by_run_id`
  - `run_id` has no foreign key, so run cleanup keeps the record: the item read takes its asks, their answers and its settled sets from these rows. `ask` and `answer` are read tolerantly, since more than one binary reads them. The `ask_answered`, `ask_withdrawn` and `asks_settled` events on the run that left the set notify readers of the run's event tail, and go with that run
- **`remote_agent_attention_claims`** - An operator's [claim](/reference/cli/#workflow-claim) on an attention item, keyed by the item's `ref`
  - One row per claimed ref: an ask's, or one pause of a run. `by_declared` or `by_user_id` names the holder, as an ask's close names its answerer; both NULL names nobody (an operator that gives no name is recorded under the install operator's name)
  - Held while `lease_ends_at` is after now. Nothing sweeps or marks a row: every read compares the lease with now, and a later claim write deletes lapsed rows. Releasing deletes the row
  - The answer to an ask and to a `wait: attention` pause reads the claim inside its own transaction, so an answer and another operator's claim never both pass. No foreign key: a claim on an item that closed is simply moot
  - The attention sequence (`remote_agent_attention_sequence`) is a value that triggers on every table the attention readers read advance on each write that changes a row, so attention waiters in any process wake instead of re-reading the list on a timer. A host's attention observer (below) advances it too, when what it observes changes. A one-row table on SQLite, advanced in the writer's transaction; a sequence on PostgreSQL, whose advance is announced with `NOTIFY archon_dashboard_event` (payload `attention`) when the writer commits. It carries no item content
- **`remote_agent_attention_observers`** - Which process on a host probes the attention kinds no write opens (a run's owner gone, `no_waker`, trigger files that do not read), keyed by `host_id`, the install's trigger host
  - `holder` names the process (its machine, pid and a random part); it holds the row while `lease_ends_at` is after now. A process contends only while it has an attention waiter: it takes a lapsed lease over, renews its own every probe, and sets `lease_ends_at` to the epoch before its last waiter returns. A process that is killed leaves its lease running; the next contender on the same machine takes it over once it finds the holder's pid gone. Nothing sweeps a row
  - `observed` is a digest of the holder's last observation, never its content. A write that changes it advances the attention sequence in the same transaction, so waiters wake only when the result changes, also across a change of holder
  - No attention reader reads it, so no trigger counts it. No foreign key
- **`remote_agent_item_waits`** - What a completed run said its item waits for outside Archon ([`returns.waits`](/reference/workflow-language/#waits-what-an-item-waits-for-outside-archon))
  - Opened in the write that completes the run; `run_id` is the run that left the wait and names its set, `workflow_name` the run's workflow, `position` its place in the set, `event` and `about` what it waits for, `about_kind` the form of `about` (`commit`, the exact value an event carries, the default and what rows written before the column read as; or `branch`, when `about` is a branch name met the first time the branch settles green), `since_commit` the commit a branch wait counts from, where green or at a newer commit meets it (NULL when only a green head does, and on rows written before the column; an older binary ignores it and waits for a green head), `subject_kind` and `subject_number` the issue or pull request it names (`pr` or `issue` and its number; NULL when it names none, and on rows written before the columns existed; `branch`, with no number, for a wait about a branch, which names no subject: an older binary ignores `about_kind` and matches `about` as text, but only ever a wait whose `subject_kind` is NULL, `pr` or `issue`, so it never meets a branch wait, and reads the unknown kind as no subject), and `deadline_at` when it falls due (`created_at` plus its `within_minutes`). A wake binding that maps no item matches a wait by its subject, and every wake compares `about` and `about_kind` together
  - A set closes once, all its rows together: `closed_as` is `met`, `replaced` or `withdrawn`, NULL while open, with `closed_at`. A met set records the receipt and binding the event started in `met_by_receipt_id` and `met_by_binding_id`, written in the transaction that records the event; a replaced one `replaced_by_run_id`
  - Nothing reads `deadline_at` but the attention queue, which lists an open set past it as overdue. `run_id` has no foreign key, as for asks
- **`remote_agent_source_bells`** - What a webhook delivery says may have changed, for the processes that observe its source to [read now](/guides/workflow-triggers/#what-a-delivery-starts)
  - One row per source, repository, `kind` (`commit`, `branch`, `pr`, `label` or `opened-issues`) and `name` (the commit, branch, pull request number or label, or empty for opened issues). Ringing it again writes a new `ring_id`, which is how an observer tells it from one it has heard
  - A hint, not a record: no reader claims or deletes a row, so every observer hears each one; a delivery deletes rows rung more than 10 minutes ago, and the source's poll covers a bell nobody heard. An observer passes over a `kind` it does not know. No foreign key, and no attention trigger counts it

- **`remote_agent_start_receipt_bindings`** - Per-binding preparation state for a source receipt
  - Keyed by `(receipt_id, binding_id)`; deleted with the owning receipt
  - Tracks binding revision, host, intent, preparation status, owner, and error
  - `preparation_error` on a `pending` row is the fault that stopped its last preparation, redacted; null when none did. The write that puts the row back to pending sets it, a later try that gets past the fault clears it, and the `drain_failed` attention item lists the start with it
  - `event_input_names` lists which of the intent's inputs came from the source event; preparation passes those only to a workflow that declares them
  - `start_limit` holds the binding's start limit (JSON) and `grants_limit` the name of the limit it grants; kept beside the intent, which older binaries parse strictly. A start refused at its limit is `rejected` with the reason in `preparation_error`
  - `runs_seen_recorded` is set by the write that records a refusal once it has copied the runs the refusal saw into `remote_agent_refused_start_runs`; null on any other row, and on a refusal an older binary recorded, which no upgrade fills in
  - `withdrawn_at` is when an operator withdrew the start before it was prepared, or once it was refused on no item (`archon trigger withdraw`); its preparation status is `complete` then, which no binary prepares, lists as refused or retries. A refused one keeps its `refusal` and `preparation_error`. Null on any other row: a start withdrawn from the queue is recorded on its request
  - `withdrawn_via`, `withdrawn_by_declared`, `withdrawn_by_user_id`, `withdrawn_by_proof`, `withdrawn_from_run_id` and `withdrawn_from_node_path` say who withdrew it and from which surface, run and node; all null on a start an older binary withdrew

- **`remote_agent_resource_slots`** - Keyed resource capacity
  - Stores capacity per `resource_key` for workflow and provider-attempt admission

- **`remote_agent_install_hold`** - The install hold (`archon hold set|withdraw`)
  - One row (`id = 'install'`) while the hold is set, with `set_by` (the CLI identity that set it), `set_at`, an optional `reason`, and `set_id`, a value new on each set, so a withdrawal or an allow can name the set it means even when two sets share a `set_at`. A row an older binary set has no `set_id`; a withdrawal that names a set keeps it. No row means no hold
  - Admission reads it under the admission lock and admits no new run while it is present, unless an allow excepts it. Binaries older than the table never read it

- **`remote_agent_holds`** - Holds on one project or one item (`archon hold set --project|--item`)
  - `scope` is `project` or `item`; `project_key` names the project, and `item_id` the item for an item hold, which also covers every item `part_of` it through active links. One row per project and per item (partial unique indexes), with `set_by`, `set_at` and `reason`
  - Binaries older than the table do not read it and admit past these holds; they still honour the install hold

- **`remote_agent_until_holds`** - Holds on one item until another item has landed or a pull request has merged (`archon hold set --until-item`, `--until-pull-request`)

- **`remote_agent_pull_request_reads`** - What the forge last said of each pull request such a hold waits for, and when it may be asked again

- **`remote_agent_run_holds`** - Run holds the engine sets on an ended run whose host commands it could not confirm stopped ([run holds](/reference/cli/#run-holds))
  - One row per held run (`run_id`, deleted with the run), with `set_id`, `set_by` (`engine`), `set_at` and a `reason` naming what was not confirmed. `archon hold withdraw --run` deletes it
  - Admission and checkout claims count a held run as occupying its resource slots and its checkout, as a live run does. Binaries older than the table do not read it: their admission frees a held run's slots, though not its checkout

- **`remote_agent_hold_allows`** - Allows (`archon hold allow`): an exception for a project or item to one broader hold
  - Names the hold it excepts: `excepts_hold_id` for a project or item hold (deleted with it), or `excepts_install_at` and `excepts_install_set_id`, the `set_at` and `set_id` of the install hold it excepted, so an install hold set again is a different hold the allow does not except. An allow with an `excepts_install_set_id` matches the install hold by `set_id`; one without (an older binary wrote it, or it excepts an install hold an older binary set) matches by `set_at`. Withdrawing a hold deletes its allows in the same transaction

- **`remote_agent_resource_slot_holders`** - Resource capacity holders
  - Tracks workflow runs and provider attempts occupying a slot
  - Provider-attempt holders record their owner host, PID, and instance

- **`remote_agent_resource_start_requests`** - Durable workflow-start requests
  - Stores prepared launches, overlap policy, admission status, and blockers
  - Prepared launches are versioned. Version 2 carries the run's `origin`; version 1 launches queued by older binaries are still admitted, with their conversation and user read as the origin. Older binaries cannot read version 2, so before downgrading, drain or withdraw any queued request with it and let every run admitted with it end; see [Persisted JSON documents](#persisted-json-documents)
  - `queue_position` orders waiting requests, after their item's priority (`remote_agent_item_priorities`); optional receipt and binding linkage preserves source provenance
  - Nullable `item_id` references the item a start named, resolved when the binding is prepared, so a start that waits for capacity already has its item. The run takes it at admission
  - Nullable `start_limit` (JSON, read tolerantly since more than one binary reads it) and `grants_limit` (a limit name) record the start limit a binding start counted under and the limit it granted. A binding's start limit on an item is derived from these rows, their `status` and `queue_position`, at admission and in the item read; it is never kept as a counter. Rows are never deleted

- **`remote_agent_host_drains`** - The last drain outcome of each host whose drain failed
  - `host_id`, `outcome` (`failed` or `ok`), `cause` (the redacted failure, set only when `failed`) and `outcome_at` (when the current outcome began, so a host that keeps failing keeps its first failure time)
  - Written by every drain of a host, and by a run end on a replaced engine that cannot start the installed engine's drain. A host that never failed has no row
  - Read by the `drain_failed` attention item, listed while starts wait on a failed host (or, without a row here, while a start there holds a `preparation_error`), and by the `unreadable_start` item of a queued start on that host, which carries the failure in place of `drain_failed`

- **`remote_agent_start_limit_resets`** - When a start limit on an item last reset
  - One row per run that completed on an item that has a start limit or a grant, written under the admission lock in the transaction that completes the run: `item_id`, the run's `workflow_name`, its completion as `reset_at` (for display), `after_position`, the highest request `queue_position` at that moment, and `queued_ids`, a JSON array of the item's limit requests still queued then
  - A limit whose `resetOn` names that workflow counts, from its latest row (highest `id`), only requests above `after_position` or listed in `queued_ids`. Event order, not time, so a start and a reset in the same second still order
  - Kept apart from the run row so run cleanup does not bring earlier rounds back. Rows are only inserted

- **`remote_agent_start_grants`** - An operator's grant of one more start past the start limit that refused a start
  - Written by `archon trigger retry --grant`, in the transaction that records the retry's receipt: the refusal it answers (`refusal_receipt_id`, the first receipt of the retry chain, and `binding_id`), the `item_id`, the retry's receipt (`retry_receipt_id`), the limit (`limit_name`) and who granted it, in the act columns a ruling has (`by_declared`, `by_user_id`, `by_proof`, `via`, `from_run_id`, `from_node_path`, `created_at`)
  - One row per refusal (primary key `refusal_receipt_id`, `binding_id`), so a refusal is granted once, however often it is retried
  - `request_id` is set by admission, in the transaction that writes the retry's request, when the limit is used up and the grant lets that start through. The item's `startLimits` then count the start as granted and used. A grant whose `request_id` is null is unused: its retry was refused before admission used it (the refusal no longer stood), or its queued request went back to preparation, which clears it. An unused grant moves to the next retry of the same refusal that is granted

- **`remote_agent_auth_user` / `remote_agent_auth_session` / `remote_agent_auth_account` / `remote_agent_auth_verification`** - Better Auth tables for opt-in web login
  - **PostgreSQL only.** Always created on Postgres via the idempotent schema apply, but populated only when web auth is enabled (`DATABASE_URL` + `BETTER_AUTH_SECRET`)
  - Owned and shaped by Better Auth (text ids, camelCase columns). Archon reads them directly only to name the person of an OAuth grant (`remote_agent_auth_user.name`); a session maps to the canonical `users` row via `user_identities('web', <betterAuthUserId>)`

- **`remote_agent_auth_oauth_client` / `remote_agent_auth_oauth_resource` / `remote_agent_auth_oauth_client_resource` / `remote_agent_auth_oauth_access_token` / `remote_agent_auth_oauth_refresh_token` / `remote_agent_auth_oauth_consent` / `remote_agent_auth_oauth_client_assertion`** - Better Auth OAuth-provider records for MCP OAuth sign-in
  - **PostgreSQL only**, same treatment as the web-login tables. Populated only when `/mcp` offers OAuth (web login plus an `ARCHON_PUBLIC_URL` at the root of its host)
  - Access and refresh tokens are opaque and stored only as hashes, with the resource and scopes they were granted for; the issued values (`archon_at_…`, `archon_rt_…`) are never stored
  - Shaped by Better Auth, but read by Archon too: a grant is a (user, client) pair, and the grant store (`packages/core/src/db/oauth-grants.ts`) lists the pairs from their consent and live tokens, never selecting a `token` column, and ends one by deleting the pair's consent and tokens in one transaction (`archon operator oauth-grant`, and a client's own revocation of its refresh token)

- **`remote_agent_auth_jwks`** - Better Auth JWT signing keys, written by no current build: MCP OAuth tokens are opaque, so no keys are made. The table stays, empty or with keys an earlier build wrote, because schema changes are additive-only

## Schema initialization and upgrades

The PostgreSQL adapter applies `migrations/000_combined.sql` idempotently on startup
for both fresh installs and upgrades, unless the database is already current. SQLite initializes its schema
in `packages/core/src/db/adapters/sqlite.ts` and upgrades it in
`packages/core/src/db/adapters/sqlite-migrations.ts`. Neither adapter uses a numbered
migration runner or migration ledger.

SQLite first checks its completion fingerprint in a read snapshot. It covers the schema
DDL and migration steps a convergence executes (comments and layout excluded), the Archon
build, and the SQLite schema counter; pending legacy credentials or
a missing/behind event-sequence head also require repair. A current database opens without
taking the writer lock. Otherwise, a single writer transaction rechecks, converges, and
publishes the fingerprint atomically. Schema changes invalidate the proof; ordinary event
inserts do not. Failed tolerated migrations leave no completion stamp and are retried on
the next open. Diagnostic creation and applied-build vintages keep their existing meanings.

PostgreSQL takes the schema advisory lock before reading its completion fingerprint. It covers
the bundled schema SQL, the notify trigger, and the Archon build. An open finds the database in
one of three states:

- **Current.** That fingerprint is recorded, every engine table exists, the recorded applied build
  is this build (an older released build that converged since stamps its own version), no legacy
  provider ids remain, and the event-sequence head is not behind. The open releases the lock
  without DDL.
- **Tables lost.** That fingerprint is recorded but an engine table is missing, for example one
  dropped by hand or absent after a partial restore. Its rows are gone, so the open does not
  recreate it. It logs `db.postgres_tables_lost`, `archon doctor` fails and names the table, and
  every query that needs the table fails with the same text. Restore the database from a
  backup, or run [`archon home recreate-tables`](/reference/cli/#home-recreate-tables).
- **Behind.** Anything else. The open converges.

Archon cannot always tell a lost table from one an upgrade adds. The first start of a different
build recreates a lost table without saying so. So does a start after
`remote_agent_schema_version`, which holds the fingerprint, is itself lost, and every start of a
role that cannot install the triggers (below). Such a start also runs the upgrade's copies from
older tables, so these lost tables come back with rows:

- **`remote_agent_credential_adoptions`**: the keys in `remote_agent_user_provider_keys` are
  adopted again. A credential you removed can come back in `remote_agent_credentials`, and can
  become its vendor's install default.
- **`remote_agent_item_run_configs`**: each item gets the run config its latest run started with,
  if that run recorded one. It may differ from the config the item carried.
- **`remote_agent_workflow_event_sequence`** and **`remote_agent_schema_version`**: only their one
  bookkeeping row.

Every other lost table comes back empty. That includes `remote_agent_credentials` and
`remote_agent_credential_defaults`, unless the adoption record was lost with them. New events and
queued starts are numbered as after
[`archon home recreate-tables`](/reference/cli/#home-recreate-tables), which copies no credentials
or run configs. Run `archon doctor` before an upgrade.

Waiting boots take no table locks before acquiring the advisory lock, then recheck the
fingerprint, so only the first boot converges. When convergence is needed, the version table
is locked exclusively before events DDL, preserving the version/events order of live readers.
Core DDL, notify-trigger installation and
fingerprint publication commit in one transaction. A database without the version table or its
fingerprint column is behind; other fingerprint-read errors abort initialization rather than
trigger DDL.
A role that cannot install the trigger keeps polling and converges on every start; a
savepoint rolls back trigger installation and leaves the completion fingerprint unpublished.
Only trigger-install permission errors use this polling fallback. Version-row writes,
fingerprint writes (including a missing version row), and other trigger errors abort initialization.
Source checkouts all record the applied build as `dev`, so a
source checkout from before 2026-10-28, when the PostgreSQL fingerprint was added, can converge
against a database shared with a newer checkout without invalidating the newer checkout's
fingerprint. The newer checkout then skips convergence and keeps the older function bodies.
Released installs cannot reach this state, because each release records its own version as the
applied build. Archon has no command to force convergence. To stop it happening again, update
the old checkout or stop running it against that database. A database already in this state
keeps the older function bodies until a build with a different fingerprint converges against
it: a later checkout whose schema SQL changed, or a released build.

### Workflow origin compatibility

Runs may have no conversation or user. New writers persist an `origin` object;
`{}` means no origin, while SQL NULL identifies legacy writers whose conversation,
parent and user columns supply the origin on read. The public run's `origin` and
conversation projections are nullable.

The SQL adapter reserves one hidden conversation, UUID
`00000000-0000-4000-8000-000000003640`, with platform `archon` and platform ID
`workflow-store-originless`, to satisfy the shipped conversation foreign key.
It is storage infrastructure: no message history, title, user or isolation state
belongs to it. Application conversation edits, deletion and history operations
reject this identity. Do not edit or delete it directly with SQL: deleting the
row would cascade to its runs.

An origin-free run has no session scope: it reads and writes no
`remote_agent_workflow_node_sessions` rows and no scope artifacts. A resume,
from the CLI or the server, runs it headless and records no conversation history.

Schema upgrades preserve shipped columns and older writers. Older binaries can
open and write the upgraded database, but may display the compatibility anchor
when reading an origin-free run.

## Persisted JSON documents

A JSON document stored in a column, a run's `metadata` key, or a file-store document is
a persisted shape like a column, and more than one binary version may read it. Such a
document is read so that a key the reader does not know is ignored, not refused. The
records below marked as kept on write-back also keep that key when a store writes them
back from what it read, so an older binary that drains, claims or updates one does not
remove what a newer one wrote.

The engine-written records read this way:

- the prepared launch in `remote_agent_resource_start_requests.launch`, including its
  `run`, `run.origin`, `execution` and lane. A version 2 launch is kept on write-back. A
  version 1 launch is converted to version 2 when it is read: the conversion drops unknown
  keys at the top level and in `run`, and keeps those in `execution` and its lane;
- the run's `origin`;
- the `checkout_handoff`, `asks_checkout`, `resource_start` and `owned_worktree` keys of
  run `metadata`, and the hand-off in `remote_agent_start_receipt_bindings.checkout_from`;
- the `ai_configuration` key of run `metadata`, version 1 at every level. Its provider
  defaults under `assistants` drop only the keys that provider's `run` validator reports
  as unknown; anything else the validator refuses, such as a new key inside an `anyOf` or
  `oneOf`, still refuses the record. A run that records the configuration again, such as
  a child run, records what its binary read: a key dropped as unknown is gone, while a
  provider-default key the provider's validator accepts, such as one in an open object, is
  kept as stored;
- the `tool_call_attention` key of run `metadata`, where a write by one stream keeps the
  other streams' entries as stored;
- a receipt's `source_actor`;
- the file store's request and receipt documents and the `origin` in its run documents,
  kept on write-back;
- the top-level keys of `metadata.wait`. Its nested options, recommendation and answer
  stay strict (see the table below);
- the refusal reason: the `reason` of each `refused` entry in `metadata.item_stopped` and
  of a binding row's `refusal`. A reason code the reader does not know reads as that code,
  shows as a reason this version does not know, quoting the code, and leaves the start
  refused. A stop writer patches the stored `item_stopped` object: it changes only the part
  it means to change (the limit, one refused entry, or the hand-off files) and writes every
  other top-level key, limit field, entry and value back as stored.

Only the records marked above are held to keeping an unknown key on write-back. For any
other record, do not rely on a key the reader does not know surviving a write. Two places
where it is known to be dropped:

- The SQL run row's `origin` column is written from the known origin fields, so an
  unknown key in a launch's `run.origin` does not reach the run it starts.
- The file store drops unknown top-level keys of its run documents, and unknown keys of a
  receipt's bindings, including those inside a binding intent's `checkoutFrom`, when it
  writes the receipt back.

A record that is wrong, not merely newer, is still refused: a wrong type, a missing
required field, a `version` or discriminator value the reader does not know, or a record
that mixes two variants. An in-place launch lane that names a branch is refused. An
`asks_checkout` record that carries `refused` is a refusal whatever else it carries, and
one whose `refused` is not a reason is invalid, which also refuses the checkout. In the
SQL stores, a queued launch the reader cannot read holds its queue, is listed in the
attention queue, and is withdrawn with `archon trigger withdraw --request <request-id>`.

So an optional field can be added to such a record without breaking an older reader,
which acts as if the field were absent. A field that cannot go into the record this way,
because its record stays strict or because an older reader must not act as if it were
absent, goes one of two other ways. Each has a limit:

- **A column of its own**, which the older binary does not read. The intent's
  `event_input_names`, `checkout_from`, `item_key`, `start_limit` and `grants_limit`
  columns are built this way, beside an intent older binaries parse strictly. The older
  binary still reads the row and carries on with its older behaviour, so this fits only a
  field whose absence is acceptable to the older binary. `checkout_pr`, the pull request a
  `checkout: pr-head` binding starts on, is a column too, and is the one exception: an
  older binary that prepares such a start runs it from the base branch, not the pull
  request's head. A start prepared by a binary that has the column is not affected,
  because its prepared launch names the head commit.
- **A new `version` of the record**, which the older binary refuses as unreadable. This
  protects only a reader that checks a version. The prepared launch has one. The run
  metadata records above do not: an added `version` key is ignored like any other
  unknown key. For the launch, a downgrade must wait until no queued request has the
  newer version and no run admitted with one is still live. An admitted run's launch is
  read on every admission on its resource, so one the older binary cannot read blocks that
  resource until the run ends.

A binary released before this rule (0.16.0 and earlier) may refuse a record above that
carries a key it does not know. A new field in one of them is safe only once every binary
that opens the database reads them this way.

These records stay strict, each for the invariant it protects:

| Record | Why it stays strict |
| --- | --- |
| `remote_agent_start_receipt_bindings.intent` | The same schema validates bindings an operator writes (trigger files, source and pack bindings), where a misspelled key must fail. Shipped binaries parse the column strictly, so a newer field goes into its own column (see `storableIntent` in `packages/core/src/db/start-receipt-writes.ts`). A pending binding whose row the binary cannot read is reported as damaged, naming its receipt and binding, and is not prepared; the host's other bindings still are. |
| The binding intents in a file-store receipt (`bindings[].intent`) | The same schema and reason as the SQL intent. The file store has no separate columns, so a binary that does not know an intent field reports that binding as damaged and does not prepare it. On a file store, a new intent field needs every binary that opens the store to know it. |
| Trigger files (`~/.archon/triggers/*.json`) | Operator-written config: a misspelled `limit` must fail, not run without a limit. |
| An answer and its answerer (`remote_agent_item_asks.answer`, the answer in `metadata.wait`, `wait_answered` event data) | The union's variants are told apart by their keys: without strictness `{ decisions, text }` would read as `{ text }`. |
| The options and recommendation in `metadata.wait` | They share their schema with workflow YAML, where a misspelled key must fail. |
| `remote_agent_state_revisions.operation` and the file store's state revisions | The patch operations are the script API's input contract. A new operation is a new `op`, which an older reader cannot apply in any case. |
| A file-store state revision's `writer` and `lease`, and its name record's `scope` | The SQL store keeps these in columns, so only the file store holds them as JSON. The scope decides which document a revision belongs to, and the lease decides which run may write it: an older reader must not ignore a field of either. The writer is part of the script API's `StateRevision` output, so its shape changes with that contract, not silently. |
| The `asks` and `waits` a returns node outputs (`returns.asks`, `returns.waits`), stored with the node's completion and read again when a resumed run completes | They are the workflow's authored output, checked against the ask and wait shapes the language defines, where a misspelled key must fail the run rather than open an ask or wait without it. A resumed run checks the stored output again at completion, so a field the resuming binary does not know fails the run there and opens none of its asks or waits. A new ask or wait field needs every binary that may resume such a run to know it. |
| `metadata.run_config` | An older binary that silently dropped a provider option would change what the run may do. |

## Store event feed

Every workflow store exposes `getWorkflowEventHead()` and `readWorkflowEventsAfter(cursor, { limit, eventTypes? })`. The feed covers all runs in commit order. A page carries each event with its opaque cursor and a `next` cursor that also advances past rows excluded by the type filter. Pass cursors back unchanged; only the issuing store interprets them. A malformed cursor or one from a different store kind throws `WorkflowEventCursorError`.

Start at the head to follow new commits, or resume from a cursor saved by an earlier read. This feed observes committed events; it does not report retractions or undo deliveries when fan-out recovery or cleanup removes events. Earlier cursors can still read those payloads: SQL deletion triggers retain them in a feed archive without run foreign keys, and the file store retains deleted run logs. The one exception is [run retention](/reference/configuration/#run-file-retention) on a SQL store. When retention is on (`retention.days` is not `false`), a pass deletes the streamed provider events (reply and reasoning text, heartbeats) of each run that ended more than `retention.days` days ago and that its guards do not keep: no asks or waits left open, no sub-run and no continuation that has not ended. They go from both the events table and the archive. The file store, runs inside the window, guarded runs and runs already deleted keep theirs. A cursor saved before a pass stays valid and reads the events that remain, in order, with no error. It never misses any other event of a run (node state, results, waits, asks, tool calls, hooks and audit records), but it may miss the streamed provider events of a run that pass covered. `getWorkflowRun` and `listWorkflowEvents` remain the current state of record. File-store reads at the head are cheap; reads with new commits use the derived feed index to select run logs.

## Workflow run timestamps

`started_at` is the run's creation time. Resume, including cancelled fan-out recovery,
keeps it unchanged, so age, duration and listings retain their original baseline.
Capacity waiters retain their first-refusal `capacity_wait.since`; queued starts retain
their queue position.

`active_phase_started_at` records the most recent successful resume. It is nullable:
initial runs and records written before this field existed have none. It does not decide who
holds a checkout: a run holds its own until it ends, whatever its timestamps. Both API run
lists expose the nullable phase timestamp as ISO text.

Workflow cleanup and run-file retention age terminal runs by `completed_at`, in PostgreSQL,
SQLite and file stores. Every terminal write records it and every resume clears it, so it is
never before the run's latest start. A run with none, one an older writer ended without
recording it, is aged by its latest start, the later of `started_at` and
`active_phase_started_at`. A run created 10 days ago that finished today survives
`archon workflow cleanup --days 7 --yes`, whether it waited the whole time or was resumed
yesterday.

The upgrade adds a nullable column in SQLite and PostgreSQL; missing phase fields in file
records read as null. Existing timestamps are retained without backfill. Creation times
already overwritten by previous resumes cannot be restored exactly by this change.
Older binaries can still read and write records, but keep their destructive resume behavior
and do not understand the separate phase clock. Upgrade all executors together before
relying on creation-time preservation or the checkout rule.

## A run's files on disk

Besides its row, a run writes three paths under its project's storage root
(`$ARCHON_HOME/workspaces/<owner>/<repo>`, `_folder/<slug>` or `@cwd/<name>`), each named by
its run id:

- `artifacts/runs/<run-id>/`: its `$ARTIFACTS_DIR`. Scratch under it is already removed
  when the run ends.
- `logs/<run-id>.jsonl`: its log.
- `workflow-source/runs/<run-id>/`: the workflow source it froze at start. A current run
  holds a link here into `workflow-source/store/<key>/`, where one copy of each frozen source
  serves every run that captured the same files with the same settings, and records the key
  as `store_key` in its `workflow_source` metadata. A run captured before the store existed
  holds its own copy.

Deleting a run removes all three, through `archon workflow cleanup --days <n> --yes`. [Run-file retention](/reference/configuration/#run-file-retention) removes
all three from runs that ended more than `retention.days` days ago (default 14) and keeps
the row:
`archon serve` and `archon workflow wake --watch` run it every `CLEANUP_INTERVAL_HOURS`,
and `archon workflow cleanup --retention --yes` on demand (without `--yes` it lists what it
would free). It first records the time on the
run's nullable `files_retired_at` column (a field of the file store's run record), and a
run with it set is never resumed, recovered or adopted. If a removal fails part way, the
row stays retired and the paths left are reported: retention keeps the row whatever
happens to the files, unlike `workflow cleanup --days <n> --yes`, whose row stays deleted. On PostgreSQL,
which other Archon homes may share, retention marks no run and removes no files: it
reports every run past the window as kept. Any other run keeps its files. A run that a run which has not ended
continues from (`--adopt`, `--supersedes` or `workflow restart`) is not deleted: an adopter reads the source's
artifacts as `$ADOPTED_RUN_DIR`. Removing a run's source link never removes the store
entry it points to. Once no run's link names an entry, the same removal deletes the entry
and counts it in `files.removedSourceEntries`, unless the entry is itself a link (a
capture moved elsewhere and linked back): that entry is left in place. Publishing a run's link and removing an
entry take the store's lock, so a starting run never links an entry cleanup is removing.
When a project's `workflow-source/runs/` exists but cannot be read (a relocated directory
whose volume is offline), cleanup removes none of its entries and reports why.
When `workflow cleanup --days <n> --yes` cannot remove a path, the rows stay deleted and
the call is refused with `removal_incomplete` (exit 2), printing what was removed and each
path it could not remove with the error. Archon removes a path only where it sits on disk under
`$ARCHON_HOME/workspaces`: when a run directory such as `logs/` links outside it, the
path is itself a link other than a run's frozen-source link into its project's source
store, or it holds a link leading out of `$ARCHON_HOME/workspaces`, the path is reported
and left in place.

`archon workflow cleanup --orphans` finds what earlier deletions left: run-id paths whose
run has no row in the selected store. It lists them with their sizes and removes them only
with `--yes`. A path that changed in the last 6 hours is left and counted, with the time
after which a rerun lists it; a removal that failed part way has just changed its path. An owner directory, project root or run directory that is a link is
named as skipped and not scanned, and so is a run-id link other than a frozen-source link
into the project's source store. Switching stores keeps the other store's history, and
its runs would look like orphans here. So `--yes` is refused while this `ARCHON_HOME` holds
that history: `archon.db` when files are selected, `store/` when a database is selected.
A PostgreSQL database that is not currently selected cannot be detected. Do not run
`--orphans --yes` on a home whose runs also live in such a database.

## Reclaiming space

Run retention deletes the streamed provider events of the runs it covers, on SQLite and
PostgreSQL alike. The freed space is reused by new rows. The database still grows with the
events retention keeps and with the archive rows of runs deleted earlier.

On SQLite the file keeps its size until it is rewritten. To shrink it, stop the server and
every waker for the home, take a backup with `archon home backup`, and run
`archon home compact`. It refuses, and changes nothing, while a server, a waker, the install
hold, a live or waiting run or another connection may use the store, or while the home's volume
has less free space than the database; each refusal names what to stop or free. It reports the
size before and after. See [`home compact`](/reference/cli/#home-compact).

On PostgreSQL, autovacuum makes the space reusable. Archon does not compact PostgreSQL:
returning space to the operating system is up to your database tools or provider, and
`archon home compact` refuses there.
