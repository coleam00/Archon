---
title: API Reference
description: Read this when you call Archon over HTTP.
category: reference
area: server
audience: [developer]
sidebar:
  order: 6
---

Archon exposes a REST API via a [Hono](https://hono.dev/) server with OpenAPI spec generation. All endpoints are prefixed with `/api/`.

## Base URL

By default, the API server runs at:

```
http://localhost:3090/api/
```

Override the port with the `PORT` environment variable or let Archon auto-allocate when running inside a worktree (range 3190-4089).

## OpenAPI Specification

A machine-readable OpenAPI 3.0 spec is available at:

```
GET /api/openapi.json
```

You can feed this into tools like Swagger UI or use it to generate typed API clients.

For each operator operation, the description of an error response lists every refusal `code` the operation can answer with at that status, and what the code means.

## Authentication

Authentication is optional for a local or trusted solo install. When Web authentication is enabled, the API requires a Better Auth session or a trusted proxy identity unless `ARCHON_WEB_AUTH_REQUIRED=false`. The `/api/auth/` and `/api/health` surfaces are exempt from that general gate, but per-user endpoints still require an identity. An [operator token](#operator-tokens) is the third identity: it names an operator's agent or connector client, and reaches only the operator operations and the attention queue.

A trusted proxy names the user in the header that `ARCHON_WEB_AUTH_HEADER` names. Without that variable, no identity header is read. Bind the server to loopback (`HOST=127.0.0.1`) or keep the app port reachable only through a trusted reverse proxy. The proxy must strip client-supplied identity headers. If the proxy supplies an identity header, it must set that value only from an authenticated identity. For network deployments, see the [reverse-proxy deployment guide](/deployment/public-url/#rules-for-your-own-proxy).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/auth/status` | Read Web auth availability and signup posture (no identity required) |
| GET | `/api/auth/github` | Read the current user's GitHub connection status |
| DELETE | `/api/auth/github` | Disconnect the current user's GitHub identity |
| POST | `/api/auth/github/device/start` | Start a GitHub device login for the current user |
| POST | `/api/auth/github/device/poll` | Poll a GitHub device login and persist the authorized connection |

The GitHub connection routes require a resolved Web identity. The device login routes also require per-user GitHub to be enabled on the install.

---

## Health

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/health` | Server health and concurrency |

```bash
curl http://localhost:3090/api/health
# {"status":"ok","adapter":"...","concurrency":{...},"runningWorkflows":0}
```

`/api/health` is public, so its `concurrency` object carries counts and the oldest active and queued ages, never conversation ids. The per-conversation view is the authenticated `GET /api/dashboard/conversations`.

`/api/health` also returns `storeId`, the opaque id of the Archon home the server serves. It is random and carries no path. To check that a server serves the home you mean, compare it with that home's `store-id` file; a running server for a home is recorded in `<ARCHON_HOME>/server.json`. See [Archon directories](/reference/home/).

`commit` names the code the server is running: `sha` is the short commit hash and `committedAt` its commit date (ISO 8601). A server started from a source checkout reads it from the checkout once at startup, so it changes only on restart, not on a later `git pull`. A compiled binary reports the hash it was built from, with `committedAt` set to `null`. The key is omitted when there is no commit to name, for example in a source tree without its own `.git`. Settings → System shows the same value.

---

## Conversations

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/conversations` | List conversations |
| GET | `/api/conversations/{id}` | Get a single conversation |
| POST | `/api/conversations` | Create a new conversation. Returns **503** and creates nothing when the caller's user [cannot be looked up](#failed-user-lookup) |
| PATCH | `/api/conversations/{id}` | Update a conversation (rename) |
| DELETE | `/api/conversations/{id}` | Soft-delete a conversation |
| GET | `/api/conversations/{id}/messages` | List messages in a conversation |
| POST | `/api/conversations/{id}/message` | Send a message to a conversation. Returns **503** and stores nothing when the caller's user [cannot be looked up](#failed-user-lookup) |
| POST | `/api/conversations/{id}/cancel` | Stop the chat reply a turn id names; returns whether it was stopped |

### Failed user lookup

Creating a conversation, sending a message and [running a workflow](#workflows) need to know which user they act for. When a request may name a user and the server cannot look that user up, these three routes return **503** with `{ "error": "..." }` before anything is written. On the message route this includes commands that start nothing, such as `/help`. Check the database with `archon doctor`, then send the request again. A request without an identity is not affected.

### List Conversations

```bash
curl http://localhost:3090/api/conversations
```

Query parameters:
- `codebaseId` (optional) -- Filter by codebase
- `platform` (optional) -- Filter by platform type
- `mine` (optional) -- `true` narrows to the caller's own conversations on every platform. An anonymous request gets the whole list; a request whose user cannot be looked up fails. Where conversations are private the list already holds only the caller's own web and CLI conversations, and `mine=true` also drops chat and forge conversations attributed to anyone else.

Where web auth is enabled or `ARCHON_WEB_AUTH_HEADER` is set, web and CLI conversations are private to their owner; see [Security](/reference/security/#who-can-reach-it) for the rules and status codes.

### Create a Conversation

```bash
curl -X POST http://localhost:3090/api/conversations \
  -H "Content-Type: application/json" \
  -d '{}'
```

Optionally specify a codebase:

```bash
curl -X POST http://localhost:3090/api/conversations \
  -H "Content-Type: application/json" \
  -d '{"codebaseId": "your-codebase-id"}'
```

Returns the created conversation as `{ conversationId, id }`.

When nothing names a provider for the conversation — the `codebaseId` project has no assistant
of its own and no default is configured — nothing is created and the route answers **400** with
`{ "error": "...", "refusal": { "code": "no_default_provider" | "no_provider_installed" } }`:
`error` says what to run, and `refusal.code` is what to branch on — `no_provider_installed`
when no provider is installed at all, `no_default_provider` when one is installed but none is
the default.

A conversation has two ids. `conversationId` (`platform_conversation_id` in a listed row) is
its platform id: the `{id}` in every `/api/conversations/{id}` path. `id` is its record id, which [starting a run](#start-a-run) takes as `conversation`. `GET
/api/conversations` lists both for each conversation.

### Send a Message

```bash
curl -X POST http://localhost:3090/api/conversations/{id}/message \
  -H "Content-Type: application/json" \
  -d '{"message": "What does this codebase do?"}'
```

The message is dispatched to the orchestrator asynchronously. The response confirms dispatch -- actual AI responses arrive via SSE streaming or can be polled via the messages endpoint. Its `turnId` names the reply this message started or queued; a stop names the reply by it. A conversation created with a `message` returns the same `turnId`, and the SSE `conversation_lock` event a reply emits when it starts carries its `turnId` too.

### Stop a Reply

```bash
curl -X POST http://localhost:3090/api/conversations/{id}/cancel \
  -H "Content-Type: application/json" \
  -d '{"turnId": "<turnId from the send>"}'
```

Aborts the provider call of the reply `turnId` names while it is in progress, so it stops spending. The partial reply stays in the conversation, followed by a `Response stopped.` message with category `chat_interrupted`, and the next message continues the same conversation. Messages already queued behind the stopped reply still run, and a stop never stops them: it stops only the reply it names. The response is `{"cancelled": true}` when that reply was stopped and `{"cancelled": false}` when it is not in progress (it ended, has not started, or was already stopped). A request without `turnId` is refused with 400. It needs the same access as sending a message.

### Get Messages

```bash
curl http://localhost:3090/api/conversations/{id}/messages
```

Query parameters:
- `limit` (optional) -- Number of messages to return: a whole number from 1 to 500, 200 when omitted. Any other value is **400**.

### Update a Conversation

```bash
curl -X PATCH http://localhost:3090/api/conversations/{id} \
  -H "Content-Type: application/json" \
  -d '{"title": "My feature discussion"}'
```

### Delete a Conversation

```bash
curl -X DELETE http://localhost:3090/api/conversations/{id}
```

Performs a soft delete -- the conversation is hidden but not destroyed.

---

## Codebases

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/codebases` | List codebases with one representative per resolved repository remote. Each has `item_packs`: the keys of the workflow packs with a run on an item of the project, empty when it has none, or null on every codebase when the item runs could not be scanned (the list still answers) |
| GET | `/api/codebases/{id}` | Get a single codebase |
| GET | `/api/project/list` | Every registered project, for any caller, as [`archon project list --json`](/reference/cli/#project-list) prints them: `{ projects }`, each `{ id, name, kind, key, path, baseBranch }`, the row `project add` returns, plus `problem` as `{ kind, message }` on a row whose checkout cannot be used: `kind` is `relative_path` (the stored path is not absolute) or `missing_checkout` (nothing exists at it), and `message` names the `projectMove` repair. `id` and `name` are what every operation that names a project takes; `key` is the project key, which the hold, attention and state routes take too; it is null for a project whose relative stored path has no directory name of its own, such as `.`, until a move records one. No repository URL is listed |
| POST | `/api/project/add` | Register a project from `{ url }`, a repository to clone as a managed checkout, or `{ path, folder?, name? }`, a local directory to register in place (absolute, or starting with `~`); either takes `baseBranch`. The same operation as [`archon project add`](/reference/cli/#project-add), with the same checks. 200 with `{ project: { id, name, kind, key, path, baseBranch }, registered }`, where `registered` is false when it was already registered and nothing changed; a refusal otherwise, as below |
| POST | `/api/project/rename` | Rename a project from `{ project, name, repository? }`; `project` is its ID or exact name, and `repository` is where its forge moved its repository to (`owner/repo`). The same operation as [`archon project rename`](/reference/cli/#project-rename). 200 with `{ project: { id, name } }`, plus `repository` and `remotes` when a repository was given; a refusal otherwise, as below |
| POST | `/api/project/move` | Move a project to another checkout path from `{ project, path }`; `project` is its ID or exact name, and `path` is absolute or starts with `~`. The same operation as [`archon project move`](/reference/cli/#project-move), with the same checks. 200 with `{ project: { id, name, path }, previousPath, moved }`, where `moved` is false when the project already was at the path; a refusal otherwise, as below |
| POST | `/api/project/set` | Set a registered project's base branch from `{ project, baseBranch }`, or clear it to follow the remote default from `{ project, clearBaseBranch: true }`; `project` is its ID or exact name. The same operation as [`archon project set`](/reference/cli/#project-set), with the same checks: a folder project, an invalid branch name, or a branch the reachable remote lacks is refused with 400 and nothing written. 200 with `{ project: { id, name }, baseBranch }`; a refusal otherwise, as below |
| POST | `/api/project/remove` | Remove a project from `{ project, force? }`: its worktrees, the registration, and the clone when Archon manages it. The same operation as [`archon project remove`](/reference/cli/#project-remove), refused in the same cases, each by its code. `force: true` skips the holder checks and the other-checkout refusal, and removes the managed clone with anything inside it; active containers and a worktree Git would refuse to remove still keep the project. 200 with `{ removed: { id, name } }`; a refusal otherwise, as below |
| GET | `/api/codebases/{id}/environments` | List isolation environments for a codebase |
| GET | `/api/codebases/{id}/forge` | The codebase's repository on its forge, as `ProjectForge`: `none` for a folder, a remote no forge plugin claims, or a remote whose plugin does not declare `repo.overview`, `unresolved` with the error when the forge could not be determined, or `forge` with the plugin that answered and its [`repo.overview`](/reference/forge/#when-a-call-fails), which is `ok` with the facts and counts or `failed` with the error kind and a remedy. A successful read answers the same codebase and user for 60 seconds from when it arrives, and a request made while a read is in flight joins it, except a refresh, which joins only another refresh. `?refresh=true` reads the forge again inside that time and later requests get its answer; refreshes that arrive together share one read, however long it takes, and a refresh that fails leaves nothing cached. The read uses the caller's own forge credential. With per-user GitHub on, a GitHub-family read of a github.com repository (including one addressed as `github.com:443`) uses only the caller's own github.com token, under whichever variable the read selects, including a configured `token_env`. A connected user's read for another GitHub host such as GitHub Enterprise gets a `no_credential` failure, never the server's shared credential nor a github.com token. So does a user with no connected token, unless `ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK` is set, which gives them the server's shared credential as it does a run. A read on another forge takes its credential from the server's environment and never receives the caller's GitHub token, even under a GitHub-style variable such as `GH_TOKEN`. A caller who cannot be looked up because the identity backend is unavailable gets 503, and where web authentication is required a caller with no identity gets 401, rather than a read with a shared one |
| POST | `/api/codebases/base-branch` | Inspect what registering would do without registering: `registered` for a local path that answers with an existing project, `folder` for a path in no git repository, else the remote default branch (read at the repository root) |
| GET | `/api/codebases/{id}/config` | Get a codebase's merged config (defaults, global and its `.archon/config.yaml`) with secrets removed; `envKeys` lists its `env:` key names only |
| GET | `/api/codebases/{id}/env` | List a codebase's environment variable keys (values are never returned) |
| PUT | `/api/codebases/{id}/env` | Set or update a codebase environment variable; operator or admin only |
| DELETE | `/api/codebases/{id}/env/{key}` | Delete a codebase environment variable; operator or admin only |

### List Codebases

```bash
curl http://localhost:3090/api/codebases
```

Returns codebases sorted by name. Repository registrations that resolve to the same remote use registration's remote equality rules, including GitHub HTTPS/SSH spellings, trailing slashes, `.git` suffixes, GitHub repository-path case variants, equivalent local paths, and addresses an installed forge plugin [declares as aliases](/contributing/writing-a-forge-plugin/#executable-protocol). Repository paths on other hosts remain case-sensitive. A non-default port is part of the remote: `ssh://git@host:2222/owner/repo` and `https://host/owner/repo` are separate registrations. Only the project that owns each resolved remote is returned: the one registered first, which also receives the remote's mentions. Folder registrations and rows without a repository URL remain separate.

Every response with a project shows a credential in `repository_url` as `***`; an address shown that way is refused with `400` when it is sent back to register a project.

If a stored checkout path is invalid or a remote identity cannot be resolved, the affected row is returned unchanged and separately. Each failure logs a warning with the codebase ID, name and original error; healthy rows remain available. Database query failures still return HTTP 500.

When all stored checkout paths validate, [`archon project list --json`](/reference/cli/#project-list) returns a complete inventory of registrations without collapsing duplicate remotes. An invalid stored checkout path makes that command fail and must be repaired before it can return the inventory. The API list summarizes duplicate remotes; it does not remove stored rows.

### Register or rename a project

Clone from a URL, or register a local path:

```bash
curl -X POST http://localhost:3090/api/project/add \
  -H "Content-Type: application/json" \
  -d '{"url": "https://github.com/user/repo"}'
curl -X POST http://localhost:3090/api/project/add \
  -H "Content-Type: application/json" \
  -d '{"path": "/home/user/projects/my-repo"}'
```

A path inside a git repository registers that repository at its root, so `/home/user/projects/my-repo/packages/app` registers `/home/user/projects/my-repo`. A path that is already registered exactly answers `200` with `registered: false`, even when its checkout is unavailable. Only a request that would change it is refused: `folder: true` on a repository registration, a `baseBranch`, or a `name` other than the one the project has (rename it with `projectRename`). A path whose git repository root is registered as a folder project is refused without `folder: true`, rather than answered with the folder project. A path in no git repository is refused with `not_a_repository` and nothing is registered. Send `folder: true` to register the path as a [folder project](/guides/worktrees/#a-folder-with-several-repositories), whether or not it is in a git repository:

```bash
curl -X POST http://localhost:3090/api/project/add \
  -H "Content-Type: application/json" \
  -d '{"path": "/home/user/notes", "folder": true}'
```

A relative path is refused with `input_invalid`: it would resolve against the server's working directory. `folder` and `name` apply only to a path; a clone is named `owner/repo`.

```bash
curl -X POST http://localhost:3090/api/project/rename \
  -H "Content-Type: application/json" \
  -d '{"project": "widget", "name": "widget-api"}'
```

The name is trimmed and must be 1 to 255 characters. A name another project already uses is refused with `name_taken`. Without `repository`, only the name changes. With it, the project also follows a repository its forge renamed or transferred: its recorded remote changes, and so do the git remotes of its checkout that point at the old repository, named in `remotes`. That is refused with `remote_held` when another project holds the repository, and with `follow_refused` when the project or its checkout does not allow it. Either way the project keeps its ID, key, storage and history (see [`archon project rename`](/reference/cli/#project-rename), also for what an older version on the same database does). The Web UI renames from the project's **More actions** menu or by double-clicking its name.

```bash
curl -X POST http://localhost:3090/api/project/move \
  -H "Content-Type: application/json" \
  -d '{"project": "widget", "path": "/srv/widget"}'
```

A move decides where the path lands the way registration does, keeping the project's kind: a repository project lands on the root of the git repository the path is in, and a path in no repository is refused with `not_a_repository`. A path that does not exist is refused with `path_missing`, a checkout another project holds with `path_held`, and a path that would change where the project's worktrees are, because a checkout keeps them inside itself with `worktree.path`, with `storage_would_move`. The project keeps its storage. A move also repairs a row an older version stored with a relative path; that one is never refused with `storage_would_move`, and a project that had no key gets one no other project holds.

### Set a base branch, or remove a project

```bash
curl -X POST http://localhost:3090/api/project/set \
  -H "Content-Type: application/json" \
  -d '{"project": "acme/widget", "baseBranch": "release"}'
curl -X POST http://localhost:3090/api/project/remove \
  -H "Content-Type: application/json" \
  -d '{"project": "acme/widget"}'
```

The five project operations answer a refusal as `{ error, refusal: { code, message, ... } }`, with the codes [`archon project add`, `rename`, `move`, `set` and `remove`](/reference/cli/#project-remove) list. Only the operator or an admin may call them; anyone else gets `403` with `not_permitted` before the project is read (see [Who can use each operator operation](/reference/security/#who-may-use-which-command)), and `503` when the caller cannot be looked up. The status follows the code: `404` for `unknown_project`; `400` for `project_ambiguous` (with `candidates`, each `{ id, name }`), `not_a_repository`, `path_missing`, `registration_refused`, `follow_refused`, `base_branch_invalid`, `base_branch_not_found` and `input_invalid`; `409` for a rename refused with `name_taken` or `remote_held`, a move refused with `path_held` or `storage_would_move`, and when the project is kept and a retry finishes the removal once the conflict is resolved (`checkouts_held`, `clone_holds_other_checkouts`, `clone_path_unreadable`, `active_containers`, `active_worktrees`, `registration_changed`; the last three can come after the worktrees were removed, when the project changed during the removal); and `500` with a refusal when the operator must act: Git could not say whether the path to register or move to is a repository (`kind_detection_failed`, nothing changed), or part of the removal was done or could not be done (`worktree_cleanup_failed`, `workspace_retained`), where the message says what was already removed, or which managed clone path to remove by hand. A `500` without `refusal` is a failure of Archon's own.

A project whose stored path is relative is removed only when it has no worktrees; otherwise it is refused with `worktree_cleanup_failed`, whose message gives the `projectMove` that repairs it.

Removal does not remove containers or volumes. Run `archon isolation cleanup --days 0` to remove eligible containers, then retry. Cleanup preserves containers owned by resumable runs; release those runs before cleanup.

### List Environments

```bash
curl http://localhost:3090/api/codebases/{id}/environments
```

Returns the active isolation environments (worktrees and containers) associated with a codebase.

## Worktrees

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/isolation/list` | List every project's active worktrees and the container environments. Changes nothing: a record whose worktree directory is gone is listed as it is. A project whose stored path is relative carries a `problem` with the repair. 200 with `{ projects, totalEnvironments, containers }`, the result `archon isolation list --json` prints |
| POST | `/api/isolation/cleanup-stale` | Remove eligible worktrees inactive for `days` or more and containers created that long ago, from `{ days }` (a whole number, `0` or more), project by project. 200 with `{ days, projects, totals }`, the result `archon isolation cleanup --days <n> --json` prints, also when some removals or a project failed. A project whose checkout is gone is not checked: its worktree records are kept and listed in `repositoryGone`, with the `reason` and the `release` call (`isolationCleanupMerged` with `{ releaseGone: true }`) that releases them. 403 `not_permitted` unless the caller is the operator or an admin; nothing is removed |
| POST | `/api/isolation/cleanup-merged` | Remove merged worktrees, and ended runs' worktrees whose commits are all on the remote, from `{ includeClosed?, releaseGone? }`, both false by default, across every project. 200 with `{ projects, totals }`, the result `archon isolation cleanup --merged --json` prints, also when a project failed; a project whose checkout is gone is released only with `releaseGone: true`, and otherwise reported with the `reason` and that `release` call. 403 `not_permitted` unless the caller is the operator or an admin; nothing is removed |
| POST | `/api/isolation/complete` | Remove one branch's worktree and local branch, keeping its remote branch, from `{ branch, force? }` (`force` is `true` or absent). The branch is looked up among every project's active environments. 200 with `{ branch, codebaseId, workingPath, branchDeleted, warnings, notes }`, the result `archon isolation complete --json` prints. 409 `completion_blocked` with `blockers` (each a `reason` and `message`) when the completion checks or a holder keep it, which `force: true` overrides; 404 `unknown_branch`; 409 `branch_ambiguous`; 400 `not_a_worktree`; 409 `not_removable` (an unregistered platform, or a worktree whose ownership cannot be proved, kept for inspection), which `force` does not override; 500 `removal_incomplete` when something is left that Archon could not delete, or it could not confirm that Git no longer tracks the worktree, saying what was already done. 403 `not_permitted` unless the caller is the operator or an admin; nothing is removed |

These are the operations `archon isolation list`, `isolation cleanup --days <n>`,
`isolation cleanup --merged` and `isolation complete` call
([fields](/reference/cli/#isolation-cleanup)). They refuse a query or body their schema does
not take, with 400 and `{ error, refusal: { code: "input_invalid", message } }`. The two
cleanups and completion also refuse a caller who is neither the operator nor an admin, with
403 and
`{ error, refusal: { code: "not_permitted", message } }`, before anything is removed; listing
is open to any caller ([Security](/reference/security/#who-may-use-which-command)). A cleanup reports what it
could not clean in its result; completion names one branch, so it refuses with the codes
above. A file-store install answers 500: only the database store keeps
isolation records.

---

## Workflows

### Definitions

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/workflows` | List available workflows |
| GET | `/api/observing` | The last pass the installed wake watcher recorded, as `Observing`: `lastPass`, with its failures, null when none is recorded or its record does not read; and `lastPassUnreadable`, why a record that exists could not be read or validated, null otherwise. The record is the whole install's, not a project's. What the install watches is `GET /api/event/list`. It does not say whether a scheduler job runs the watcher: `archon workflow wake schedule status` does |
| GET | `/api/packs/{pack}/graph` | A pack's [stage graph](/guides/items-and-stages/#rules-connect-the-stages) as `PackGraph`: its stages with their outcomes and nodes, and the run-ended arrows between them, each active or declared and inactive. A stage, outcome value and node carry the workflow's `display:` words as written, absent when it has none, and the pack's document its groups, `words` and `exit`. A stage's `options` are the options every ask of it offers, its declared `returns.options` in order, each with its `label` when it declares one, then the reserved `other`; null when it declares none. `codebaseId` (required) names the project the pack is discovered from and its arrows launch in; `workflowSource` (an absolute directory, optional) discovers the pack there instead, as a binding's `launch.discoveryCwd` does. 400 for a relative `workflowSource`; 404 for an unknown codebase or a pack with no workflow there; 422 naming the files for run-ended files under `store: files`. A trigger file that does not read is served in `unreadTriggerFiles` with why and its fix, not refused. The same read as `archon pack graph --json` |

#### List Workflows

```bash
curl 'http://localhost:3090/api/workflows?cwd=/path/to/project'
```

Query parameters:
- `cwd` (required) -- A path inside a registered project. The route acts on that project's root, so a subdirectory or a linked worktree of the project lists the same workflows as its root.

The list route requires `cwd` and resolves it the way Archon resolves a path everywhere else: `~`, symlinks and linked worktrees resolve to the registered project they are in. A missing `cwd` is **400** with `code: "CWD_REQUIRED"`; a `cwd` that does not exist, is not a directory, or is in no registered project is **400** with `code: "INVALID_CWD"`. Other 400s on this route carry no `code`.

Returns `{ workflows: [...], recommended: [...], errors?: [...] }`.

- `workflows[]` — each entry is `{ workflow, source, parseWarnings? }`. Each of `workflow.nodes`, and each node in a loop group's `loop_group.nodes`, carries `kind`, the node's closed kind (`WorkflowNodeKind`: `bash`, `wait`, `cancel` and the rest), the same value the pack graph serves. `parseWarnings` contains warning messages identifying the keys the engine silently dropped from that workflow's YAML, each with the node it was found on and what to write instead (see [Unknown keys](/reference/workflow-language/#keys-that-are-wrong)); it is **omitted entirely** when the workflow is clean, so its presence alone is the signal.
- `recommended[]` — repo-owner-curated workflow names from `.archon/config.yaml`, filtered to discovered names and kept in declared order. Empty when there is no project context.
- `errors[]` — YAML parsing failures encountered during discovery. Unlike `parseWarnings`, these workflows did **not** load.

### Runs

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/run/start` | Start a workflow run in a project: `{ workflow, project, item?, message?, inputs?, config?, configFromRun?, model?, branch?, from?, base?, noWorktree?, container?, adopt?, supersedes?, conversation?, pullRequest? }`. The start is written as a start receipt that the server's trigger host admits, queues or refuses like any resource start, and the response waits for that drain. 200 with `{ receiptId, workflowName, status, runId, start }`, the result `archon workflow run --workflow --json` prints: `status` is `admitted`, `queued` (behind the runs holding its slot) or `pending` (not prepared yet), and `runId` the run once admitted or queued. Returns **503** and starts nothing when the caller's user [cannot be looked up](#failed-user-lookup). A refusal answers `{ error, refusal: { code, message, ... } }`: **404** for `unknown_project`, `unknown_workflow` (with `receiptId`) or `unknown_run` (`configFromRun` names no run of the project); **403** for `not_permitted`; **409** for `continuation_refused` (the run `adopt` or `supersedes` names cannot be continued), `refused` (the start was written and preparation or admission refused it; with `receiptId`, `reason` and `refusal?`), `start_not_prepared` (the start was written, but a fault stopped its preparation, so it did not begin; do not start it again; with `receiptId`, `reason` and `retry`, [who tries it again](/reference/cli/#a-start-that-was-not-prepared)) and `start_unreadable` (the start was written, but its stored binding does not read: repair what the message names; with `receiptId`); **400** for `missing_inputs` (with `receiptId` and `inputs`, the required inputs with no value), `project_ambiguous` and `input_invalid`. See [Start a run](#start-a-run) |
| GET | `/api/workflows/runs` | List workflow runs. Each run omits `metadata.inputs`, `metadata.inputs_values`, and `supplied_inputs`; `GET /api/workflows/runs/{runId}` returns the full run, inputs included |
| GET | `/api/workflows/runs/{runId}` | Get run details with events (provider events are served by the route below). `run.nodes[]` is the engine's per-node state; a `workflow:` fan-out node also carries `fan_out_outcome`, its [per-slot record and tally](/guides/composition/#run-once-per-item-of-a-list). A loop body node in `nodes[]` holds its latest round; `run.loop_rounds[]` lists every round of each `loop_group` the run entered, with its body nodes' state, timing and output, and is absent for a run with no loop. `run.known_paths[]` names the directories the run's record holds (`worktree`, `run_artifacts`, `artifact_runs`, `workflow_source`), derived per request for display only; a kind is absent when the run does not record that directory. `run.open_restart` is the run's restart that waits or runs now, as `{ receiptId, status, runId, withdrawCommand? }`, absent when none is open; abandoning the run leaves it alone. `run.usage` is the run's cost and tokens, for a run that has not ended what is recorded so far, in the shape [`workflow get --json`](/reference/cli/#workflow-get) prints. See [node execution records](/reference/cost-and-tokens/) for event fields, reporting availability, and cost scope |
| GET | `/api/workflows/runs/records` | The records of up to 100 runs without their events: `?runId=` repeated once per run. Each record has the run's `status`, `completed_at`, its terminal record's `returns` (absent without one), `node_outcomes` (every node invocation with a completed node's structured output, as `$NODE_OUTCOMES_FILE` lists them), `loop_iterations` (each loop iteration started, its `group`, bound and whether it completed) and `running` (the steps running now, in start order). `?outputKey=` and `?resultKey=`, each repeatable, keep only those top-level fields of each output and of the result. An unknown id is listed under `missing`, a run whose events do not fold under `unreadable`. More than 100 ids returns **400** |
| GET | `/api/workflows/runs/{runId}/provider-events` | The run's provider events as `{events: ProviderEventRecord[]}`: each is `{runId, stepName, attemptId, seq, observedAt, event}`, grouped by node and in emission order within one. `?step=` limits it to one node. `?attemptId=&afterSeq=` (both, and with `step`) returns only the events after that one: the attempt's later events and every later attempt's. Rows written before the engine recorded envelopes come back translated, with `attemptId: null`. Returns **400** for a partial cursor |
| GET | `/api/runs/{runId}/artifacts` | List artifact files produced by a run |
| GET | `/api/artifacts/{runId}/{filename}` | Read an artifact's text content; encode the complete relative filename, including slashes, as one path value |
| POST | `/api/run/cancel` | Cancel a run that has not ended, by `{ run }` (its full id) or by `{ project, item, all? }` (the item's pending or running run, or each with `all: true`, in start order). A pending run that no process on this machine is starting is cancelled before it starts (it cannot see a starter on another machine that shares the database; see the [cancel reference](/reference/cli/#workflow-cancel)); when only detached processes execute the run and its sub-runs they are stopped first; otherwise, as for a run a server executes, no process is stopped, and the run and its sub-runs get a stop request that each executor honours at its next status check, recording its run `cancelled` once it has stopped what its nodes left running. A paused run no process executes is refused as `no_owner_answered`, or as `not_stopped` when the process of one of its sub-runs must stay; that message names the sub-run and what ends it. 200 with `{ runs: [{ runId, workflowName, stop, pid?, cleanupWarnings, cascadeFailures?, blockedParentRunId? }] }` (`stop` is `pending`, `stopping` or `stopped`; `pid` and `blockedParentRunId` only when it is `stopped`; `cascadeFailures`, the sub-runs that could not be cancelled or asked to stop, also when it is `stopping`), the result `archon workflow cancel --json` prints. A refusal leaves each refused run unchanged and answers `{ error, refusal: { code, message, ... } }`: **404** for `unknown_run`, `unknown_project` or `unknown_item`; **403** for `not_permitted`; **409** for `not_running` (including a run that finished before cancel), `starting`, `no_owner_answered`, `not_stopped`, `item_unreadable`, `no_run`, `several_runs` and `some_refused`; **400** for `project_ambiguous` and `input_invalid`. A `no_owner_answered` or `not_stopped` refusal, alone or under `some_refused`, names its `runId` and carries `next: "abandon"` when the engine advises abandoning the run once its process is gone. The [cancel reference](/reference/cli/#workflow-cancel) lists each code |
| POST | `/api/run/pause` | Request a pause of a running run at its next node boundary, by `{ run }` (its full id) or by `{ project, item, all? }` (the item's running run, or each with `all: true`, in start order). Only the request is recorded, and only while the run's owner answers: the nodes running now finish, and the executor moves the run to `paused` itself. 200 with `{ runs: [{ runId, workflowName, requestedAt, alreadyRequested }] }`, the result `archon workflow pause --json` prints; `alreadyRequested` is true when an earlier request was still pending, and `requestedAt` is that request's. A refusal leaves each refused run unchanged and answers `{ error, refusal: { code, message, ... } }`: **404** for `unknown_run`, `unknown_project` or `unknown_item`; **403** for `not_permitted`; **409** for `not_running`, `sub_run` (pause its root run), `no_owner_answered`, `owner_unreachable`, `item_unreadable`, `no_run`, `several_runs` and `some_refused`; **400** for `project_ambiguous` and `input_invalid`. The [pause reference](/reference/cli/#workflow-pause) lists each code |
| POST | `/api/run/resume` | Resume a failed or paused run, or a running one whose owner is gone, by `{ run }` (its full id) or by `{ project, item, all? }` (the item's failed or paused run, or each with `all: true`, in start order). The server continues the run on its own host, in the conversation it came from on any chat platform the server hosts; a run started from a web chat also says in that chat that it was resumed and how it ended. 200 with `{ runs: [{ runId, workflowName, from }] }` once the server has claimed each run, the result `archon workflow resume --json` prints; the run continues after the response. A refusal leaves each refused run unchanged, except `source_unavailable`, and answers `{ error, refusal: { code, message, final?, ... } }`: **404** for `unknown_run`, `unknown_project` or `unknown_item`; **403** for `not_permitted`; **409** for every refusal about the run's state (`not_resumable`, `awaiting_answer`, `live_owner`, `owner_unreachable`, `already_continuing`, `resource_busy`, `item_held`, `checkout_held`, `run_limit_full`, `held`, `run_files_retired`, `checkout_released`, `checkout_missing`, `source_unavailable`, `not_continuable_here`), and for `item_unreadable`, `no_run`, `several_runs` and `some_refused`; **400** for `project_ambiguous` and `input_invalid`. A state refusal's `final: true` means resuming again cannot work until something else changes the run. Every run the run reads serve carries `resume_refusal`: why its record alone refuses a resume (`files_retired`, `source_unavailable` or `no_checkout`), or null when it allows one; the console offers Resume on a failed run only when it is null. A `source_unavailable` refusal means the run's stored workflow source is gone or could not be used: the resume failed the run, or found it failed. A run this server cannot continue, such as a container run or one started from a chat platform this server does not host, is refused as `not_continuable_here`, whose message names the CLI command to use instead. The [resume reference](/reference/cli/#workflow-resume) lists each code |
| POST | `/api/run/restart` | Start a stopped run again from its record, as a new run without its completed nodes, by `{ run }` (its full id: a failed, cancelled or completed top-level run) or by `{ project, item }` (the item's stopped run: the run attention lists for the item as `stopped` or `run_failed`; there is no `all`). The new run takes the stopped run's workflow, message, inputs, definitions source, item, base branch, run config, AI configuration and checkout hand-off, and is recorded as replacing it; the stopped run keeps its status. The restart is written as a start receipt that the server's trigger host prepares and admits like any resource start. 200 with `{ runs: [{ runId, workflowName, receiptId, status, newRunId, start, alreadyRequested }] }`, the result `archon workflow restart --json` prints: `status` is `admitted` when `newRunId` is the new run, `queued` when `newRunId` is the id that run will have once the start is admitted (no run has it before), or `pending` with a null `newRunId` while the start waits to be prepared; `start` is where the receipt stands. While an earlier restart of the run waits or its run has not ended, nothing is written: the answer describes that restart, with `alreadyRequested: true`, or refuses with its receipt as `start_not_prepared` when a fault stopped its preparation. A refusal leaves the stopped run unchanged and answers `{ error, refusal: { code, message, ... } }`: **404** for `unknown_run`, `unknown_project` or `unknown_item`; **403** for `not_permitted`; **409** for `not_terminal`, `sub_run` (restart its parent), `pr_head` (a new event its binding matches starts it again), `source_unreadable`, `source_missing`, `project_missing`, `no_start_user`, `refused` (the start was written and preparation or admission refused it; with `receiptId`, `reason` and `refusal?`), `start_not_prepared` (the start was written, but a fault stopped its preparation, so it did not begin; do not start it again; with `receiptId`, `reason` and `retry`, [who tries it again](/reference/cli/#a-start-that-was-not-prepared)), `start_unreadable` (the start was written, but its stored binding does not read; with `receiptId`), `item_unreadable`, `no_run` and `several_runs`; **400** for `project_ambiguous` and `input_invalid`. The [restart reference](/reference/cli/#workflow-restart) lists each code |
| POST | `/api/run/abandon` | Abandon a run, by `{ run }` (its full id: a pending, running, paused or failed run, or a cancelled run whose worktree removal is retried) or by `{ project, item, all? }` (the item's pending, running or paused run, or each with `all: true`, in start order). Stops the live owner of the run and of every unfinished `workflow:` descendant first, whatever its status, then records them `cancelled`, and attempts to remove the worktrees those runs created, keeping their branches. When a process that executes one of them must stay, such as a server, or cannot be asked, it refuses `not_stopped`, changes nothing, and names the run and the command that ends it. When nothing answers it records `cancelled` and reports the recorded owner facts. 200 with `{ runs: [{ runId, workflowName, cancelled, owner, releasedWorktrees, cleanupWarnings, cascadeFailures?, blockedParentRunId?, openRestart?, restartCommand? }] }`, the result `archon workflow abandon --json` prints. `openRestart` is the run's restart that waits or runs now, which abandon leaves alone, as `{ receiptId, status, runId, withdrawCommand? }`; `restartCommand` is absent while it is set. A checkout whose runs' owners cannot all be accounted for is kept, and one entry of `cleanupWarnings` gives its path, the reasons and the step that removes it; see [removing a checkout abandon kept](/reference/cli/#removing-a-checkout-abandon-kept). A silent descendant also retains its checkout and the selected root's checkout. A refusal leaves each refused run unchanged and answers `{ error, refusal: { code, message, ... } }`: **404** for `unknown_run`, `unknown_project` or `unknown_item`; **403** for `not_permitted`; **409** for `not_running` (a completed run, or a cancelled one with nothing to release), `not_stopped` (a process that executes the run or an unfinished descendant must stay, cannot be asked or could not be stopped), `item_unreadable`, `no_run`, `several_runs` and `some_refused`; **400** for `project_ambiguous` and `input_invalid` |
| POST | `/api/run/delete-old` | Delete runs that ended more than `days` ago (default `7`), with their artifacts, logs and frozen workflow sources, and prune state revisions older than that, from `{ days?, yes? }`. Without `yes: true` it removes nothing: 200 with `{ days, applied: false, runs, stateRevisions }`, the runs it would delete and the revisions it would prune. With `yes: true`, 200 with `{ days, applied: true, runs, files, stateRevisions }`, the result `archon workflow cleanup --days <n> --yes --json` prints. A refusal answers `{ error, refusal: { code, message, ... } }`: **403** for `not_permitted` unless the caller is the operator or an admin, before anything is read; **400** for `input_invalid`; **500** for `removal_incomplete`, when the runs were deleted but a path of theirs stayed or the state revisions could not be pruned, with `result` holding what was removed. The rows stay deleted |
| POST | `/api/run/remove-orphan-files` | Remove the files of runs the store has no row for, which a delete left behind, from `{ yes? }`. Without `yes: true` it removes nothing: 200 with `{ applied: false, openedStore, scan }`, the paths it would remove and those it cannot list. With `yes: true` and orphans found, 200 with `{ applied: true, openedStore, scan, removed }`, the result `archon workflow cleanup --orphans --yes --json` prints. With `yes: true` and nothing found, the answer is the same `{ applied: false, openedStore, scan }`, with no `removed`. A path is listed only once it is 6 hours past its last change. A refusal answers `{ error, refusal: { code, message, ... } }`: **403** for `not_permitted` unless the caller is the operator or an admin; **400** for `input_invalid`; **409** for `other_store_history`, when the Archon home also holds another store's history, whose runs' files would read as orphans, with nothing removed; **500** for `removal_incomplete`, with `result` holding what was removed |
| POST | `/api/run/list-ended` | [List](/reference/cli/#runs-that-ended-since-a-time) the runs that ended since a time, newest end first, from `{ since, failed: true }` (those that failed, by status or by the boolean outcome they completed with, each with its `reason`) or `{ since, outcome }` (those that completed with that named outcome, never the boolean `succeeded` or `failed`). Also takes `project` or `all: true`, and `limit` (default 20, at most 500). Returns `{ since, ending, runs, total, namedOutcomes, degraded, note? }`; `total` counts every match, and `note` says that boolean outcomes are left out when `outcome` is `succeeded` or `failed`. Anyone may read it |
| POST | `/api/run/retire-files` | Remove the files and streamed provider event rows of runs that ended more than `retention.days` ago, keeping their rows and every other event, from `{ yes? }`. Without `yes: true` it removes nothing: 200 with the pass's report, `applied: false`. With `yes: true`, 200 with the report, `applied: true`, the result `archon workflow cleanup --retention --yes --json` prints. A refusal answers `{ error, refusal: { code, message, ... } }`: **403** for `not_permitted` unless the caller is the operator or an admin; **400** for `input_invalid`; **409** for `retention_off`, when `retention.days` is `false`; **500** for `removal_incomplete`, when an applied pass could not remove a path or the events, with `result` holding the report |
| POST | `/api/run/end-turn` | Record a request to end a running run's stalled turns, discarding their unfinished work, by `{ run, stalls? }` (its full id) or by `{ project, item, stalls? }` (the item's one running run with a stalled turn; there is no `all`). `stalls` is `[{ streamId, toolCallId, raisedAt }]`, copied from the stall rows you saw: the request is then refused when the run's stalls are no longer exactly those. The run stays running, and a live owner ends a turn only if that exact stall is still active. 200 with `{ runs: [{ runId, workflowName, nodes }] }`, the result `archon workflow end-turn --json` prints. A refusal records nothing and answers `{ error, refusal: { code, message, ... } }`: **404** for `unknown_run`, `unknown_project` or `unknown_item`; **403** for `not_permitted`; **409** for `not_running`, `nothing_stalled`, `unreadable_attention`, `stalls_changed`, `item_unreadable`, `no_run` and `several_runs`; **400** for `project_ambiguous` and `input_invalid`. The [end-turn reference](/reference/cli/#workflow-end-turn) lists each code. Returns **503** when caller verification is unavailable |
| POST | `/api/run/release-container` | Retry the removal of an ended run's managed container that its own teardown left behind, by `{ run }` (its full id), as a `container_leaked` attention item names it. 200 with `{ runId, envId }`, the result `archon workflow release-container --json` prints; the container's environment is then destroyed and the item closes. A refusal answers `{ error, refusal: { code, message } }`: **404** for `unknown_run`; **403** for `not_permitted`; **409** for `not_ended`, `no_container`, `not_leaked` and `not_released`; **400** for `input_invalid`. The [release-container reference](/reference/cli/#workflow-release-container) describes each code |
| POST | `/api/node-session/reset` | Delete a workflow's persisted per-node provider sessions, by `{ workflow, scope, node? }` (one scope: a conversation id, or `item:<item_id>`) or `{ workflow, allScopes: true, node? }` (every scope). 200 with `{ workflow, scope, node, deleted }`, `null` for every scope or node. Where conversations are private ([Security](/reference/security/#who-can-reach-it)), a signed-in caller may name only a scope that is a conversation they may reach, and only the operator every scope. A refusal deletes nothing and answers `{ error, refusal: { code, message } }`: **400** for `input_invalid` (neither one scope nor every scope, or both); **403** for `not_permitted` (not signed in, or every scope, while conversations are private); **404** for `unknown_scope` (no conversation the caller may reach has the id) |

An item-wide cancel, pause, resume or abandon is not atomic. If a caller lookup fails after
earlier runs were attempted, **503** still reports which runs changed and which were refused.
Its `outcomes` lists one result per asked run in start order: `applied` (with `result`),
`refused` (with `refusal`), or `not_attempted`.
Review those outcomes and follow any cleanup guidance before retrying.

Without `open=true`, `GET /api/workflows/runs` rejects the entire list if any row it reads has
an unsupported persisted status. It returns HTTP 500 (`Failed to list workflow runs`), with no partial list;
it never silently drops the offending row. Server logs record `WorkflowStatusReadError` with
the offending run ID and exact stored value; the HTTP error does not include those details.

With `open=true`, unreadable failed candidates (including an invalid required `started_at`)
are excluded and server logs record
`open_work_run_normalization_failed` with `workflowRunId`. An unreadable ancestor leaves its
affected failed runs eligible; server logs record `open_work_ancestry_unreadable` with
`workflowRunId` and `ancestorRunId`. These diagnostics omit stored contents and parser errors.
Database query failures still return HTTP 500.
The inbox leaves the stored run and its history unchanged. An ordinary listing returns HTTP 200
for a run with a malformed `started_at` and serializes it as `started_at: null`; its HTTP 500
described above applies only to unsupported persisted statuses.

`limit` is a whole number from 1 to 200, 50 when omitted, with or without `open=true`. Any
other value, or a `status` that is not a run status, is **400**. `GET /api/dashboard/runs` reads
`limit` and `status` the same way, and `offset` as a whole number of 0 or more, 0 when omitted.
Both list routes omit each run's input payloads (`metadata.inputs`, `metadata.inputs_values`)
and `supplied_inputs`, while keeping the other metadata and run fields.
`GET /api/workflows/runs/{runId}` always returns the full run, including the input payloads and
`supplied_inputs`.

Run responses expose `status` and `outcome` as separate fields. `status` is the execution
lifecycle. `outcome` is the workflow-authored verdict (`"succeeded"`, `"failed"`, or `null`) and
is never derived by the API from status or output text. Contradictory combinations are valid: for
example, `{"status":"completed","outcome":"failed"}` means execution finished but the workflow
rejected its result. `null` means no verdict has been authored, including undeclared and historical
runs. The list, detail, and dashboard run endpoints preserve both fields.

#### Start a run

```bash
curl -X POST http://localhost:3090/api/run/start \
  -H "Content-Type: application/json" \
  -d '{"workflow": "investigate", "project": "my-project",
       "message": "Why does login fail after a password reset?"}'
```

`project` names a registered project by id, name or key. The start runs as the caller: a
signed-in user as themselves, and the operator (a request without web auth, the default
self-hosted setup) as the install operator user, the same user `archon workflow run` records on
that machine (`ARCHON_USER_ID`, else `$USER`). On an install with distinct users (web auth, or a
proxy identity header), a caller nobody identified starts nothing (`not_permitted`). Nothing is uploaded: a workflow that reads a file takes it
as a declared input, sent as the file's content.

`conversation` names an Archon conversation by its record id: the `id` that [creating or
listing conversations](#create-a-conversation) returns, not the platform id in
`/api/conversations/{id}` paths. The run is recorded on it and
streams into it on its platform, as a run started from that chat does: the chat is told it
started, a web chat sees it through a hidden worker conversation, with its progress and result
in the chat, and a chat plugin's thread gets it in the thread. A start that names no checkout
works in the worktree the conversation is bound to, while it has one, and binds the worktree
its run gets to the conversation. A conversation that does not exist, or that the caller cannot
reach, is refused `not_permitted`. On a platform this server does not host, the run fails with
exit reason `launch_failed` and says why. Without it the run belongs to no conversation.

`pullRequest` (`{ "repo": { "host", "path" }, "number" }`) starts the run in a worktree of its
own, detached at that pull request's head as its forge reports it when the start is prepared;
the run records it as `pr_head`. It takes no `branch`, `from`, `base`, `noWorktree`,
`container` or `adopt`.

The answer names the run once its start was admitted or queued:

```json
{ "receiptId": "<receipt-id>", "workflowName": "investigate", "status": "admitted",
  "runId": "<run-id>", "start": { "receiptId": "<receipt-id>", "outcome": "matched", "bindings": [] } }
```

Follow the run with `GET /api/workflows/runs/{runId}`. A refused start answers with the refusal:

```json
{
  "error": "Workflow 'review-block' requires input 'diff'.",
  "refusal": { "code": "missing_inputs", "message": "...", "receiptId": "<receipt-id>", "inputs": ["diff"] }
}
```

`refusal.code` names the reason and decides the status; the [row above](#runs) lists each.

**Supplying declared inputs.** A workflow that declares [`inputs:`](/reference/workflow-language/#inputs-and-returns) takes their values through an optional `inputs` map. Omit a name to take its declared `default:`; an empty object is the same as omitting the field. A missing **required** input is refused as `missing_inputs`, and an **undeclared** name is refused as `refused`, before any worktree, clone or AI cost.

```bash
curl -X POST http://localhost:3090/api/run/start \
  -H "Content-Type: application/json" \
  -d '{"workflow": "review-block", "project": "my-project", "message": "review it",
       "inputs": {"diff": "...", "style": "terse"}}'
```

**Rebinding models for one run.** An optional `model` map changes only the named tier or existing `@alias` for this run, as `--model` does on the CLI. Every other binding keeps its normal user → repo → global → built-in value.

```bash
curl -X POST http://localhost:3090/api/run/start \
  -H "Content-Type: application/json" \
  -d '{"workflow": "issue-to-pr", "project": "my-project", "message": "fix #2481",
       "model": {"large": "openai/gpt-5.6", "@reviewer": "codex/gpt-6.1-sol"}}'
```

Tier keys are `small`, `medium`, and `large`; an alias key is `@` followed by a name, and a tier name or `@` alone is refused as `input_invalid`. A model spec can name an Archon agent/model, a Pi vendor/model, an unqualified model under the binding's current provider, or another tier/alias preset. Literal model pins in the workflow remain unchanged. The run's `metadata.model_bindings` records the effective non-secret bindings for attribution and the sparse resolved overrides for reuse on resume.

**Loading a config for one run.** An optional `config` object uses the same sparse runtime keys as a CLI run config file; `configFromRun` names a run of the project, by id or id prefix, whose recorded config the run takes instead. Supported `config` keys are `assistant` or `defaultAssistant`, `assistants`, `tiers`, `aliases`, `workflows`, `docs.path`, and `env`. Unknown or ineffective keys are refused as `input_invalid`, naming the key, and `configPath` is always refused: an HTTP caller cannot ask the server to read a filesystem path. `model` is the final model layer and replaces only matching names from the config. A start on an item records the config it names on the item, as `archon workflow run --config` does.

```bash
curl -X POST http://localhost:3090/api/run/start \
  -H "Content-Type: application/json" \
  -d '{"workflow": "issue-to-pr", "project": "my-project", "message": "fix #2482",
       "config": {"docs": {"path": "handbook"}, "env": {"BENCH_MODE": "1"}}}'
```

**Checkout.** `branch` works in a worktree on that branch, `from` cuts the run's worktree from a branch or commit, `base` cuts it from (and reads its workflows and pack settings on) that base branch, and `noWorktree` runs in the project's checkout. `noWorktree` cannot be combined with the other three. The workflow's own `worktree:` setting and the project's kind decide the rest, as for any start. `container: true` runs a folder project in a [container](/guides/container-isolation/) and `container: false` on the host, over the workflow's and the config's `container.enabled`; it cannot be combined with `branch`, `from` or `base`, and a git project refuses `container: true`. A host that cannot reach Docker, or lacks the runner image, refuses the start as `refused` with reason `container_unavailable`, and nothing runs.

**Adoption and supersede.** `adopt` or `supersedes` names an ended run, by full id or by id prefix within the project; a request cannot name both. Adoption continues the adopted run's checkout (its worktree, or its branch checked out again when the worktree is gone; a run that ran in place is adopted in place), so it takes no `branch`, `from`, `base`, `noWorktree` or `container`. A run that cannot be continued (unknown, ambiguous, still live, or its checkout gone) is refused as `continuation_refused`. A signed-in user may continue only a run they started, unless they are an admin. The new run records the continued run's id in `adopted_from_run_id` and the mode in `metadata.continuation.mode`. To continue a paused run, resume it with `POST /api/run/resume`.

`conversation` sets the run's conversation id, so a caller can correlate the run with its own; without it the run gets one of its own.

#### List Run Artifacts

```bash
curl http://localhost:3090/api/runs/{runId}/artifacts
```

Walks the run's on-disk artifact directory and returns `{ files: [{ path, size, modifiedAt }] }`. Used by the console UI's Artifacts tab. It leaves out only the engine's own `$ARTIFACTS_DIR/.archon/` child, the same rule `archon workflow get` applies, so a workflow's own dotfiles are listed. Returns 400 on an invalid run id or path-escape attempt, and 404 if the run does not exist or its output location cannot be resolved.

#### Resume a Failed or Paused Run

```bash
curl -X POST http://localhost:3090/api/run/resume \
  -H "Content-Type: application/json" \
  -d '{"run": "<run-id>"}'
```

Resumes the run from where it left off, skipping already-completed nodes. The body is
`{ "run": "<run-id>" }`, or `{ "project", "item", "all"? }` to resume an item's failed or
paused run. Equivalent to `archon workflow resume --run <run-id>` from the CLI; both reach the
same `runResume` operation. A start, `archon workflow run` or `POST /api/run/start`, never
resumes implicitly.

A refused resume leaves the run unchanged and says why:

```json
{
  "error": "The checkout of run <run-id> is held by run <holder-id>. The run stays failed; resume it once that run ends.",
  "refusal": {
    "code": "checkout_held",
    "message": "The checkout of run <run-id> is held by run <holder-id>. The run stays failed; resume it once that run ends.",
    "final": false,
    "holderRunId": "<holder-id>"
  }
}
```

Branch on `refusal.code`, never on the message. `final: false` means a retry can work once the
work in the way ends; `final: true` means the run must be answered, restarted from its record,
abandoned, or resumed on another host first.

#### Restart a stopped run

```bash
curl -X POST http://localhost:3090/api/run/restart \
  -H "Content-Type: application/json" \
  -d '{"run": "<run-id>"}'
```

Starts the run again from its record, as a new run without its completed nodes, for a run
resume cannot continue: one that failed before its checkout was prepared or because its
workflow source could not be used, was cancelled or abandoned, or whose worktree is gone. The body is `{ "run": "<run-id>" }`, or
`{ "project", "item" }` to restart an item's stopped run. Equivalent to
`archon workflow restart --run <run-id>` from the CLI; both reach the same `runRestart`
operation, and the `restartCommand` a resume or abandon returns names it. To start the run
with other inputs or another workflow, start a run with `supersedes` on `POST /api/run/start` instead.

#### Answer a paused run

A run's attention wait is answered by its ref through
[`POST /api/attention/answer`](#attention-queue), the same operation every surface calls. The
ref is `run.attention.ref` in the run detail response, and each attention queue item's `ref`:

```bash
curl -X POST http://localhost:3090/api/attention/answer \
  -H "Content-Type: application/json" \
  -d '{"ref": "<run-id>:<occurrence>", "choose": ["approve"], "text": "Looks good, proceed"}'
```

The ref names the pause, so an answer for a pause the run has moved past is refused with
`item_moved` and the ref of what the run asks now. The answer is recorded and the route
returns. The server's continuation scheduler then continues the run on the platform that
started it, whichever surface answered, unless the server runs with `--no-wake`. The result's
`continuation` says who continues the run, in [the kinds the CLI
reports](/reference/cli/#answering-by-ref). A server that wakes runs reports `scheduled`. A
`--no-wake` server reports `scheduled` when another waker runs on the install, `not_scheduled`
when none does and `waker_unknown` when that cannot be known; its `wakeWith` never lists
`archon serve`, because this server is the install's server. A run no waker continues, such as a
container run, reports `not_continuable`. The chat agent's answer tool returns the same result.

**Sub-runs (#2121 Phase 2):** when a `workflow:` sub-run pauses, its parent run pauses on a `children` wait (`run.metadata.wait.childRunIds` in the parent's run detail response) and its attention is `blocked_on_children`. The parent has no decision of its own and no ref to answer: each sub-run is its own attention item, answered by its own ref. The parent continues by itself when its sub-runs finish. A child inside a `fan_out:` expansion pauses the same way: it stays paused as its own run, and the parent waits on every unfinished child. `abandon` on a parent stops and cancels every sub-run descendant except completed and cancelled runs, and refuses, changing nothing, when one cannot be stopped. Completed and cancelled runs are left alone, but the walk still looks beneath them. The response's `cascadeFailures` counts stopped sub-runs it could not record `cancelled`. `blockedParentRunId` is set when the abandoned run was itself a child stranding a paused parent.

---

## Attention queue

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/runs/attention` | List attention queue items or count them with `countBy`. `project` takes a registered project's project id, project name or project key; without it the scope is the whole install. A project nothing matches, an unregistered directory's `@cwd` key included, is refused as the item operations refuse it, `{ error, refusal: { code, message, ... } }`: **404** for `unknown_project`, so a mistyped project never lists as empty; **400** for `project_ambiguous`, with `candidates` |
| GET | `/api/runs/attention/stream` | Stream the attention queue as server-sent events; `level=quiet\|notices\|protocol` selects how much, and `Last-Event-ID` resumes ([stream over HTTP](/reference/attention-stream/#over-http)). Refuses `project` as the list does, before the stream opens |
| POST | `/api/attention/feed` | Wait until the attention items differ from a cursor, then answer once, as [`archon workflow attention --wait`](/reference/cli/#waiting-for-a-change) does, from `{ after?, timeout?, project?, all?, label? }`; without `project` it covers the whole install. Without `after` it answers at once with every item in scope. With it, it waits up to `timeout` seconds (0 to 240, default 240) for a change, then answers `{ outcome: "changed", cursor, items, open, degraded? }`: the items new or changed since the cursor, every ref still open, the rows that did not read, and the next cursor; or `{ outcome: "timeout", cursor }` when nothing changed. A refusal otherwise, as below |
| GET | `/api/attention/get` | Read the open item the queue `ref` query parameter names, exactly as the list shows it, for any caller. 200 with `{ item }`; a refusal otherwise, as below |
| POST | `/api/attention/answer` | Answer the item a queue `ref` names, from `{ ref, choose?, recommended?, text? }`; `recommended: true` takes the place of `choose`. The one HTTP answer: it decides a run's attention wait, and answers an [ask](/guides/items-and-stages/#ask-without-waiting) a completed run left. 200 with `{ ref, action: "answer", unchanged, item, settled?, nothingStarted?, starts }`, the result `archon workflow answer --ref --json` prints ([fields](/reference/cli/#answering-by-ref)), where `settled` is true when the answer closed the last open ask of its set and `nothingStarted: true` when that settlement started no [asks-settled binding](/guides/items-and-stages/#ask-without-waiting), or with `runId` and `continuation`, who continues the run (see above), for an item a paused run holds; a refusal otherwise, as below |
| POST | `/api/wait/signal` | Signal the [event wait](/guides/waits/) a `ref` names, from `{ ref, data? }`; `data` is the payload the wait's node reads. A run paused at an event wait shows its ref as `event_wait_ref` on `GET /api/workflows/runs/{runId}` and in the run lists; it is null otherwise. 200 with `{ ref, action: "signal", runId, event, continuation }`, where `continuation` says who continues the run: the `continuation` of an answer (see above), with `runId` beside its fields. `scheduled` names who continues the run, not that the continuation succeeds. A refusal otherwise, as below; `run_deleted` is the run deleted while the signal was written. A ref on a run an older version paused at an approval gate, or at an event wait recorded without a `pauseId`, is refused `not_event_wait`, naming why and `archon workflow abandon --run <run-id>`. |
| POST | `/api/attention/withdraw` | Withdraw an ask, or the open [waits](/guides/items-and-stages/#wait-for-something-outside) a run left (`wait:<run-id>`), by its `ref`, from `{ ref }`; it closes unanswered, or unmet, and a withdrawn wait starts nothing. 200 with `{ ref, action: "withdraw", unchanged, item, settled?, nothingStarted?, starts }`, as for an answer; a refusal otherwise, as below |
| POST | `/api/attention/claim` | [Claim](/reference/cli/#workflow-claim) the question a queue `ref` names before working it, from `{ ref, minutes? }`: how long the claim holds, 1 to 120 minutes, default 15. The holder claiming again renews the lease from now. 200 with `{ ref, action: "claim", claim: { by, byProof, leaseEnds }, renewed }`; a refusal otherwise, as below, `claim_held` when another operator holds it |
| POST | `/api/attention/release` | Let go of the caller's claim on the item a queue `ref` names, from `{ ref }`. 200 with `{ ref, action: "release", unchanged }`, `unchanged` when nobody held it; a refusal otherwise, as below, `claim_held` when another operator holds it |
| POST | `/api/attention/label` | Set or remove labels on the attention wait a queue `ref` names, from `{ ref, set?, unset? }`, without answering it. 200 with `{ ref, action: "label", runId, revision, labels }`, the labels after the write; a refusal otherwise, as below |
| POST | `/api/trigger/retry` | Start a refused start again from the start it recorded, from `{ receipt, binding?, grant? }`, as [`archon trigger retry`](/reference/cli/#trigger) does: a `refused_start` item, or a refusal on a run's stop, whose `retryable` is true. With `grant: true`, an admin grants a start refused at its start limit one more start past it, once per refusal. 200 with `{ receiptId, retries, bindingId, replay, granted, bindingRevision, snapshot, start }`. Or, from `{ ref }`, a `stopped:<run-id>` ref whose stop lists `handOffIncomplete`: hand the run's end on to those files as they read now, once per run and file; 200 with `{ ref, runId, files }`, each file with its `status` and, when `handed_on`, the `starts` it made. The server prepares a start on its trigger host's next drain, so a start is often still `pending`. A refusal otherwise, as below |
| POST | `/api/trigger/withdraw` | Withdraw a start that has not run, from `{ request, binding? }`, as [`archon trigger withdraw`](/reference/cli/#trigger) does. `request` is a queued start's request, or the receipt a start returned; `binding` names one start of a receipt that has several to withdraw. A start not yet prepared, such as one a hold keeps, is dropped, and so is a refused one on no item, which leaves attention: 200 with `{ receiptId, bindingId, source: 'not_captured', from }`, where `from` is `unprepared` or `refused`. A queued start no longer holds the starts queued behind it, and the source its launch captured is removed: 200 with `{ requestId, source }`: `released`, `unreadable_launch` (its stored launch did not read; it is withdrawn all the same), or `left` with `problem` when the source could not be removed. A refusal otherwise, as below |
| POST | `/api/trigger/recover-preparation` | Put a binding stuck in preparation back to pending, from `{ receipt, binding, owner, yes: true }`, as [`archon trigger recover-preparation`](/reference/cli/#trigger) does, once the caller has confirmed (`yes`) that the recorded `owner` has stopped. 200 with `{ receiptId, bindingId }`; the host's next drain prepares it. A refusal otherwise, as below |
| GET | `/api/hold/list` | Every [hold](/reference/cli/#hold) set, on the install, a project, an item or an ended run ([run holds](/reference/cli/#run-holds)), and every allow, as `archon hold list --json` prints them: `{ holds, allows }`, for any caller. Each hold carries its `setId`, which names the set in place: a withdrawal that passes it removes only that set (null for an install hold an older version set) |
| POST | `/api/hold/set` | Hold new runs on the install, a project or an item, from `{ project?, item?, install?, untilItem?, untilPullRequest?, reason? }`: exactly one of `project` and `install: true`, the whole install; `item` needs `project`. Neither, or both, is refused as `input_invalid`. 200 with `{ hold, alreadySet }`; a hold already set is kept as it was. The hold's `setId` names the set in place. A refusal otherwise, as below |
| POST | `/api/hold/allow` | Allow a project, or an item in it, through every broader hold that keeps it, from `{ project, item?, reason? }`, then drains this server's resource-start host, so a start the allow opens starts at once. 200 with `{ allows, alreadySet, stillHeld, waitingHosts, drainedHosts, refusedStarts, failures, undrainedHosts }`; a refusal otherwise, as below |
| POST | `/api/hold/withdraw` | Withdraw the hold set on the install, a project, an item or an ended run, with the allows that excepted it, or the scope's allows, from `{ project?, item?, install?, run?, setId? }` (exactly one of `project`, `install: true` and `run`, the full id of a run the engine [held](/reference/cli/#run-holds); with `setId`, only the scope's hold, and only while its `setId` is that one; otherwise refused as `nothing_to_withdraw`), then drains this server's resource-start host, so a start the withdrawal opens starts at once. 200 with `{ withdrawn: "hold", hold, setByOther, allows, ... }`, where `setByOther` is true when the hold was set under another name than the caller's, or `{ withdrawn: "allow", allows, ... }`, each with `stillHeld`, `waitingHosts`, `drainedHosts`, `refusedStarts`, `failures` and `undrainedHosts`; a refusal otherwise, as below |
| GET | `/api/event/list` | The install's [event sources and bindings](/guides/event-sources/#change-what-is-registered), as `archon event list --json` prints them ([event](/reference/cli/#event)): `{ directory, sources, projects, watchers, faults, oldSources, olderWakers, unknownKeys }`. Each of `projects` has its `events` (what each binding starts, its `labels` with who may add each, how it is served, `keptBy` (the running watchers that still run an earlier version of one that does not load), its `settings`, `lastRead`, `lastFailure` and `fault`) and its `fires` (each fire-only binding with its `command`). `project` limits it to one project's, with those whose project cannot be told under `project: null`; 404 for `unknown_project` and 400 for `project_ambiguous`. No route changes a source or binding |
| GET | `/api/capacity/list` | How many runs each resource admits at once, as `archon capacity list --json` prints it ([capacity](/reference/cli/#capacity)): `{ resources }`, each with its `limit`, the `source` of that limit (`install_config` or `start`), its live `holders`, the paused runs waiting for a slot as `waiters`, in the order they go (they hold nothing now, count against the limit and go ahead of `queued`), and the `queued` starts a drain considers, in drain order (a start a hold keeps is left out). `resource` reads one. Anyone may read it |
| POST | `/api/capacity/set` | Set how many runs a resource admits at once, from `{ resource, limit }`: writes `concurrency.resources.<resource>` in the install config, then drains this server's resource-start host, so a queued start that now fits starts at once. Lowering it ends no run. 200 with `{ resource, limit, previous, drainedHosts, refusedStarts, failures, slot, undrainedHosts }`, as `archon capacity set --json` prints it; a refusal otherwise, as below |
| POST | `/api/capacity/release` | Free one provider attempt's capacity, from `{ attempt }`, the attempt id `archon ai capacity` lists, when its owner is a process this host cannot prove gone. 200 with `{ attempt }`, as `archon capacity release --json` prints it; a refusal otherwise, as below |
| POST | `/api/tracker/release` | Let go of a tracked project's [item tracker](/guides/triggers/) pass, from `{ project }`, the project key as the `itemTracker` config names it, when its holder is a process this host cannot prove gone. 200 with `{ project, outcome }`, `outcome` `released`, or `not_held` when no pass held it, as `archon tracker release --json` prints it; a refusal otherwise, as below |
| GET | `/api/items` | Read the [item](/reference/cli/#items) named by `key` in `project`: its runs, open waits, open questions, answers with rulings, links, and its end while it holds, as `archon workflow runs --item --json` prints them; 404 with `{ error }` when nothing has named the key. `project` takes a registered project's project id, project name or project key. A project nothing matches is refused as the item operations refuse it, `{ error, refusal: { code, message, ... } }`: **404** for `unknown_project`, so a mistyped project never reads as no item; **400** for `project_ambiguous`, with `candidates` |
| POST | `/api/item/list` | [List](/reference/cli/#item-list) where a project's items stand now, from `{ project, state? }`: every item of the project, run or not, standing in one of `state` (the standing states), most recently active first; without `state`, every item not `done` or `resting`, so what is in flight or needs a decision. 200 with `{ states, items, totals }`, as `archon item list --json` prints it: `items` short entries, `{ item, standing, run, waitsOn, degraded }` (the item, where it stands, the run it stands at, and what it waits on; `GET /api/items` reads one whole), `totals` a count per state over the whole project. Anyone may read it. **404** `unknown_project`, **400** `project_ambiguous` and `input_invalid` |
| GET | `/api/items/window` | The history read: a page of the project's items with a run started in a window (where items stand now is `POST /api/item/list`), as `archon workflow items --json` prints it: `{ window, items, next }`. Takes `project`, and either `since`/`until` (`archon metrics` syntax, default the last 30 days) or the `after` cursor a page returned, and `limit` (1 to 100, default 20). `states=<state,...>` keeps only the items whose `standing.state` is one of them, and `pack=<key>` only the items that count for that pack (`standing.pack`). With either, every item of the window is placed, the page comes most recently active first, and the answer carries `totals`, a count per state for the window (of that pack, when named); without them `totals` is null. The cursor carries neither, so name them on every page. Each page of such a read places every item of the window again, so `all=true` answers every item of the window at once, with `next` null; it is refused with `after` or `limit`. `project` is refused as on `GET /api/items`: **404** `unknown_project`, **400** `project_ambiguous`. 400 with `{ error }` for a malformed window or limit, `all=true` with `after` or `limit`, or a cursor that is not one this read returned or is for another project |
| POST | `/api/item/change-record` | Record the [change](/reference/cli/#item-change-record) proposed for an item, such as its pull request URL, from `{ project, item, change }`. Writes the item if nothing named it yet; recording again replaces it. 200 with `{ change, recordedAt, fromRun }`, as `archon item change-record --json` prints it; a refusal otherwise, as below |
| POST | `/api/item/merge-record` | Record that an item's change [merged](/reference/cli/#item-merge-record), from `{ project, item, change, at, commit?, branch? }`. Recorded once: a second report keeps the first. Never writes an item. With `branch`, also records it as the item's landing when the item has none. 200 with `{ merge, recorded, outcome? }`, as `archon item merge-record --json` prints it, `recorded` false when the item already carried a merge, `outcome` only with `branch`; a refusal otherwise, as below |
| POST | `/api/ruling/record` | Record a [ruling](/reference/cli/#ruling) on an item, from `{ project, item, text }`: a decision made without a question, which every later read of the item shows with the answers. Writes the item if nothing named it yet. 200 with `{ ruling, item, unreached }`, as `archon ruling record --json` prints it: `unreached` lists each start already waiting on the item that a trigger receipt caused before the ruling, and so runs without it. A refusal otherwise, as below |
| POST | `/api/landing/record` | Record the [branch an item's change lands on](/reference/cli/#landing), from `{ project, item, branch, from? }`, first creating it on the project's remote from `from` when it is given. Writes the item if nothing named it yet. 200 with `{ landing, item, create }`, as `archon landing record --json` prints it. A refusal otherwise, as below |
| POST | `/api/ruling/withdraw` | Withdraw a ruling by its id, from `{ ruling }`. The ruling stays in the item read with `withdrawn` set. 200 with `{ ruling, item, unreached }`, as `archon ruling withdraw --json` prints it, `unreached` naming the waiting starts caused after the ruling was recorded and before it was withdrawn, which still carry it. A refusal otherwise, as below |
| POST | `/api/item/end` | [End](/reference/cli/#item-end) an item, from `{ project, item, reason }`: nothing more will happen on it, so its stop and the refused starts already on it leave the attention queue and the item read shows the end under `ended` until a step created or resumed on the item since, or a queued start of a step, opens it again. A run that failed with an unknown outcome stays in the attention queue, and keeps the item `failed`, until it is resumed or abandoned. Never writes an item. 200 with `{ end, item, refusedStarts }`, as `archon item end --json` prints it: `refusedStarts` lists those refused starts, which leave attention while the end holds, as does one refused while it holds. A refusal otherwise, as below |
| POST | `/api/link/record` | Record a [link](/reference/cli/#link) from one item of a project to another, from `{ project, item, kind, to }`: `kind` is `depends_on`, `part_of` or `duplicate_of`, read from `item` to `to`. Writes either item if nothing named it yet. 200 with `{ link, created }`, as `archon link record --json` prints it; `created` is false when the same active link was already recorded. A refusal otherwise, as below |
| POST | `/api/link/withdraw` | Withdraw a link by its id, from `{ link, project? }`; with `project`, only a link from an item of that project. The link stays in both items' reads with `ended` set. 200 with `{ link }`, as `archon link withdraw --json` prints it; a refusal otherwise, as below |
| POST | `/api/item/config-set` | Set the [run config](/reference/cli/#workflow-config) an item runs on from its next start, from `{ project, item?, config }`: the item `item` names, or without it every open item of `project`. `config` is an absolute path to a run config file, read where the server runs. Runs in progress and queued starts keep theirs. 200 with `{ items, unread }`, as `archon workflow config --json` prints it; a refusal otherwise, as below |
| POST | `/api/item/order` | [Order](/reference/cli/#item-order) an issue or pull request by its web URL, from `{ url, priority?, inputs? }`: finds the registered binding that takes orders for the URL's repository and records its start as `archon trigger fire` would. `inputs` are further inputs the binding accepts, as text. 200 with `{ receiptId, project, item, bindingId, workflowName, status, runId, start }`, as `archon item order --json` prints it; a refusal otherwise, as below |
| POST | `/api/item/title-set` | Set what an [item](/reference/cli/#item) is called, from `{ project, item, title }`; setting it again replaces it. Writes the item if nothing named it yet. 200 with `{ item }`, the item as `{ id, projectKey, key, title }`, as `archon item title-set --json` prints it; a refusal otherwise, as below |
| POST | `/api/item/priority-set` | Give an [item](/reference/cli/#item) priority, from `{ project, item }`: its queued starts, and those of items `part_of` it, go ahead of ordinary queued starts at the next drain. Writes the item if nothing named it yet. 200 with `{ item, priority }`, as `archon item priority-set --json` prints it; a refusal otherwise, as below |
| POST | `/api/item/priority-withdraw` | Withdraw an [item](/reference/cli/#item)'s own priority, from `{ project, item }`. 200 with `{ item, priority }`, `priority` what it still has through the items it is `part_of`, or null; a refusal otherwise, as below |

`GET /api/attention/get`, `POST /api/attention/answer`, `POST /api/attention/withdraw`,
`POST /api/attention/claim`, `POST /api/attention/release` and
`POST /api/attention/label` are the attention operations `archon workflow attention --ref`,
`workflow answer --ref`, `workflow withdraw`, `workflow claim`, `workflow release` and `workflow label` call, and `POST /api/wait/signal` is the
operation `workflow signal` calls. A refusal answers `{ error, refusal: { code, message, ... } }`, with
the same `refusal` the CLI prints ([codes](/reference/cli/#answering-by-ref)): 404 for
`unknown_ref`; 403 for `not_permitted`; 409 for `item_closed`, `item_moved`, `takes_no_answer`, `run_deleted`, `not_withdrawable`,
`not_labelable`, `already_answered` and `claim_held`; 400 for `answer_invalid`, `not_event_wait` and `input_invalid` (a query or body the operation's schema refuses, a key it does not take included, answered as a refusal like any other). A caller whose user record cannot be looked up is not refused: the request fails with 503, as on every route that needs the caller.

`POST /api/trigger/retry` is the operation `archon trigger retry` calls, and refuses the same way: 404 for `unknown_receipt`; 403 for `not_permitted` (only the operator side or an admin may retry, since a refused start has no starter); 409 for `not_refused` (a refused start that was withdrawn included), `not_retryable` (it recorded no start, and the message names what starts it instead, or the trigger file of a start a run caused was removed or changed since), `refused_again` (the retry was written and refused again with the current reason; `receiptId` names its receipt, to retry once the cause is fixed, and `refusal` the typed refusal its binding recorded), `start_unreadable` (the retry was written as `receiptId` and its stored binding does not read: repair what the message names), `start_not_prepared` (the retry was written and a fault stopped its preparation, so it [did not begin](/reference/cli/#a-start-that-was-not-prepared)) and `not_grantable` (`grant` on a start not refused at a start limit, one that no longer stops its item, one already retried, or one whose grant was used; nothing was written); 400 for `binding_required` (the receipt refused several, listed in `refused`) and `input_invalid`. By `ref`: 404 for `unknown_ref`; 409 for `not_incomplete` (the stop lists no file that did not read), `not_handed_on` (no listed file could be handed on, each in `files` with why: still unread with its `reason` and `fix`, or `waits_for_asks`) and `end_unreadable` (the run's recorded workflow cannot be read).

`POST /api/trigger/withdraw` and `POST /api/trigger/recover-preparation` are the operations `archon trigger withdraw` and `archon trigger recover-preparation` call, and refuse the same way: 403 for `not_permitted` (only the operator side or an admin may repair a start, since a stuck start has no starter); 404 for `unknown_start` (no start receipt and no start request has the id, or the receipt has no such `binding`); 409 for `not_queued` (the start is past withdrawal, and the message says where it stands: admitted, skipped, already withdrawn, or refused and since retried or answered on its item), `stops_item` (the refused start stops its item, so it is left: the message names the retry and the item's end), `preparing` (a process is preparing the start, so it is left to it; the message names the owner and how to recover one that stopped), `start_unreadable` (the start does not read, with `receiptId` and the repair in the message) and `owner_changed` (the binding is not preparing under `owner`, so nothing was reset); 400 for `binding_required` (the receipt has several starts to withdraw, listed in `bindings`) and `input_invalid`, which includes a recovery without `yes: true`.

`POST /api/attention/feed` is the operation `archon workflow attention --wait` calls, and
refuses the same way: 400 for `cursor_invalid` (a cursor this install did not hand out: another
install's, an altered one, or text that is no cursor; start again without `after`),
`project_ambiguous` and `input_invalid`; 404 for `unknown_project`. A wait holds the request
open; the 240-second cap keeps it under the server's 255-second idle timeout.

`GET /api/capacity/list` and `POST /api/capacity/set` are the capacity operations `archon capacity
list` and `capacity set` call, and refuse the same way: 403 for `not_permitted` (a set by a
signed-in user who is not an admin), 409 for `config_refused` (the install config does not
read, or cannot take the change; nothing was written), 400 for `input_invalid` (a name that is
not a resource name, or a limit that is not a positive whole number). A set over HTTP drains
only this server's host: a start queued for another host stays in `slot.queued` with its
`hostId` until that host's own next pass. The pack graph's `capacity` lists each resource a
pack's arrows start work on with its stages and `declared` capacity only; its limit, holders
and queue are this read's.

`POST /api/capacity/release` and `POST /api/tracker/release` are the operations `archon capacity
release` and `archon tracker release` call, and refuse the same way: 403 for `not_permitted`
(only the operator or an admin may release a holder, since a holder has no starter); 404 for
`unknown_attempt` (no provider attempt by that id holds capacity) and `untracked_project` (the
`itemTracker` config does not list the project); 409 for `owner_running` (the holder is a
process still running on this host; nothing was released); 400 for `input_invalid`. Neither can
check a holder on another host: release one only after confirming its process is gone.

`POST /api/item/config-set` is the operation `archon workflow config` calls, and refuses the same
way: 404 for `unknown_project` and `unknown_item` (a key that names no item is never written);
400 for `project_ambiguous`, `config_invalid` (the file does not read or is not a run config;
nothing was written) and `input_invalid` (a `config` that is not an absolute path included);
403 for `not_permitted` (a signed-in user who is not an admin).

`POST /api/item/order` is the operation `archon item order` calls, and refuses the same way: 400 for
`url_unresolved`, `wrong_subject`, `undeclared_input` and `input_invalid`; 404 for
`unknown_repository`; 409 for `no_order_binding`, `several_order_bindings`, `item_open` (the item is
already in work), `binding_unusable`, `refused` (the start was recorded, then refused), `start_unreadable` and
`start_not_prepared` (it was recorded and [did not begin](/reference/cli/#a-start-that-was-not-prepared)); 403 for
`not_permitted` (only the operator side or an admin may order).

`POST /api/item/title-set`, `POST /api/item/priority-set` and `POST /api/item/priority-withdraw` are
the operations `archon item title-set`, `item priority-set` and `item priority-withdraw` call, and
refuse the same way: 404 for `unknown_project`, and for `unknown_item` on a clear (a clear never
writes an item); 400 for `project_ambiguous` and `input_invalid` (a blank or too long title
included); 403 for `not_permitted` (only the operator side or an admin may write an item, since
it has no starter).

`POST /api/item/change-record` and `POST /api/item/merge-record` are the operations `archon item
change-record` and `item merge-record` call, and refuse the same way: 404 for `unknown_project`,
and for a merge `unknown_item` (a merge never writes an item); 400 for `project_ambiguous` and
`input_invalid` (a `change` that is empty or over 2048 characters, an `at` without an offset, or
a `commit` that is not a full lowercase hash, or a `branch` that is not a valid branch name included); 403 for `not_permitted` (a signed-in
user who is not an admin).

`POST /api/ruling/record` and `POST /api/ruling/withdraw` are the operations `archon ruling record`
and `ruling withdraw` call, and refuse the same way: 404 for `unknown_project` and `unknown_ruling`;
409 for `already_withdrawn`; 400 for `project_ambiguous` and `input_invalid` (blank text
included); 403 for `not_permitted` (only the operator side or an admin may rule, since a ruling
reaches every later run on the item). The body takes no `as`: a request with an
[operator token](#operator-tokens) is recorded under the token's name, a signed-in user as
themselves, and any other operator request as the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`, as a declared name).

`POST /api/landing/record` is the operation `archon landing record` calls, and refuses the same
way: 404 for `unknown_project`; 400 for `project_ambiguous`, `unknown_start_point` (`from` names
no commit; nothing was created or recorded) and `input_invalid` (an invalid branch name
included); 500 for `create_failed` (the branch could not be created on the project's remote;
nothing was recorded); 403 for `not_permitted` (only the operator side or an admin may record
one). The push runs as the server process, with its git credentials.

`POST /api/item/end` is the operation `archon item end` calls, and refuses the same way. The
body takes no `as`: the end records the [operator token](#operator-tokens)'s name, or the
signed-in user, or for an operator request with neither the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`, as a declared name). It refuses: 400 for
`project_ambiguous` and `input_invalid` (a blank reason included); 404 for `unknown_project` and `unknown_item`; 409 for
`item_active`, with `blocker` naming the first step, queued start, ask or wait on the item that
is active or waiting; 403 for `not_permitted` (only the operator side or an admin may end an
item).

`POST /api/link/record` and `POST /api/link/withdraw` are the operations `archon link record` and
`link withdraw` call, and refuse the same way: 404 for `unknown_project`, `unknown_link` and
`outside_project` (the link is from an item of another project than the one named); 409 for
`already_ended`; 400 for `project_ambiguous`, `self_link` (both keys name one item) and
`input_invalid` (a kind that is not one of the three included); 403 for `not_permitted` (only
the operator side or an admin may link, since a link reaches other items). The body takes no
`as`, as for rulings.

The `/api/hold/*` routes are the hold operations `archon hold list`, `hold set`, `hold allow` and
`hold withdraw` call, with the same results ([fields](/reference/cli/#hold)). `project` takes a project
id, a project name or a project key. Only the operator or an admin may set, allow or withdraw; anyone
may list. A hold is recorded as set by the caller's user id, or for the operator by `"api"`. A withdrawal
or an allow then drains the server's own trigger host, as `POST /api/capacity/set` does, so a
start it opened there starts at once: `stillHeld` is each waiting start it took a hold from that
another hold still keeps, `waitingHosts` each host with a start no hold keeps, `drainedHosts` the
host whose drain ran, `refusedStarts` each start that drain refused, which no later drain starts (its
`receiptId`, `bindingId` and reason, and `lines`, which name the command that starts it again),
`failures` a drain that failed, which leaves the write standing, and
`undrainedHosts` each waiting host the drain neither drained nor failed: its start waits for that
host's own drain. A failure's `error` gives the reasons behind it, redacted, as the CLI prints them.
A refusal answers `{ error, refusal: { code, message, ... } }`: 404 for
`unknown_project`; 403 for `not_permitted`; 409 for `allowed` (the scope is allowed through a
broader hold: withdraw the allow first), `held` (an allow on a scope held itself), `not_held` (an allow
on a scope no broader hold keeps) and `nothing_to_withdraw`; 400 for `project_ambiguous` (a name or
project key two projects share; `candidates` lists each `{ id, name }`) and `input_invalid` (an item key over 200 characters included). A caller whose
user record cannot be looked up gets 503.

Every POST route of these operator operations, the attention ones included, reads its body as a
JSON document, whatever the `content-type` header says, and answers 415 when it is not one, before
the operation runs. An absent body is no input, refused as `input_invalid`: an install-wide hold
write sends `{}`.

List and count responses add a `degraded` array when a paused row or a descendant needed
to project its attention item cannot be read:
`{ "type": "degraded", "reason": "run_unreadable", "runId": "<id>" }`.
`runId` identifies the unreadable paused row, or an affected readable paused parent when
its unreadable descendant is not paused. A parent blocked on an already-reported unreadable
paused descendant is omitted without an additional warning; absence does not mean its block cleared.
Readable runs and items remain available; counts cover readable matching items and may be incomplete.
Project-scoped responses omit each warning's `runId` because the unreadable row's project membership cannot be established.
Warnings survive project and label filters. Operator logs retain safe run IDs without stored origin contents.
Use the logged unreadable run ID to locate the stored data to repair; a warning may name its
readable parent instead. Read again after repair; warnings offer no run action and do not transition runs.
Healthy responses omit `degraded`.

Queue items include answerable pauses, `usage_limit` waits that continue automatically
when a provider usage limit resets or a rate limit's wait ends (its reported reset, else a backoff), `stalled` running runs whose open tool calls made no
progress, and `unreadable` pauses needing inspection. Branch on `kind` before acting:
only `ask` accepts answers. An `unreadable` item's `reason` says why: among them
`removed_approval_gate` (an older version paused it at an approval gate, interactive loop
gate, or old sub-run or write-back gate) and `wait_without_pause_id` (an older version
paused it at an event or attention wait recorded without a pause identity). Nothing
resumes, answers, labels or signals those two, and any ref on such a run, including one an
older version handed out, reads this item rather than `item_moved`; abandon the run. A `stalled` item names the node
(`run.node`), `quietSince` and the open `calls`; its run is running, so it is not in `runs`,
and its text is in `lines`. A `run_failed` item is a failed top-level run no stop shows,
one that only observes its item, one on no item or one that failed at launch (`failedIn`,
`failed`, `restart`, `item` when it has one, and `openRestart`,
`{ receiptId, status, runId, withdrawCommand? }`, while a restart of the run waits or runs
(`withdrawCommand` only while it waits); `restart` is `binding`
for a run on a pull request's head, which `archon workflow restart` cannot start again); its text is in `lines` too. `failed`, which a `stopped` item of a failed run
carries too, has the `error` and `resumeRefusal`: null when the run can be resumed, otherwise why not:
`files_retired` (retention removed its files), `source_unavailable` (its workflow source is gone or
could not be used), `no_checkout` (it failed before its checkout was prepared), `checkout_released`
(its worktree was removed or is being removed), `checkout_missing` (its working directory is not on
the host that answers), `budget_refused` (its run budget refuses more work), `max_iterations` (a
`loop_group` used up its rounds) or `child_limit` (a `workflow:` child from an installed pack used up
one of those two). A resume keeps these last three limits, so raise the limit in the
workflow and restart the run. `childLimits` lists each limit a `workflow:` child used up, or a child
of that child: `{ workflow, limit, checkout? }`, `limit` being `budget_refused` or `max_iterations`.
Raise it in that workflow before you resume or restart. A resume reads the workflow in `checkout`
when that is given, and a restart reads the project's. A refusal that clears by itself, such as a hold, is not among them. Outside answerers can submit an
answer through `/api/attention/answer` by the item's `ref`. An answer whose ref names a pause that is over, and a label write that names a stale occurrence, return `409`.

---

## Dashboard

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/dashboard/runs` | List enriched workflow runs for the dashboard. Each run omits the input payloads and `supplied_inputs`, as `/api/workflows/runs` does |
| GET | `/api/dashboard/conversations` | Active and queued conversation processing in this server process, with acquisition and enqueue times |

Query parameters include status filters, date ranges, and pagination: `limit` and `status` as for [`GET /api/workflows/runs`](#runs), and `offset`. Used by the Command Center UI.

`GET /api/dashboard/runs` rejects the entire result if a returned row or a status-count group
contains an unsupported persisted status. Counts cover the filtered set before the status
filter and pagination, so a bad row can fail the request even when it is outside the selected
status or page. The response is HTTP 500 (`Failed to list dashboard runs`), with no partial
list or counts. Server logs record `WorkflowStatusReadError` with the exact stored value and,
when the server can still find one, an offending run ID. The counts group by status without
reading a run, so the server looks up a run with the unsupported status only when it rejects.
If that lookup fails or the run was deleted in between, `workflowRunId` is `null`. The HTTP
error does not include those details.

Each run includes `active_nodes`, in the order the nodes became active, and `queued_nodes`: the active nodes whose provider attempt is waiting for a slot under that provider's concurrency cap (`{ node_id, provider }`, from the node's `provider_slot_wait` events). A queued node is in `active_nodes` too; it leaves `queued_nodes` when it takes a slot or ends. Completion,
failure, both skip events, and a resume's cache reset (`node_always_run_reset`, `node_prior_cache_invalidated`) remove a node;
`node_suspended` keeps it active; a scheduled retry (`node_retry_scheduled`) keeps it active through its backoff and into
the next attempt. A node in backoff holds no provider slot, so it is not in `queued_nodes`. Concurrent nodes remain separate entries. This state describes node lifecycle, not process-owner liveness.

Each run also includes `item_key`, the key of the item the run is on exactly as recorded, or
`null` for a run on none, and `item_title`, what that item is called, or `null` when nothing
has titled it (`archon item title-set` sets it). The key is opaque: nothing derives a title or
a link from it, and the title is served as it was recorded. A `workflow:` child run records no
item of its own, so both fields are `null` on it even though it works on its root run's item;
read them from the root run.

Each run of `GET /api/dashboard/runs` also includes `start_origin`, why a trigger binding
started it: `{ bindingId, cause, text }`, where `cause` is the cause its start receipt records
(a `StartCause`: the trigger that fired, or the run it followed), or `null` when that receipt
is gone, and `text` is the same wording `archon workflow runs` prints for the run. It is `null`
for a run no binding started, and is read for display only: the console shows its `text` where
the message would be when the run has none. The `runs` of
`GET /api/runs/attention` do not carry it.

A running or paused run carries `progress`; it is `null` for any other run, for the `runs` of
`GET /api/runs/attention`, and for a run whose node records could not be read. `progress.steps`
lists one entry per top-level node of the run's recorded graph, in authored order, with its
state, once it has started its start time, and its duration once it has ended. A started step
also carries the `provider`, `model`, `tier` and `effort` its latest start recorded, each only
when recorded: the configuration the run resolved then, not the current one. A `bash:`,
`script:` or `workflow:` step runs no model and carries none, and an agent step left to its
provider's default model carries no `model`. A started `bash:` or `script:` step carries
`command: true`; no other step does. `model` is the requested model, not the id the
provider reports back. `progress.last_observed_at` is the later of the run's heartbeat
(`last_activity_at`) and the time of its newest event. Only an agent node and a `loop:` node
record events while they run. Every other kind records nothing until it ends: a `bash:` or
`script:` node, a `workflow:` node waiting on its child run, a `wait:`
node, a `cancel:` node, an `include:` node with `fan_out:`, and a `loop_group:` container.
`progress.silent_by_design` is `true` while the run has running nodes and all of them, nested
ones included, are of those kinds. The Console does not raise its quiet warning for such a run
because the engine cannot observe these steps, not because the run is healthy: a hung command
looks the same as a long one. `progress.last_message` is the agent message chunk the run
stored last, with its node and time; it is usually a whole reply block, and the tail of one when the provider flushed the
block early. Its text is cut to 500 characters and marked `truncated` when longer.
`progress.branch` is the branch of the run's worktree or container environment and
`progress.base_branch` the base branch the run was dispatched with; each is `null` when the
run recorded none.

Process-owner liveness is `owner_observation`, which dashboard runs and the run in
`GET /api/workflows/runs/{runId}` carry. The server observes it per request, by the rule
`archon workflow wait` uses for `owner_lost`: `reachable` when the server executes the run
itself or an owner answers,
`unreachable` when the recorded owner is on the server's host and user and nothing answers,
and `unknown` when the server cannot observe the owner (another host or user, no recorded
owner, or no answer in time). It is observed for a running run, a pending sub-run, a paused run asked to stop and a paused parent
whose sub-run tree needs a process, and is `null` for any other run. For a parent paused on an
unfinished sub-run it describes that sub-run's process, not the parent's. It is never stored
and never changes `status`; how long a run has been quiet is not an input. The console shows
a run whose owner is `unreachable` or `unknown` as not live and offers Abandon for
`unreachable`.

The same payloads carry `stop_request` (`at`, `by`) while a run is stopping: it was asked to
stop and its executor has not recorded it `cancelled` yet. The run's `status` still reads
`running` or `paused`; its `attention` is `null`, and it takes no answer. It is `null` for any other run.

---

## Metrics

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/metrics` | Aggregate stored metric records as a `MetricsReport` |
| GET | `/api/metric-views` | The overview cards workflow packs declare, as `MetricViews` |

```bash
curl 'http://localhost:3090/api/metrics?name=factory.prs_merged&since=7d'
```

Query parameters, all optional: `since` (a duration such as `40m`, `24h`, `7d` or `2w`, or an ISO
date or time; default 30 days before `until`), `until` (an ISO date or time; default now),
`name`, `subject`, `codebaseId`, `compare` (an ISO date or time to split each
instrument's records at), `byModel` (a node id to split them by the model that ran it) and
`byDimension` (a dimension key to split them by the value each record carries for it).
The window is half-open. It returns the same `MetricsReport` `archon metrics --json`
prints: per name, its definition and one entry per instrument and `measured_by` with
`value`, `n`, `interval`, `cost`, `latest` and a daily `series`, a `compare` block when
`compare` is given without `byDimension`, a `by_model` block when `byModel` is, or a `by_dimension` block when
`byDimension` is (each of its groups with its own `compare` block when `compare` is also
given), plus `refused[]`. Returns **400** for a malformed window, `compare` or `byDimension`
key, an empty `byModel`, `byModel` with `compare` or `byDimension`, a `byModel` node none
of the window's existing producing runs ran, with the AI node ids they did run in the
error, and a `byDimension` key no record in the window carries, with the keys they carry. The node is not checked when no producing run still exists: a window
with no records returns an empty report, and records whose runs were all deleted are
`unattributed`.

`GET /api/metric-views` lists each pack's `.shared/metric-views.json` as `packs[]` (pack,
source, `names` and `cards`) and the declarations that could not be read or did not
validate as `errors[]`. With `codebaseId`, the codebase's project packs are included and its
config decides whether bundled packs are; an unknown `codebaseId` returns **404**.
See the [metrics guide](/guides/metrics/).

---

## Forge

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/forge/subjects` | What the project's forge says of some issues and of the changes runs delivered, as `ForgeSubjects` |

`GET /api/forge/subjects?codebaseId=` asks the forge of the project's registered remote through
Archon's forge seam, so the browser never calls it:

- `issue=` (repeatable): an issue number. Each answers `{ number, title, state, url, pending }`;
  the fields are null while the forge has not answered or could not. When it could not, a
  `reason` says why.
- `changeRun=` and `changeUrl=` (repeatable, paired by position): a run and the change URL it
  delivered. `branchRun=` (repeatable): a run that delivered a change but named no URL; the
  pull request is searched on the branches its item's runs recorded, newest first. Each answers
  `{ run, url, merged, mergedAt, number }`. A change its item recorded as merged (a land run,
  or `archon item merge-record`) is merged at the recorded time without asking the forge whether;
  the record answers a `changeUrl` only when its `change` is that URL exactly, so a merge
  recorded by hand as `#12` is asked of the forge like an unrecorded one.
  Otherwise the forge's `pr.view` answers: a `changeUrl` by number, for the pull request the
  run's forge operations recorded or else the one the forge resolves the URL to; a `branchRun`
  by head on the item's run branches. Either is looked up only in the repository the project's
  registered remote resolves to: a `changeUrl` of another repository answers `merged: "unknown"`
  with a `reason`, and the forge is never asked about it (resolving the URL uses no credential).
  A `reason` is set on any `unknown` answer. A `changeRun` or `branchRun` from another project
  than `codebaseId`, or a `branchRun` whose item recorded no branch and no merge, has no change
  and no entry.

Every URL and reason the route returns or keeps has credentials, secret values and URL queries
masked, so a change's `url` may differ from the `changeUrl` asked; match a change answer to its
request by `run`.

Answers are cached on the server, at most 5000 issues and 5000 changes, the oldest answer dropped
first, in memory and in a file under its home so a restarted server keeps them; a change URL's
answer is kept per project remote and change URL, by digest, so no remote or URL is stored: a
change that has not merged for 60 seconds, a merge for good, an issue for 6 hours, a stale answer
served while it refreshes. A first lookup still running after 4 seconds answers
`merged: "pending"` (a change) or `pending: true` (an issue) for that read only, so read again
shortly; a lookup that failed answers `unknown` (a change, cached 60 seconds) or null fields (an
issue, cached 10 minutes); the file keeps them with their time, so a restarted server shows them
at once and asks again in the background. A `changeRun` without its `changeUrl`, or a
number that is not a positive whole number, returns **400**; an unknown `codebaseId` returns
**404**.

---

## Plugins

What the console's Plugins page reads. Neither route changes anything: plugins are added, updated and removed with [`archon plugin`](/reference/cli/).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/plugins` | The installed plugins, those whose receipt cannot be used with why, and those the config runs from a command (without the command). `?updates=true` also asks GitHub what `archon plugin update` would install for each, as `archon plugin list --updates` does, which can take seconds |
| GET | `/api/plugins/marketplace` | The plugins [archon.diy](https://archon.diy/plugins/) lists, with whether each accepts this Archon version. `?search=` keeps those `archon plugin search` finds for the same words. 503 with the reason when the catalog cannot be read |

## Configuration

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/config` | Get read-only configuration (safe subset) |
| PATCH | `/api/config/assistants` | Update the default assistant and per-provider model defaults (per-field merge within a provider; a `null` field removes it); operator or admin only |
| PATCH | `/api/config/tiers` | Update model-tier presets (`small`/`medium`/`large`); operator or admin only |
| PATCH | `/api/config/aliases` | Update `@custom` model aliases (per-key merge; `null` unsets); operator or admin only |
| GET | `/api/providers` | List registered AI providers |
| GET | `/api/providers/{id}/models` | List the models a provider connection offers: `?scope=install` for the install's own login, `?scope=user` for the stored credentials the install spends (its defaults). Answers `models` (each with `id`, `label`, when reported `reasoningLevels`, and for a provider with reasoning control `effortLevels`, the levels it may be saved with), `not_connected`, `unsupported` or `failed` with a `reason`. The answer is kept for five minutes and shared with run start's effort check; `?fresh=true` asks the provider again. Can start the provider process |
| POST | `/api/providers/{id}/credential-check` | Run an agent's own login check (can start the provider process) |

`GET /api/config` returns the safe config subset, now including the configured `tiers`, the built-in `tierDefaults` for the current default provider (what an unset tier resolves to), and the configured `aliases`.

The `PATCH` routes write the install's model config to `~/.archon/config.yaml`, for everyone's runs, so they follow the rule of the [AI Provider Credentials](#ai-provider-credentials) routes below: a non-admin user gets `403`, and a caller without an identity on an install that distinct users reach gets `401`. An install without distinct users needs no identity. A user changes their own models with the [per-user preferences](#per-user-ai-preferences). In `/api/openapi.json`, `x-archon-who-may-use` says who may use each writing route that is not an operator operation.

A `PATCH` whose resulting config would be invalid is refused with `400` and nothing is written. The `error` field names the refused key, for example `Invalid assistants config: 'assistants.codex.modelReasoningEffort': ...`. This includes an invalid value already in the file that the patch leaves in place: fix that key (in the same request or by editing the file) before other changes save.

```bash
# Read current config (includes `tiers` + `tierDefaults`)
curl http://localhost:3090/api/config

# Set the default assistant
curl -X PATCH http://localhost:3090/api/config/assistants \
  -H "Content-Type: application/json" \
  -d '{"assistant": "claude"}'

# Or update per-provider model defaults
curl -X PATCH http://localhost:3090/api/config/assistants \
  -H "Content-Type: application/json" \
  -d '{"assistants": {"claude": {"model": "opus"}}}'

# Set a model tier (a `null` tier value unsets it, falling back to the built-in default)
curl -X PATCH http://localhost:3090/api/config/tiers \
  -H "Content-Type: application/json" \
  -d '{"tiers": {"large": {"provider": "claude", "model": "opus"}}}'

# Set a @custom alias (a `null` value unsets it)
curl -X PATCH http://localhost:3090/api/config/aliases \
  -H "Content-Type: application/json" \
  -d '{"aliases": {"@fast": {"provider": "claude", "model": "haiku"}}}'
```

---

## Per-User AI Preferences

Each user can store **personal** tiers, `@custom` aliases and a default assistant, applied to runs and chats *they* start. Personal tiers and aliases override the install config. The personal default covers chat and, for `claude` and `codex`, the tiers nobody has set, unless the run's `--config` sets an assistant; a workflow node uses the install or repo default when it, its workflow and the run's config give no provider. These routes require a resolved web identity (a Better Auth session, or the header that `ARCHON_WEB_AUTH_HEADER` names) but **no** `TOKEN_ENCRYPTION_KEY` — model names aren't secrets. Without an identity they return `401`, and model resolution stays config-only (solo installs are unchanged). A run or chat that needs preferences that cannot be read or are not valid is refused, not run on the install config; see [`ai`](/reference/cli/#ai).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/auth/me/ai-prefs` | The current user's stored prefs (raw layer, not merged), and `problems` when any cannot be used |
| PATCH | `/api/auth/me/ai-prefs/tiers` | Update personal tier presets (per-key merge; `null` unsets) |
| PATCH | `/api/auth/me/ai-prefs/aliases` | Update personal `@custom` aliases (per-key merge; `null` unsets) |
| PATCH | `/api/auth/me/ai-prefs/default` | Set (or clear with `null`) the personal default assistant + default chat model (`{ provider, model? }` — written atomically; an omitted `model` clears any pin, and `model` without a `provider` is rejected) |

```bash
# Point YOUR `large` tier at opus without touching the install config. Send the cookie of your web login.
curl -X PATCH http://localhost:3090/api/auth/me/ai-prefs/tiers \
  -H "Cookie: $ARCHON_SESSION_COOKIE" \
  -H "Content-Type: application/json" \
  -d '{"tiers": {"large": {"provider": "claude", "model": "opus"}}}'
```

`problems` lists each stored preference a run would be refused for, such as a tier whose provider is not installed. Each has a `part` (`tiers`, `aliases` or `default`), the sentence `archon doctor` prints as `problem`, and a `name` when one tier or alias is at fault. Setting the named entry or the default to an installed provider, or removing it, clears the problem. Without a `name`, any write to that part clears it and removes the entries that are not valid. Only the GET returns the field, and it is absent when everything can be used. AI Settings shows the same list.

All writes validate the provider (registered), effort (provider vocabulary), and alias names (`@` followed by a name, not a reserved tier keyword; `@` alone is refused, except that `"@": null` unsets one saved before that rule, here and on `PATCH /api/config/aliases`), and return the updated prefs. The console exposes the same scopes as the **"This install / Just me"** toggle on AI Settings; the CLI as `archon ai … --scope user`.

A write to tiers or aliases also removes stored entries of that kind that cannot be read as a provider and model. The response then has a `dropped` field:

- `{ "kind": "entries", "names": ["@old"] }` names the removed entries, never their values. Entries the request itself sets or unsets are not listed.
- `{ "kind": "all" }` means the stored tiers or aliases were not a JSON object, so all of them were removed.

The field is absent when nothing was removed.

```json
{
  "aliases": { "@keep": { "provider": "claude", "model": "haiku" } },
  "dropped": { "kind": "entries", "names": ["@old"] }
}
```

---

## AI Provider Credentials

The install stores named AI credentials, several per vendor, and spends one per vendor: a project's default, else the install's (see [Which credential a run spends](/getting-started/credentials/#which-credential-a-run-spends)). Storing and removing a credential, and setting a default, are open only to the operator or an admin: a non-admin user gets `403`, and a caller without an identity on an install that distinct users reach (Better Auth or `ARCHON_WEB_AUTH_HEADER`) gets `401`. The encryption key is auto-provisioned on every install; `TOKEN_ENCRYPTION_KEY` is an optional override for managed deployments.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/auth/providers` | The connectable vendors and each agent's credential state |
| PUT | `/api/auth/providers/{provider}/{name}` | Store an API key under a name |
| DELETE | `/api/auth/providers/{provider}/{name}` | Remove a stored credential |
| POST | `/api/auth/providers/{provider}/oauth/start` | Begin a subscription (OAuth) login, stored under the body's `name` |
| POST | `/api/auth/providers/{provider}/oauth/poll` | Poll a subscription login session |
| POST | `/api/credential/use` | Set or clear the install's or a project's default for a vendor (operator operation `credentialUse`, as `archon credential use`) |
| GET | `/api/credential/list` | The stored credentials and every default (operator operation `credentialList`, as `archon credential list`) |

Credentials are encrypted at rest; **no endpoint ever returns a secret value** -- responses carry only vendor, name and kind.

### Credential catalog

```bash
curl http://localhost:3090/api/auth/providers
```

Returns `{ available, subscriptionAvailable, agents }`:
- `available` -- every **vendor** id you can store an API key for (`anthropic`, `openai`, `github-copilot`, plus the Pi backends). Legacy `claude`/`codex`/`copilot` ids are accepted on writes and normalized.
- `subscriptionAvailable` -- the subset that supports subscription (OAuth) login: **`anthropic`**, **`openai`**, and **`github-copilot`**. (The ChatGPT/Codex subscription runs an Archon-owned PKCE flow -- see [#1924](https://github.com/coleam00/Archon/issues/1924).)
- `agents` -- the agent -> credential matrix: per registered agent `{ id, displayName, catalog: 'static', readiness: 'ready'|'not_checked', credentials: [{ vendor, displayName, kinds, connected, connectionConsumed, subscriptionAvailable, installEnv, ambientConfigured?, usable }] }`, or `{ id, displayName, catalog: 'dynamic', credentials: [] }`. `connected` is the kind of the stored credential the install spends for the vendor (its default), or null. `connectionConsumed` says whether the agent uses that kind (a stored `anthropic` subscription is consumed by Claude Code, not Pi). `usable` is true for a consumed credential, install env, or detected ambient chain. `readiness` is `ready` when any credential is `usable`, and `not_checked` otherwise: Archon sees no credential, and the agent's own login (`claude /login`, `codex login`) was not checked. This endpoint never runs that check; `POST /api/providers/{id}/credential-check` does, and returns the provider's answer (`usable`, `not_connected`, `unusable`, `check_failed` or `not_checked`, never a credential value). `installEnv` counts only the env vars that agent reads; `installEnv`/`ambientConfigured` report server-side detection. An agent with `catalog:'dynamic'` resolves its own credentials, lists none here and has no `readiness`.

### Store an API key

```bash
curl -X PUT http://localhost:3090/api/auth/providers/openrouter/work \
  -H "Content-Type: application/json" \
  -d '{"apiKey": "sk-..."}'
```

Returns `{ success, vendor, name, kind: "api_key" }`. Storing under a name already used replaces that credential. An unknown provider, a name that is not 1 to 64 lowercase letters, digits, `-` or `_`, or a blank key returns `400`.

### Remove a credential

```bash
curl -X DELETE http://localhost:3090/api/auth/providers/openrouter/work
```

Returns `{ success }`: whether a credential was removed. A default that names it stays, so the runs it covers refuse rather than spend another credential.

### Subscription Login (OAuth)

Subscription login is a two-step `start` -> `poll` flow held server-side; only the caller who started it may poll it. `start` returns a `mode`:
- `manual` (`anthropic`, Claude Pro/Max; `openai`) -- show the returned `url`; the user authorizes in a browser and pastes the resulting code back via `poll`.
- `device` (`github-copilot`) -- show `userCode` + `verificationUri`; `poll` until connected.

```bash
# 1. Start a login session, stored as `personal` when it completes
curl -X POST http://localhost:3090/api/auth/providers/anthropic/oauth/start \
  -H "Content-Type: application/json" \
  -d '{"name": "personal"}'
# {"sessionId":"...","mode":"manual","url":"https://...","expiresIn":600}

# 2. Poll (pass the pasted `code` once, for manual flows)
curl -X POST http://localhost:3090/api/auth/providers/anthropic/oauth/poll \
  -H "Content-Type: application/json" \
  -d '{"sessionId": "...", "code": "the-pasted-code"}'
# {"status":"connected"}
```

`poll` returns `{ status: "pending" | "connected" | "error", detail? }`. A provider that does not support subscription login, or a name that is not valid, returns `400` on `start`.

### Defaults

```bash
curl -X POST http://localhost:3090/api/credential/use \
  -H "Content-Type: application/json" \
  -d '{"vendor": "anthropic", "name": "client", "project": "client-repo"}'
curl http://localhost:3090/api/credential/list
```

`use` takes `{ vendor, name?, project?, clear? }` (exactly one of `name` and `clear`) and returns `{ vendor, projectKey, default, previous }`; `list` returns `{ credentials: [{ vendor, name, kind }], defaults: [{ vendor, projectKey, projectName, name, setBy, setAt, missing }] }`. Refusals are those of [`archon credential`](/reference/cli/#credential).

The CLI equivalent of this whole surface is [`archon ai`](/reference/cli/#ai) and [`archon credential`](/reference/cli/#credential). For the end-to-end setup walkthrough, see [Named credentials and AI Settings](/getting-started/credentials/#named-credentials-and-ai-settings).

---

## Web push

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/web-push/key` | Get the browser push VAPID public key |
| POST | `/api/web-push/subscriptions` | Subscribe this browser to push notifications for the current user |
| DELETE | `/api/web-push/subscriptions` | Remove a browser push subscription by endpoint for the current user |

Subscription writes require a resolved Web identity, including on solo installs.

---

## Operator tokens

An operator token names who an HTTP or MCP request comes from: an operator's agent, a
connector client, a script. Send it on every request as

```
Authorization: Bearer archon_op_…
```

The request then acts as the operator, and every write it makes (an item end, a ruling, a link,
an answer) records the token's name as `by: { declared: "<name>" }`, as `--as <name>` does on
the CLI, with `byProof: "token"` beside it where `--as` records `byProof: "declared"`. No body
takes an `as` of its own. An `Authorization` value that is not an operator token is not read on
`/api` (an [OAuth access token](#mcp) counts only on `/mcp`), so a proxy's own credential can sit
beside it on another header.

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/operator-token/create` | Create a token named `{ name }` (1 to 64 characters on one line; names may repeat, so a token can be rotated). 200 with `{ token: { id, name, createdAt, token } }`: the token itself is in this answer only, and Archon keeps only its SHA-256 hash |
| GET | `/api/operator-token/list` | List the live tokens as `{ tokens: [{ id, name, createdAt }] }`, never the tokens themselves |
| POST | `/api/operator-token/revoke` | Revoke the token `{ id }` names. 200 with `{ id }`; the token's next request is refused |
| GET | `/api/operator/whoami` | Who the caller acts as: 200 with `{ by, byProof, role, mayAdmin, person? }`. `by` is the name or user id every write it makes records (`{ declared: "<name>" }` for a token, `{ userId }` for a signed-in user); `byProof` is how that name was established as those writes record it (`token`, `declared`, or `null` for a user); `role` is `operator` for a token, a signed-in user's `admin` or `member`, which decides the operations it may use. Each is `null` when the request identifies nobody. `mayAdmin` is whether the caller may use what is for the operator or an admin only. `person` is only there for a signed-in user: `{ name, email }` from their own user row, either `null` when Archon does not know it. Anyone may call it |

These are the operations `archon operator token create`, `list` and `revoke` call, and only the
operator or an admin may call them. A refusal answers `{ error, refusal: { code, message } }`:
403 for `not_permitted`; 404 for `unknown_token` (no live token has the id); 400 for
`input_invalid`. Chat and MCP do not offer `operatorTokenCreate`: the token would stay in a
model's transcript.

A request with an unknown or revoked token is refused with **401** and
`WWW-Authenticate: Bearer error="invalid_token"` before any route runs, on every install.
**503** means the token could not be looked up.

Without a token, nothing changes: on an install without web login every request acts as the
operator, and an item fact it writes records the install operator by the rule a run start
uses; with web login a request names the signed-in user. On an install
with web login (and `ARCHON_WEB_AUTH_REQUIRED` not `false`), a token passes the API gate only
on the operator operations (every `/api/<resource>/<action>` route the
[operator permissions table](/reference/security/#who-may-use-which-command) lists),
`/api/runs/attention`, `/api/runs/attention/stream`, `/mcp` and the skill archive under it. Every other route, including
conversations, messages and credentials, answers 401 to a token: sign in for those. See
[Security](/reference/security/#operator-tokens) for what a token lets its holder do.

### OAuth grants

A grant is what a hosted client's [OAuth sign-in](/guides/mcp-connector/#who-the-agent-acts-as)
leaves: a person, a client, and the consent and tokens between them. Only the operator or an
admin may list or revoke grants.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/oauth-grant/list` | List the grants as `{ grants: [{ userId, userName, clientId, clientName, scopes, createdAt, lastIssuedAt }] }`: `userId` is the Better Auth user id, `lastIssuedAt` when the newest live token was issued (`null` with only a consent). Never a token |
| POST | `/api/oauth-grant/revoke` | Revoke the grant `{ clientId, userId }` names. 200 with `{ clientId, userId }`; its access and refresh tokens are refused on their next use |

These are the operations `archon operator oauth-grant list` and `revoke` call. A refusal
answers `{ error, refusal: { code, message } }`: 403 for `not_permitted`; 404 for
`unknown_grant` (the client holds no grant for the user); 400 for `input_invalid`. A client
revokes its own token at the RFC 7009 endpoint (`/api/auth/oauth2/revoke`, advertised as
`revocation_endpoint`); see [Security](/guides/mcp-connector/#who-the-agent-acts-as).

### MCP

| Method | Path | Description |
|--------|------|-------------|
| POST | `/mcp` | The MCP server (Streamable HTTP, protocol revision 2026-07-28, stateless, with a fallback for clients that send `initialize`): the `attention_*` tools, `whoami`, `operate_read`, `operate_write` and the `archon-attention` skill |
| GET | `/mcp/skills/archon-attention.tar.gz` | The `archon-attention` skill as a gzipped tar of the `archon-attention/` folder, the same files `/mcp` serves, for [clients that load skills from files](/guides/mcp-connector/) |

`/mcp` and the archive take an operator token, on every install, or an OAuth access token
(`Authorization: Bearer archon_at_…`) on an install that offers
[OAuth sign-in](/guides/mcp-connector/#who-the-agent-acts-as). An OAuth
token acts as the person who signed in and granted it, with their role; it must be for
`<ARCHON_PUBLIC_URL>/mcp`. Each tool needs the scope its operations call for: `operator:read`
for one that changes nothing, `operator:write` for the rest (`operator:write` also covers reads).
A call that needs a scope the token lacks gets **403** with
`WWW-Authenticate: Bearer error="insufficient_scope"` naming the scope and the
`resource_metadata`, and a JSON-RPC tool result (`isError: true`) whose
`_meta["mcp/www_authenticate"]` holds the same challenge. An operator token may call every tool.
A request without a token, including a signed-in or proxy-identified user's, is refused with
**401**: with OAuth sign-in on, its `WWW-Authenticate` names the protected-resource metadata
(`resource_metadata`) and the `operator:read` scope; otherwise it is `Bearer`. An unknown,
revoked or expired token, or an OAuth token for another resource or with neither operator scope,
gets `WWW-Authenticate: Bearer error="invalid_token"`.
`operate_read` runs every operator operation that changes nothing, and `operate_write` every
other one, except `operatorTokenCreate` and the operations with a tool of their own (the
attention tools and `whoami`). `attention_wait` waits at most 30 seconds, its default. Neither
route is in
the OpenAPI document. [Work attention from an MCP client](/guides/mcp-connector/) says how to
connect Claude Code, Codex and claude.ai.

---

## Backups

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/backup/create` | Back up the install, while it runs, into a new directory under `to`, from `{ to, insideHome? }`. `to` is an absolute path on the server's machine. 200 with `{ path, takenAt, database: { quickCheck: "ok", bytes }, files: [{ name, secret, bytes }], unclassified, notHeld }`, the result `archon home backup --json` prints ([what a backup holds](/getting-started/backup-and-restore/#back-up)); a refusal otherwise, as below |
| GET | `/api/backup/list` | List the backups in the directory the `from` query parameter names (an absolute path on the server's machine), read from their manifests. 200 with `{ backups, unreadable }`, as `archon home backups --json` prints them; a refusal otherwise, as below |
| POST | `/api/backup/restore` | Restore the install from the backup `{ backup }` names (an absolute path on the server's machine). The server holds the store open, so this always refuses with 409, naming the server (`server_running`, with its `pid` and `port`) or, when its record is missing, what its store records (`install_held`, `runs_live`) or else the open connection (`store_in_use`), read through the server's own connection, which stays open; a backup that does not read is refused first, as below. Restore with `archon home restore` once the server is stopped |
| POST | `/api/backup/compact` | Compact the SQLite store. The server holds the store open, so this always refuses with 409, as restore does: `server_running`, or what its store records (`install_held`, `runs_live`), or the open connection (`store_in_use`); on PostgreSQL or the file store `store_not_compactable` comes first. Compact with `archon home compact` once the server is stopped |

These are the operations `archon home backup`, `archon home backups`, `archon home restore` and
`archon home compact` call, and only the operator or an admin may call them, since a backup holds the install's secrets. A refusal answers
`{ error, refusal: { code, message, ... } }`, with the same `refusal` the CLI prints: 403 for
`not_permitted`; 409 for `store_not_copyable` (PostgreSQL or the file store; `store` says which)
and `store_absent`; 500 with a refusal for `copy_failed` (`verdict` holds what `quick_check` found,
when it ran; a `500` without `refusal` is a failure of Archon's own); 404 for `destination_missing`; 400 for `destination_inside_home` and `input_invalid` (a relative path among them).
Restore adds 404 for `backup_missing`, 400 for `backup_unreadable`, and 409 for `backup_incomplete`,
`server_running`, `waker_may_run`, `install_held`, `runs_live`, `store_in_use` and `store_unreadable`;
[`home restore`](/reference/cli/#home-restore) says what each means.
Compact answers 409 for the restore codes it shares (`server_running` through `store_unreadable`), for
`store_absent`, and for `store_not_compactable` (PostgreSQL or the file store; `store` says which) and
`disk_insufficient` (`freeBytes`, `neededBytes`); [`home compact`](/reference/cli/#home-compact) says what each means.

---

## Database

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/database/recreate-tables` | Recreate the engine tables the PostgreSQL database has lost, empty. 200 with `{ recreated, message }`, the result [`archon home recreate-tables --json`](/reference/cli/#home-recreate-tables) prints; the lost rows come back only from a backup. Only the operator or an admin may call it (403 `not_permitted`). 409 `store_not_postgresql` when the install does not use PostgreSQL |

---

## System

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/update-check` | Check for available updates (binary builds only) |

Returns `{ updateAvailable, currentVersion, latestVersion, releaseUrl }`. For non-binary (source) builds, always returns `updateAvailable: false` without making external requests.

---

## SSE Streaming

| Path | Description |
|------|-------------|
| `/api/stream/{conversationId}` | Real-time events for a conversation |
| `/api/stream/__dashboard__` | Multiplexed workflow events across all conversations |

These are Server-Sent Events (SSE) endpoints -- connect with `EventSource` in a browser or any SSE client.

```bash
# Listen to a conversation stream
curl -N http://localhost:3090/api/stream/your-conversation-id
```

Events are JSON-encoded with a `type` field.

---

## Common Patterns

### Create a Conversation and Send a Message

```bash
# 1. Create a conversation
CONV_ID=$(curl -s -X POST http://localhost:3090/api/conversations \
  -H "Content-Type: application/json" \
  -d '{}' | jq -r '.conversationId')

# 2. Send a message
curl -X POST http://localhost:3090/api/conversations/$CONV_ID/message \
  -H "Content-Type: application/json" \
  -d '{"message": "/status"}'

# 3. Poll for messages
curl http://localhost:3090/api/conversations/$CONV_ID/messages
```

### Run a Workflow via the API

```bash
# 1. Start the workflow; the response carries the run's id, or why it did not start
RUN_ID=$(curl -s -X POST http://localhost:3090/api/run/start \
  -H "Content-Type: application/json" \
  -d '{"workflow": "investigate", "project": "your-project",
       "message": "Why does login fail after a password reset?"}' | jq -r '.runId')

# 2. Read the run and its events
curl http://localhost:3090/api/workflows/runs/$RUN_ID
```
