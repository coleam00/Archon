---
title: Workflow language
description: Every workflow field, node type and engine behavior an Archon workflow YAML file can declare.
category: reference
area: workflows
audience: [user]
status: current
sidebar:
  order: 4
---

This page describes the workflow YAML language: the fields a workflow and its nodes declare, and what the engine does with them. To build a workflow step by step, start with [Build your first workflow](/getting-started/first-workflow/). Commands, the markdown files a `command:` node loads, are described in [Authoring commands](/guides/authoring-commands/).

A workflow is a YAML file that declares a graph of nodes. Each node runs an agent, a command file, a shell or script step, a loop, a pause, or another workflow. Nodes declare what they depend on; nodes without a dependency between them run in parallel.

```yaml
name: fix-issue
description: Investigate an issue, then fix it in a fresh session

nodes:
  - id: investigate
    command: investigate-issue

  - id: implement
    command: implement-issue
    depends_on: [investigate]
    context: fresh
```

The bundled [`sdlc-reference` pack](https://github.com/coleam00/Archon/tree/dev/.archon/workflows/sdlc-reference) is a working example written to be read. To start from it, copy the whole pack folder: its workflows share files in `.shared/`. A same-named workflow in your `.archon/workflows/` overrides the bundled one.

## File Location

Workflows live in `.archon/workflows/` relative to the working directory:

```
.archon/
├── workflows/
│   └── my-pack/                 # Author-chosen pack name
│       ├── .shared/
│       │   ├── commands/
│       │   │   └── review.md
│       │   └── schemas/
│       │       └── review-result.yaml
│       └── release/             # Author-chosen workflow folder
│           ├── release.yaml
│           ├── commands/
│           │   └── prepare.md
│           └── scripts/
│               └── publish.ts
```

The two directories form the package boundary: `.archon/workflows/<pack>/<workflow>/`. A packaged workflow contains exactly one YAML definition. A pack may group its workflow folders one folder deep, such as `<pack>/flows/<workflow>/` and `<pack>/steps/<workflow>/`, by listing the group folders in a top-level `groups:` list of its [`.pack/pack.yaml`](#pack-settings) (`groups: [flows, steps]`). Each folder of a listed group that holds YAML is a workflow folder, whatever its file is named. A folder the pack does not list is never read deeper, so a pack's `tests/cases/x.yaml` stays data. A listed group that is missing, or that holds YAML of its own, is reported as a load error, and YAML in a group's folder that is not a workflow fails to load as one. Grouping only organizes files. A workflow keeps its `name:`, `include:` still finds it by that name, and its own `commands/` and `scripts/`, the pack's `.shared/`, and `$PACK_DIR` work as they do at the pack root. A `command:` or `loop.command:` first resolves from the workflow's own `commands/` directory, then from the pack's flat `.shared/commands/` directory if the workflow's file is absent. Only absence falls through: an own file that is empty, unreadable, a directory or a dangling link is an error at its own path. Named scripts resolve from the workflow's own `scripts/` directory, then from the pack's [shared scripts](/guides/script-nodes/#share-a-script-between-workflows-of-a-pack) in `.shared/scripts/`. Neither lookup reaches another pack or scope, and a shared command or schema whose real path is outside the pack, through a symlink, is refused. Included workflows retain their own resource folder, so two workflows may reuse names such as `review.md` without collisions.

Scripts from different workflows in one pack can import modules from `<pack>/.shared/`. That directory is reserved for modules, `.md` documents, the pack's `metric-views.json` and [`item-metrics.json`](/guides/metrics/#item-metrics-a-pack-declares), its shared scripts in `.shared/scripts/`, its shared commands in `.shared/commands/` and its named output schemas in `.shared/schemas/`; it holds no workflow definitions. A node reads a document the pack ships through [`$PACK_DIR`](/reference/variables/#pack_dir-the-workflows-own-pack), for example `$PACK_DIR/.shared/policy/triage.md`. Bun and Python use the same pack-relative layout in source checkouts and binary builds. See [Share code within a pack](/guides/script-nodes/#share-code-within-a-pack) for import examples.

The same tree works under `~/.archon/workflows/` for home-scoped workflows. Projects and packs both allow one group folder. A project groups implicitly, since its workflows folder holds nothing but workflows; a pack declares its groups, since a pack root also holds whatever else its repository carries, such as tests and docs. A flat `.archon/workflows/foo.yaml` or grouped `.archon/workflows/triage/foo.yaml` is a workflow without a pack, and resolves commands and scripts from the shared `.archon/commands/` and `.archon/scripts/`.

> **Global workflows:** For workflows that apply to every project, place them in `~/.archon/workflows/`. Global workflows are overridden by same-named repo workflows. See [Global Workflows](/guides/global-workflows/).

> **CLI vs Server:** The CLI reads workflow files from wherever you run it, including uncommitted changes. The server uses the registered project's saved checkout path, which can be your local checkout or a subdirectory of it. A new webhook registration creates a managed clone at `~/.archon/workspaces/owner/repo/source/`, or at a suffixed path such as `owner/repo-2/source/` when that project name is taken; changes made in another checkout must be committed and pushed for that clone to receive them when it syncs. Existing-registration webhook readiness does not sync your local checkout. Worktree runs use files in their worktree.

## Workflow fields

| Field | Description |
|-------|-------------|
| `name` | Required. The name you run the workflow by, in the CLI and over the HTTP API. It is one name, or one folder and a name joined by `/` (`review`, `triage/review`); no part may be empty, start with `.`, or contain `..` or `\`. A workflow whose name breaks this rule does not load: it is reported as a load error. An installed pack's workflow is run as `owner/pack:<entrypoint>`, so the rule does not apply to its `name:`. |
| `description` | Required. Shown by `archon workflow list` and read by the chat assistant when it picks a workflow, so say what the workflow does, when to use it and when not to. |
| `nodes` | Required. The node list; see [Node fields](#node-fields). |
| `provider`, `model` | Default provider and model for AI nodes. See [Model configuration](#model-configuration). |
| `effort`, `fallbackModel`, `betas`, `sandbox` | Defaults for the matching node options. See [Provider options](#claude-sdk-advanced-options). |
| `webSearchMode` | Codex web search: `disabled`, `cached` or `live`. Workflow level only. See [Codex options](#codex-specific-options). |
| `worktree.enabled` | `false` always runs in the live checkout, and `--branch` or `--from` is an error. `true` always uses a worktree, and `--no-worktree` is an error. Omit it to let the caller decide; the default is a worktree. |
| `container` | `enabled` and `write_back` (`approve` or `auto`) for container runs of folder projects. |
| `mutates_checkout` | `false` asserts that runs of this workflow never write to their checkout, so the engine skips the checkout rule and several runs can share one checkout. Default `true`. A run that does change its checkout must [end on its own branch](/guides/worktrees/#a-run-ends-on-its-own-branch) or it fails with `checkout_off_branch`. See [Running sub-runs side by side](#running-sub-runs-side-by-side). |
| `resource` | The resource every run of this workflow holds a slot on, however it starts, including a binding start: `resource: build`, or `resource: { name: build, capacity: 3 }` to set the capacity its hand starts declare, and its binding starts when the binding sets none (omitted, they declare none and the slot keeps its recorded capacity, 1 for a new slot). A start queues while the resource is full; `archon workflow run --no-queue` refuses instead. A start also waits while another run holds its checkout, even with a slot free; a workflow that declares `mutates_checkout: false` waits only for a run of the same resource there that does not declare it. An included workflow, and a `workflow:` sub-run whose ancestor holds the same resource, share the parent's slot. See [Workflows that declare a resource](/guides/workflow-triggers/#workflows-that-declare-a-resource). |
| `budget` | Ceiling on the run's total work and spend. See [Run budgets](#run-budgets). |
| `persist_sessions` | Default for every AI node's `persist_session`. See [Persistent sessions](#persistent-sessions-across-re-runs). |
| `requires` | `[github]` refuses the run before any work unless the triggering user has connected a GitHub identity. Enforced only when per-user GitHub is enabled (GitHub App mode with `TOKEN_ENCRYPTION_KEY`). `github` is the only value. |
| `inputs`, `returns` | The workflow's signature, including the outcome a run completes with (`returns: { node, outcome }`), the outcomes that finish the run's item (`returns.ends`) inputs filled from an earlier run's result (`result_of`) and from the item's earlier runs (`history_of`). See [Workflow signature](#workflow-signature-inputs-returns-and-inputs). |
| `observes` | `true` declares that the workflow's runs act on an item without being steps of it: an advice stage, a shadow judgment, a drain, a check after a merge. An observing run never stops, ends or moves its item. The stop and end rules read past it to the item's last step, so a stopped item stays listed while it runs and after it completes or fails, and an ended item stays ended. An observing run that fails is listed in attention as [`run_failed`](/getting-started/operate/), apart from the item. It can still leave asks and waits on the item. It cannot be combined with `returns.ends`. Default `false`. See [`returns.ends`](#workflow-signature-inputs-returns-and-inputs). |
| `tags` | Free-form labels carried on the parsed workflow. The engine gives them no meaning. |
| `deprecated` | `{ message }` announces removal at every run start. See [Deprecating a workflow](#deprecating-a-workflow). |
| `display` | What a person reads about the workflow, served by the pack graph (`GET /api/packs/{pack}/graph`, `archon pack graph`) and never read by the executor. `label` (required, up to 80 characters), `short` (up to 24), `blurb` (up to 300) and `story` (one sentence of up to 160, or `{ withChange, withoutChange }`, for a run whose outcome tells none). `outcomes` gives each value of the declared outcome (`returns.outcome`) an optional `label` and `story`. An ask option's words are its `label` in `returns.options`, not here. `phases` tells the workflow as numbered phases of cards (`{ title, text, icon, kind, covers }`, `covers` naming the steps by the ids their runs record). `marks` (`{ node, outcome, means }`), `results` (a name to a JSON pointer into the workflow's result) and `replaces` (a retired workflow whose runs a reader counts as this one's, with its own `loops`, `marks` and `results`) tell a reader how to read the workflow's runs. `icon`, `kind` and the names are slugs a reader gives its own meaning; `means` is `returns` (the run sent its item back) or `approves` (it passed it on). Words never stop a run: an unknown key is ignored, a malformed field is dropped, a missing or malformed `label` drops the whole block, and a field naming an outcome the workflow cannot end with or a step it does not have is dropped, each with a load warning; the workflow still loads and runs. `archon validate` warns on an in-flow stage of a pack, one of its steps, outcome values or asks-settled options with no words, and refuses a mark whose `means` is neither `returns` nor `approves` (in `marks` or a `replaces` entry's), a `results` pointer that does not reach a property the returns node's `output_format` declares, a `replaces` naming a workflow the pack still has, and a retired workflow that one stage or two name twice. |

Some fields are retired. Workflow-level `interactive:` fails to load; it had no effect since 0.12.0, and the pause it named is an [attention wait](#attention-waits). The old sequential `steps:` format fails to load, and so do workflow-level `modelReasoningEffort:` and `thinking:` on a workflow, node, tier or alias, with an error pointing at `effort:`. Workflow-level `evidence_policy:` also fails to load: it only checked that a file named `evidence.json` existed, so use a `bash:` or `script:` node that exits non-zero when a check must fail the run.

### Execution order

A node without `depends_on` starts in the first layer. A node starts when every node it depends on has settled and its `trigger_rule` and `when:` allow it. Nodes in the same layer run concurrently, with two exceptions: a [loop body settles ordinary work before interactions](/guides/loop-nodes/#how-it-works), and a layer that mixes checkout-guarded nodes with other nodes runs one node at a time (see `mutates_checkout` below). A skipped node passes its skipped state to the nodes that depend on it.

## Node Fields

**Node types**: exactly one required per node (mutually exclusive):

| Field | Type | Description |
|-------|------|-------------|
| `command` | string | Command name. Packaged workflows resolve it from their own `commands/`, then the pack's `.shared/commands/` when their own file is absent; legacy workflows use shared repo → home → bundled lookup. A command file that is empty or only whitespace fails the workflow when it loads: `Node '<id>' field 'command': Command file is empty: <file>`, or `field 'loop.command'` for a loop. A command inside an included block is reported on its flattened node id, such as `inc__plan`. One inside a loop group or a fanned-out block is reported on its path from the top level, with ids joined by `/`, such as `a__fan/fan__ask`. `archon validate` reports `Command file is empty: <file>` on that node and field. A run admitted before the file was emptied fails at that node instead. Optional `with:` binds upstream values by name into the file's `$INPUTS.<name>` surface. See [Binding values into command and script nodes](#binding-values-into-command-and-script-nodes) |
| `prompt` | string | Inline prompt string |
| `bash` | string | Shell script (no AI). Stdout captured as `$nodeId.output`; successful stdout is also stored in `node_completed.data.node_output` as an audit preview capped at 32 KiB (UTF-8 bytes). Optional `timeout` (ms; without one the node runs until it exits); `on_timeout: skip` makes a timeout skipped instead of failed |
| `script` | string | TypeScript/JavaScript (via `bun`) or Python (via `uv`): inline code or named reference. Packaged workflows resolve named scripts from their own `scripts/`, then the pack's `.shared/scripts/`; legacy workflows use shared script directories. Stdout captured as `$nodeId.output`. Requires `runtime: bun` or `runtime: uv`; for a named script the runtime must be the one its file's extension implies (`.ts`/`.js` for `bun`, `.py` for `uv`), or the workflow fails to load with an error naming the node, the file, and both runtimes (a name produced by a substitution is checked when the node runs, with the same error). Optional `deps` (uv only) and `timeout` (ms; without one the node runs until it exits); `on_timeout: skip` makes a timeout skipped instead of failed; optional `with:` binds upstream values by name into `INPUTS_<UPPER_SNAKE>` env vars. See [Binding values into command and script nodes](#binding-values-into-command-and-script-nodes). See [Script Nodes](/guides/script-nodes/) |
| `loop` | object | Iterative AI prompt until a declared completion condition is met. Reaching `max_iterations` unmet fails the node, or completes it with the last output under `on_exhausted: complete`. See [Loop Nodes](/guides/loop-nodes/) |
| `loop_group` | object | Multi-node sub-DAG body repeated per iteration until a declared completion condition is met. Takes `on_exhausted` like `loop`. See [Cross-Node Loops](/guides/loop-nodes/#cross-node-loops-with-loop_group) |

| `wait` | object | Durably pauses the run until a time, bounded external event, or an answer to an attention wait. See [Durable waits](#durable-waits) |
| `cancel` | string | Terminates the workflow run with a reason string. Uses existing cancellation plumbing. In-flight parallel nodes are stopped |
| `include` | string | Name of another workflow whose nodes are inlined into this DAG at load time as a namespaced sub-DAG. Optional `with:` (named inputs → the block's `$INPUTS.<name>`) and, to fan the composed body out over a runtime list **inside this run**, `fan_out`. See [Composing Another Workflow](#composing-another-workflow-with-include) and [Fanning out a composed block](#fanning-out-a-composed-block-inside-the-run-include--fan_out) |
| `workflow` | string | Name of another workflow to run as a governed **child sub-run** at execution time, with its own run record, gates, artifacts, and cost. Optional `input` (untyped data string → child's `$ARGUMENTS`) **or** `with:` (named inputs → child's `$INPUTS.<name>`; mutually exclusive with `input`), `isolation` (`'inherit'` \| `'worktree'`), and `fan_out` (one child per item of a runtime list; optional `as:` names the per-item `$INPUTS` channel). See [Launching a Separate Governed Run](#launching-a-separate-governed-run-with-workflow) and [Workflow Signature](#workflow-signature-inputs-returns-and-inputs) |

**Common fields**: apply to all node types:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `id` | string | required | Unique node identifier. Used in `depends_on`, `when:`, and `$id.output` substitution |
| `depends_on` | string[] | `[]` | Node IDs that must complete before this node runs |
| `display` | `{ label, text? }` | unset | The node's name for a person (up to 80 characters), and an optional longer line (up to 160), served by the pack graph under the id the node runs as (`<include>__<id>` for an included node). Never read by the executor. On an `include:` node without `fan_out` it is ignored with a warning: put it on the included workflow's node. An unknown key is ignored, and a block that does not parse is dropped, each with a warning; the node still loads |
| `when` | string | unset | Condition expression. Node is skipped if false. See [Condition Syntax](#when-condition-syntax) |
| `trigger_rule` | string | `all_success` | Join semantics when multiple upstreams exist. Distinct from a fan-out node's [`fan_out.join`](#the-four-fields), which reduces one node's N children and defaults to `all_done` |
| `context` | `'fresh'` \| `'shared'` \| `'same'` \| `{ resume: node-id }` | unset | `fresh` = new session; `shared` = inherit the ambient prior session in a sequential layer; `same` = continue the session this node itself last had, in its previous loop round or an earlier run on the same item (see [Continuing a node's own session](#continuing-a-nodes-own-session)); `resume` = fork the named upstream node's conversation, as continued by the upstream nodes that also resumed it (see [Addressable session ancestry](#addressable-session-ancestry)). Parallel layers require named resume, `same`, or fresh context |
| `idle_timeout` | number | unset | Kill node after this many milliseconds without a provider chunk. Any chunk counts as progress, thinking included. Time spent waiting for a provider concurrency slot does not count. Open tool calls and reported live background work suspend the timer until a result arrives. After a result, silence counts toward this timeout while waiting for turn settlement, even if work remains live; a timeout fails the node as incomplete. A new running wake turn or newly started tool or subtask restores live-work protection until its next result |
| `retry` | object | unset | Per-node retry configuration. See [Retry Configuration](#retry-configuration) |
| `mutates_checkout` | boolean | unset | `false` asserts this node leaves the git checkout untouched. The engine compares before/after Git status and content fingerprints of Git-visible dirty and individually listed untracked paths, excluding the run's artifacts, state, and log directories. It fails the node naming changed paths, including edits to already-dirty files and additions inside already-untracked directories. It also fails the node when HEAD names a different commit or branch after the node than before it (a commit, an empty commit, a reset, a branch switch or detaching HEAD), even when the tree is clean; the error says HEAD moved and names both. One exception: when the run holds its checkout alone (it took the checkout under the checkout rule, it runs in a registered Archon worktree on the host, no ancestor run or fan-out sibling shares that path, and its graph starts no sub-run there: no `workflow:` node without `isolation: worktree` and no composed fan-out), and the node is not inside a loop_group body, a composed fan-out instance or a parallel layer of guarded nodes, a change made only of new untracked files, with HEAD unchanged, does not fail the node. A file counts as new only if neither it nor any of its parent directories is the same file on disk (same device and inode) as a path Git tracks at that depth, or as a path that was dirty or ignored when the node started. So clearing an exclude rule does not make an old file new, and the checkout's filesystem decides whether two spellings (letter case, Unicode normalization) name one file. Git lists a wholly ignored directory as one entry, so a file the node moves out of such a directory to a visible path is not recognised as old and is moved like scratch; its copy in artifacts keeps it recoverable. When the engine cannot establish this for every path, nothing moves. The engine copies each file to `$ARTIFACTS_DIR/checkout-scratch/<step>/<invocation-id>/<path>`, records a `workflow_cleanup_warning` event on the run naming every file and its copy, removes the files from the checkout, and the node completes. If a copy or the warning cannot be written, nothing is removed and the node fails as before. A workflow that declares workflow-level `mutates_checkout: false` skips the checkout rule, so a file it writes into that worktree during the node's run would be moved too; the copy in artifacts keeps it recoverable. Dirty checkout cost scales with the visible dirty/untracked bytes read. This observation does not prevent writes or detect changes restored before the final snapshot; ignored paths and recursive submodule contents are not fingerprinted. Enforced on `command`, `prompt`, `bash`, and `script` nodes; the check is skipped outside a git repository. The path comparison and the HEAD comparison are skipped separately when their own Git or filesystem reads fail. This includes Git status output exceeding the subprocess buffer limit (1 MiB on stdout or stderr); a large untracked tree can skip the path comparison, even when those paths would be excluded from fingerprinting, while a moved HEAD still fails the node. A layer whose parallel nodes all declare it still runs in parallel, and a violation there also names the guarded siblings that ran in the same layer, since the change may not be the failing node's alone. Since one snapshot covers the whole checkout, every guarded node running when the write lands fails, not only the writer. A layer that mixes guarded nodes with any node that isn't checkout-guarded (a node of another kind, or one without `mutates_checkout: false`) runs one node at a time, so a sibling's write is never blamed on a guarded node. Distinct from the workflow-level [`mutates_checkout`](#running-sub-runs-side-by-side), which controls the path lock |
| `always_run` | boolean | `false` | Not a scheduling field: it does not change whether the node runs in a normal pass (use `when:` and `trigger_rule` for that). It opts the node out of the resume cache, so on resume it is evaluated again instead of replaying a prior completion, and still runs only if its `when:` and `trigger_rule` allow it. See [Opting Out of Resume Caching](#opting-out-of-resume-caching) |
| `output_type` | string | unset | Semantic label for this node's output (e.g. `'plan'`, `'findings'`, `'code'`). When set, the executor writes a typed output + metadata pair after the node completes (best-effort). Top-level nodes use `$ARTIFACTS_DIR/nodes/<id>.md` + `<id>.meta.json`; loop-body executions use [iteration-specific paths](#the-artifact-chain). |
| `asks` | boolean | `false` | The node writes asks for an operator: the engine adds its ask schema to the node's `output_format` as the required property `asks`, limited to the workflow's `returns.options`. Needs an object `output_format` the engine enforces. See [Asks written before the returns node](#asks-written-before-the-returns-node) |

**AI node options**: apply to `command` and `prompt` nodes:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `provider` | string | inherited | Per-node provider override (any registered provider, e.g. `'claude'`, `'codex'`) |
| `model` | string | inherited | Per-node model override |
| `output_format` | object or schema name | unset | JSON Schema for structured output. SDK-enforced on Claude/Codex; best-effort on Pi (answered through a `structured_output` tool call, with JSON extracted from the reply as the fallback). The parsed output is validated against the schema (every provider); a node that declares `output_format` but returns no schema-valid output **fails** rather than degrading silently. Also valid on `bash:`/`script:` nodes, where the node's own stdout is the payload being certified. See [Result contracts](#result-contracts). |
| `allowed_tools` | string[] | unset | Allow list for the provider's tool filter. Claude and Pi filter built-in tools. See [Tool Restrictions](#allowed_tools-and-denied_tools-for-tool-restrictions). Supported on Claude and Pi |
| `denied_tools` | string[] | unset | Tools to remove from the provider's tool filter, including any `allowed_tools` names. See [Tool Restrictions](#allowed_tools-and-denied_tools-for-tool-restrictions). Supported on Claude and Pi |
| `hooks` | object | unset | Per-node SDK hook callbacks. Claude only. See [Hooks](/guides/hooks/) |
| `mcp` | string \| `{ path, optional }` | unset | Path to MCP server config JSON file: checkout first, then the declaring home workflow YAML's directory (its captured copy for captured runs). Other scopes use only the checkout. Claude/Codex. Any other provider fails the run before it starts, unless the declaration is `{ path: ..., optional: true }`, which runs the node without the servers when the provider lacks MCP or the file is missing. See [MCP Servers](/guides/mcp-servers/#optional-servers) |
| `skills` | (`string` \| `{ name, optional? }`)[] | unset | Exact Claude-native skill selection (omission/`[]` selects none); skill declarations for Pi. A string is required. On agent nodes, `{ name, optional: true }` skips a filesystem skill and records why if the provider cannot load named skills or Archon finds no such skill in its known roots. A skill installed only outside the provider's enabled roots is still passed. A required name fails preflight on an unsupported provider; an all-optional list does not. Codex workflow commands/prompts invoke installed skills explicitly with `$skill-name`. See [Optional skills](/guides/skills/#optional-skills) |
| `plugins` | string[] | unset | Exact plugin ids (`name@marketplace`) the node loads; omission/`[]` loads no user-installed plugin. Claude and Codex; any other provider fails the run before it starts. See [Plugins](#plugins) |
| `agents` | object | unset | Inline sub-agent definitions keyed by kebab-case ID. Claude only. See [Inline sub-agents](#inline-sub-agents) |
| `tools` | object | unset | Named scripts the node's agent can call as tools. Claude, Codex and Pi; any other provider fails the run before it starts. See [Script tools](#script-tools) |
| `effort` | `'minimal'`\|`'low'`\|`'medium'`\|`'high'`\|`'xhigh'`\|`'max'`\|`'ultra'`\|`'persistent'` | unset | Reasoning depth. Every provider with a request-level reasoning control: Claude/Codex/Pi. Codex accepts all eight; the others clamp unsupported rungs down to the nearest weaker value. Also settable at workflow level |
| `maxBudgetUsd` | number | unset | USD cost cap; node fails if exceeded. Claude only: on a provider without the `costControl` capability the run is refused before any node starts, and `archon validate workflows` reports the error. Per-node only. For a ceiling across the whole run, see [Run budgets](#run-budgets) |
| `systemPrompt` | string | unset | Set system instructions for this node (Claude/Codex/Pi). Replaces the default `claude_code` prompt on Claude. Per-node only |
| `fallbackModel` | string | unset | Model to use if primary model fails. Claude only. Also settable at workflow level |
| `betas` | string[] | unset | SDK beta feature flags (e.g., `'context-1m-2025-08-07'`). Claude only. Also settable at workflow level |
| `sandbox` | object | unset | Claude's sandbox settings, forwarded to Claude Code; Claude's [sandbox documentation](https://code.claude.com/docs/en/sandboxing) says what it confines. Claude only. Also settable at workflow level |
| `settingSources` | (`'project'`\|`'user'`)[] | inherited | Which filesystem setting sources a capable provider discovers (for Claude: CLAUDE.md, skills, commands, agents). Workflow `skills:` remains the exact active skill set. Overrides the assistant-level default; unset everywhere = `['project', 'user']`. `[]` loads none. Requires the provider's `settingSources` capability. Per-node only |

### Bash and script node timeouts

When a host `bash:` or `script:` node reaches its `timeout`, Archon signals the node's
process tree, including work behind a wrapper such as `bun run` or `uv run`.
On Windows it reads the process table and ends the node's process and every descendant,
including one whose parent already exited, each identified by its process ID and creation time. On macOS and Linux, foreground
CLI commands and `archon serve` start each node in its own process group and send that
group `SIGTERM`. Detached CLI runs now use separate node groups too.
`until_bash` checks end only their own process. A container node's timeout ends only the
local `docker exec` client, so the command inside the container may keep running.

On macOS and Linux a small keeper process stays in each node's group until the node
settles. While it lives, the group id cannot pass to another process, so Archon can end
the node's tree even after the node's own process exited, and it never signals a group id
it no longer holds. For a detached POSIX node, a node's process still running one second
after `SIGTERM` is killed with its whole tree, and the node fails with a cleanup error
instead of taking `on_timeout: skip`. Once the node's own process has exited, any other
process left in its group is killed with `SIGKILL` before the timeout is reported, and the
node still times out.

Foreground and serve timeouts do not confirm group disappearance. A process that handles or
ignores `SIGTERM` can outlive their reported timeout; when that process is the node's own
process, timeout reporting waits for its exit. Once the node's own process has exited, a
process in its group that still holds the node's output a second later is killed with its tree.
A process that deliberately leaves the node's group, for example with `setsid`, escapes
group cleanup. While it still holds the node's output it holds the run
([run holds](/reference/cli/#run-holds)). Background jobs left by an already-completed node are ended when the run ends, as
described below.

If a tree cannot be ended, the node fails with the termination error instead of timing
out. Dependents follow their `trigger_rule` as for any failed node.

Cancelling a run that `archon serve` executes ends the process tree of each of that run's
running host `bash:` and `script:` nodes and `until_bash` checks within about a second
(`SIGKILL` to the node's process group on macOS and Linux, the process-table stop above on Windows), and
records the node failed as cancelled. Other runs' processes are not touched. A process that
left the node's group with `setsid` escapes. On Windows, background work whose node process
already exited is not reached. A container node's command is not reached.
On macOS and Linux, detached cancellation first ends every unfinished node's tree through
its keeper, including work whose node process already exited, then stops the owner group
and confirms those groups are gone.
When any POSIX owner dies, even by `SIGKILL`, each keeper sees its owner's channel close
and ends the tree it keeps.

When a run ends, whether it completes, fails or is cancelled, its executor ends what its
host nodes left running. A node whose process exited while its group still had members (a
background job, a detached command) keeps that group until the run ends; the executor then
sends it `SIGKILL` and waits up to five seconds for it to be gone. On Windows such leftovers
cannot be stopped, so the executor waits up to five seconds for them to leave the process
table. A tree it cannot confirm gone, and a process outside the group that still holds a node's output, hold the run: the
engine sets a
[run hold](/reference/cli/#run-holds) before it records the run's end, and the run keeps its
resource slots and checkout until an operator stops those processes and runs
`archon hold withdraw --run <run-id>`. Cancelling a detached run sets the same hold when its
owner stop cannot confirm what it left.
On Windows, cancellation ends the
owner's Job Object, which also holds node processes whose parent already exited.
A detached Windows owner's Job Object also ends when the owner exits for any reason, so
background work a node left running, including work of completed nodes, does not outlive
the owner.

### Addressable session ancestry

Dependency edges determine execution and `$node.output` carries data. When a later command or prompt must continue one particular AI conversation instead of the latest ambient session, name that completed upstream node:

```yaml
provider: claude
nodes:
  - id: scope
    prompt: Scope the work

  - id: lens-a
    prompt: Review one aspect of $scope.output
    context: fresh
    depends_on: [scope]

  - id: lens-b
    prompt: Review another aspect of $scope.output
    context: fresh
    depends_on: [scope]

  - id: synthesize
    prompt: Synthesize $lens-a.output and $lens-b.output
    context:
      resume: scope
    depends_on: [lens-a, lens-b]
```

`synthesize` forks the exact provider session produced by `scope`; the parallel lenses do not change that ancestry. The source must be a transitively upstream command, prompt, or plain `loop:` node, and the consumer must be a command or prompt node. The source may be an `include:` node: the reference then names the node the included workflow returns (its `returns:` node, or its first sink when it declares none), exactly as `$<includeId>.output` does. That node must be a command, prompt, or plain `loop:` node, or the workflow fails to load with both ids named. An include with `fan_out:` runs one instance per item and has no single session, so it is not a source. Inside a `loop_group` body, the source takes one of two forms:

- **An enclosing ancestor** that completes before entry into the group: a command, prompt, or plain `loop:` node outside the body. The first owner turn forks the point the group is reached with: the newest completed resumer of that source upstream of the group, or the source itself (see [Chains of resumers](#chains-of-resumers)); each later owner turn forks the owner's own last completed turn, so the branch carries every completed turn while a failed or rejected attempt never enters it. Fresh reviewers and `fresh_context: true` leave that branch intact. Terminal body attention waits and other durable waits restore its provider-tagged cursor. A missing cursor snapshot, a lost session, or a provider that hands back the session it was asked to fork fails rather than silently starting over. A [failure resume](/guides/loop-nodes/#resume) continues in the iteration the group stopped in, and each owner forks its last completed turn from the iterations before it, read from the run's node history. A turn from the iteration that runs again is not kept, even one that completed. History that does not record an owner's session lineage, such as a run an older Archon version started, fails the resume. See [Named owner sessions](/guides/loop-nodes/#named-owner-sessions) for an example.
- **An upstream node in the same body**: each iteration's consumer forks that iteration's session of the source. It never continues an earlier iteration's branch. A nested group's pause between the source and the consumer resumes within the paused iteration, which re-runs the source, so the consumer forks the re-run source. A terminal body attention wait compares the question on the first answer and may ask again in the same iteration; after one re-ask, it accepts the next answer even if the question changes again. Once an answer is accepted, `until_bash` determines whether the group completes or starts the next iteration. See [Same-iteration sessions](/guides/loop-nodes/#same-iteration-sessions).

Scalar `context: shared` is only for ambient session threading through a sequential layer. It is rejected on a node in a structurally parallel layer because there is no single unambiguous ambient lineage there. Use named resume as above, or add dependencies to serialize the nodes. This remains a structural rule when sibling `when:` conditions appear mutually exclusive: Archon constructs the parallel layer before evaluating those conditions.

#### Chains of resumers

When several nodes resume the same source one after another, each continues the conversation the one before it left:

```yaml
nodes:
  - id: implement
    prompt: Implement the change.
  - id: fix
    prompt: Address the review findings.
    context: { resume: implement }
    depends_on: [implement]
  - id: report
    prompt: Summarize what you changed and why.
    context: { resume: implement }
    depends_on: [fix]
```

`report` forks the session `fix` left, which holds `implement`'s turns and `fix`'s. A node with `resume: S` forks the newest completed node upstream of it that also resumed S, or S itself when there is none. The dependency graph decides which node that is, not the order nodes finished in, so every attempt and every run resume of a node forks the same point:

- A resumer upstream that was skipped, failed, or never ran passes its own starting point through. A node that does not resume S does the same.
- Nodes that resume S in parallel each fork the point they share, and neither sees the other's turns. Their branches stay unresolved through nodes that do not resume S, so an extra edge to one branch never picks it. The next node that resumes S continues their last shared point, which may be S itself, and its node record lists the branches it gave up in `session_dropped_branches`. In the `scope` example above the lenses do not resume `scope`, so `synthesize` forks `scope` and drops nothing; had both lenses resumed `scope`, it would still fork `scope` and name both lenses as dropped. When that joining node resumes S, nodes after it continue its conversation, even one that also depends directly on any step of a branch the join gave up.
- A completed `loop_group` counts as a resumer of S: nodes after the group continue the latest session all its owners of S continued, nested groups' owners included. Every owner turn records the sessions it was forked from, so the group compares what its owners actually continued rather than how its body is wired. When the owners diverged, the group passes on their last shared session and its own node record lists the branches it gave up in `session_dropped_branches`; when they share nothing past the point the group was entered with, nodes after it continue that point. An owner that joins other owners resolves them, as at top level, in every round it runs. A nested group's export also reaches the nodes after it in the same iteration of the enclosing body; for a source defined in that body it is not carried into the next iteration. The export is recorded under the reserved key `<group>__archon_resume__<source>`, so node ids may not contain `__archon_resume__`. A group that failed exports nothing.
- A retry, a structured-output reask, or an attempt cut off mid-way starts from the same point as the first attempt. It never continues a failed attempt's session. A reask on a provider that otherwise corrects within the rejected answer's thread, such as Codex, forks the starting point again with the original prompt and the errors.

The node record names the source in `session_source_node_id` and, when it forked a newer resumer instead, that node, or a group's export key, in `session_forked_node_id`; a loop owner's later turns name the owner itself, whose last turn they fork. A dry run shows the same choice as each named resume's `session`, and a fixture asserts it with [`fixture.session-continues`](/reference/cli/#workflow-test).

Every fork is immutable: the source and each resumer's session stay exactly as they were, and what the graph decides is which of them is forked.

- Source and consumer must resolve to the same provider.
- Claude, Codex and Pi support immutable forks. A provider that omits the fork capability does not.
- Both rules use the providers the nodes resolve to, so a `model:` tier or alias counts: `archon validate workflows` reports a mismatch, or a consumer provider without `sessionFork`, as an error on the consumer, and a run refuses to start before any node runs. A resumed run judges only the consumers it may run again, and a source it may reuse also on the provider its session was recorded on. The workflow still loads, because loading does not know the install's config defaults, tiers or aliases.
- A missing handle for the node to fork, unavailable prior context, missing branch handle, or provider that reuses the source session fails the node. Named resume never falls back to a fresh session.
- Two parallel consumers may name the same source; each receives its own branch while the source remains unchanged.
- Run resume restores these private handles for completed nodes, every completed resumer and a completed group's owner sessions included, so a pause or process restart does not lose declared ancestry. Each node's full session ID is recorded on its node record; transcripts and logs carry at most an eight-character preview.

This is separate from `persist_session`: `{ resume: source }` selects ancestry within one governed run, while `persist_session` continues the same node across separate workflow invocations. If both apply to a consumer, the named source wins for the current invocation and the resulting branch is still saved for its next invocation.

### Continuing a node's own session

`context: same` continues the session the node itself last had, so one node can build in round one and fix what a check returned in round two, or pick up again when a later run on the same item starts its stage again. Fresh stays the default; each node opts in.

```yaml
nodes:
  - id: deliver
    loop_group:
      max_iterations: 4
      until_bash: 'checks=$checks.output; [ "$checks" = PASS ]'
      nodes:
        - id: build
          prompt: |
            Build $ARGUMENTS. The last checks reported:
            $LOOP_PREV.checks.output
          context: same
        - id: checks
          bash: ./scripts/check.sh
          depends_on: [build]
```

The node reads, in order:

1. **Its own earlier round in this loop invocation.** Round two continues round one's session in place: it is the same run and the same node. Because nothing is forked, a retry of round two continues after the failed attempt rather than from where round two started. So does a structured-output correction in it on a provider whose correction continues the same session (Codex); a provider that corrects in a fresh session (Pi) re-runs the prompt with the errors in a throwaway session instead.
2. **Otherwise, the run's item.** The newest session this workflow and node left on the run's item, in whichever run, is forked. The earlier run's session stays as it was, so two runs never append to one session. The node's path names it (`deliver.build` inside the group above), so a differently named node, or the same name in another workflow, never shares it.
3. **Otherwise, a fresh session.** This includes a run with no item, and every run on the file store, which has no items. Inside a loop, such a node still continues between rounds.

The session is the node's own:

- It never takes the shared sequential cursor, so it does not continue another node's session.
- A parallel layer, `fresh_context: true` on the loop, and the start of a composed block do not reset it. Nodes that run side by side each continue their own session.
- A default-context node after it in a sequential layer still forks its session, as it would any node's. Set that node to `context: fresh` if it should start clean.

Every round writes its session under the item, so a later run continues the newest round. A pause inside the loop (an attention wait or a durable wait) keeps the cursor, and the next round continues it. A [failure resume](/guides/loop-nodes/#resume) restores the cursor from the rounds that stay done, with or without an item. The session continues in place, so it still holds any turn the node took in the round that runs again. A resume that starts again in round one has none to restore and follows the order above.

A recorded session that ran on another provider or model than the node now resolves to is not continued. The node starts fresh, the run records a `node_session_not_continued` event with `reason: provider_changed` or `model_changed` and both pairs, and posts a notice naming them. A provider without `sessionFork` continues between rounds but starts fresh across runs, with `reason: no_fork`. Sessions are kept one per provider, and a store may record their time to the second, so two providers' sessions can tie as the newest; neither is then provably the last, and the node starts fresh with `reason: ambiguous`. A provider without `sessionResume` cannot use `same`: `archon validate workflows` reports it as an error for the provider the node resolves to, and a run refuses to start before any node runs. A failed lookup runs the node fresh and posts a notice.

`same` is a different thing from `shared` and from `persist_session`. `shared` continues the previous sequential node's session in this run. `persist_session` continues a node across runs launched from one conversation; `same` continues it across runs on one item, which a CLI or trigger run has too. A node cannot declare both.

A node that keeps its session keeps its earlier reasoning too. A reviewer that continues its own session may defend findings it made in an earlier round, where a fresh one would look again. Choose per node.

### Claude SDK Advanced Options

These node options pass through to the provider. `effort`, `fallbackModel`, `betas` and `sandbox` can also be set at the workflow level as defaults; a node's own value wins. `maxBudgetUsd`, `systemPrompt` and `settingSources` are per node only (`settingSources` also has an assistant-level default in `.archon/config.yaml`). A provider that does not support an option warns and ignores it, and `archon validate workflows` reports the same warning for the node before any run. `maxBudgetUsd` is the exception: a cap the provider cannot enforce refuses the run before any node starts, since dropping it would let the node spend past it.

**effort** is the one reasoning-depth field, on every provider that has a request-level reasoning control (Claude, Codex, Pi):

```yaml
- id: thorough-review
  command: review
  effort: high   # minimal | low | medium | high | xhigh | max | ultra | persistent
```

The ladder is the union of every provider's vocabulary. Codex accepts all eight rungs. Other providers clamp an unsupported rung to the nearest weaker value, and use the shallowest stronger value only when no weaker one exists. For example, `persistent` and `ultra` become `max` on Claude and Pi, while `minimal` becomes `low` on Claude.

**systemPrompt** replaces Claude's `claude_code` preset. Codex includes the instructions in the user prompt.

**sandbox** passes Claude's sandbox settings through to Claude Code; Archon only forwards them. Claude's [sandbox documentation](https://code.claude.com/docs/en/sandboxing) says which commands it confines and what runs outside it:

```yaml
- id: untrusted-code-analysis
  command: analyze-external
  sandbox:
    enabled: true
    network:
      allowedDomains: []
      allowManagedDomainsOnly: true
    filesystem:
      denyWrite: ['/etc', '/usr']
```

Archon type-checks the keys shown here and hands any other Claude sandbox setting, at any level of the block, to Claude as written. Archon does not catch a misspelled key.

**settingSources** controls which filesystem setting sources a capable provider discovers. For Claude these are the project's `CLAUDE.md` and `.claude/` skills, commands and agents, and the user-level `~/.claude/`. For skills it controls eligibility, not activation: `skills:` declares the exact set the node may receive. An optional filesystem skill absent from all known skill roots is skipped and recorded in `skills_unavailable` (see [Optional skills](/guides/skills/#optional-skills)). A declared filesystem skill installed only under a disabled source or outside Claude's native roots is unreachable, not absent: even if optional, it is still passed to Claude and fails preflight. Required declarations keep their existing provider handling. Fewer sources give a leaner context and a faster node start:

```yaml
- id: lean-review
  command: review
  settingSources: []              # no filesystem setting sources
  skills:
    - name: playwright-cli
      optional: true             # skipped only if absent; installed skills are unreachable

- id: implement
  command: implement
  settingSources: ['project']     # project sources only, skip ~/.claude/
```

Omitting the field inherits `assistants.<provider>.settingSources` from `.archon/config.yaml`; if that is unset too, the default is `['project', 'user']`. Providers without the `settingSources` capability warn and ignore the field. Validation checks host skill paths, so a skill found only in a host user directory may be unavailable in container execution. Provider preflight checks the run's actual scope.

### Plugins

A Claude workflow node loads none of the Claude Code plugins installed on the machine: no plugin subagents, hooks, LSP servers, commands, skills or MCP servers. Your own settings, hooks, permissions and `CLAUDE.md` still load, and so do the plugins built into Claude Code (`@builtin`) and any plugin your organization enforces at Managed scope, which `claude plugin list --json` reports with `"scope": "managed"`. A node cannot turn a Managed-scope plugin off, so Archon accepts it without the node naming it and logs `claude.managed_plugins_loaded` when it loads. A node that needs a plugin names it by its exact id, as `claude plugin list` prints it:

```yaml
- id: triage
  prompt: Find the noisiest error groups from the last day.
  plugins: [posthog@claude-plugins-official]
  skills: [posthog:investigating-error-issue]   # a plugin's skills are still selected one by one
  mcp: .archon/mcp/posthog.json                 # and its MCP servers are declared like any other
```

A named plugin brings its agents, hooks, LSP servers and commands. Its skills reach the node only when `skills:` names them, and its MCP servers only through `mcp:` (see [MCP Servers](/guides/mcp-servers/#servers-that-ship-in-a-claude-plugin)).

The node fails before its first model turn when a named plugin is not installed, or when Claude Code reports a loaded plugin that the node did not name and that is neither built in nor installed at Managed scope, for example one synced from claude.ai or loaded by another route.

A Codex workflow node works the same way. It loads none of the user's Codex plugins and no ChatGPT apps, while the user's `config.toml` settings, hooks and `AGENTS.md` still load. A node names a plugin by the id `codex plugin list` prints, such as `github@openai-curated`. A named Codex plugin brings its skills, which the node body invokes as `$<plugin>:<skill>`, and its hooks. Its MCP servers reach the node only through `mcp:` (see [MCP Servers](/guides/mcp-servers/#servers-that-ship-in-a-codex-plugin)), and its apps stay off. A named plugin is turned on for the node even if you turned plugins off globally in Codex. The node fails before its turn starts when a named plugin is not installed in the Codex home in use.

`plugins:` on a provider that cannot load exactly the named plugins fails the run before any node starts, and `archon validate workflows` reports it as an error. A required `mcp:` and a `skills` list that contains a required name follow the same rule on a provider without that capability. An `mcp:` declared `optional: true` runs the node without its servers instead and records why (see [Optional Servers](/guides/mcp-servers/#optional-servers)). A skill declared `{ name, optional: true }` runs the node without that skill and records why (see [Optional skills](/guides/skills/#optional-skills)).

**Workflow-level defaults** (inherited by all Claude nodes unless overridden per-node):

```yaml
name: my-workflow
effort: high         # All Claude nodes use high effort by default
fallbackModel: claude-haiku-4-5-20251001
betas: ['context-1m-2025-08-07']
sandbox:
  enabled: true

nodes:
  - id: step1
    command: step1
    # Inherits workflow-level effort, fallbackModel, betas, sandbox

  - id: step2
    command: step2
    effort: low      # Per-node override — ignores workflow-level effort
```

A skip caused by an include's gate retains the include identity and the condition expression or upstream origin in its cause. False include conditions use `when_condition`. A reference-resolution error fails the entry node with the include name and reference diagnostic; descendants are skipped with `when_condition_parse_error`. Invalid or unsupported expression syntax is rejected when workflows load. If an invalid expression reaches execution, it skips the entire block with `when_condition_parse_error`. Real runs report these diagnostic skips once per include boundary for the run, including across loop iterations and resume. Dry-run traces show the same entry failures, skip reasons and cause details.

Diagnostic delivery is best-effort. Skip persistence and platform notification are separate operations: if the process stops after storing a skip but before reporting it, resume retains the recorded cause but does not resend the diagnostic.

### `trigger_rule` Values

| Value | Behavior |
|-------|----------|
| `all_success` | Run only if all upstream deps completed successfully (default) |
| `one_success` | Run if at least one upstream dep completed successfully |
| `none_failed_min_one_success` | Run if at least one dependency succeeded and none failed or skipped because of an upstream failure (`upstream_failed`) |
| `all_done` | Run when all deps are in a terminal state (completed, failed, or skipped), except an interaction in a loop body after a body failure (see [loop failure behavior](/guides/loop-nodes/#how-it-works)) |

`none_failed_min_one_success` blocks failure-cascade skips by default, including
across dependency chains and includes. The skipped join retains the original failed
node in its `upstream_failed` cause. Condition skips and optional timeout
skips (`on_timeout: skip`) remain admissible when another dependency succeeds.

A dependency skipped by its own `when:` provides neither a success nor a failure.
When a `none_failed_min_one_success` node has a single dependency and that
dependency has a `when:`, the node skips every time the condition is false. The
loader warns about this shape, naming the node; both `archon validate workflows`
and run loading report the warning. Joins over several conditional dependencies
are not flagged, since they are usually branches where one always runs.

To run after an optional gate, also depend on an unconditional node that runs before it.
That node's success satisfies the success requirement when the gate is
condition-skipped, while a failed gate still blocks the join:

```yaml
name: optional-gate
description: Run the next step whether the optional gate ran or skipped
nodes:
  - id: review
    bash: echo ready
  - id: gate
    depends_on: [review]
    when: "$review.output != 'ready'"
    wait:
      attention: "Review found issues. Approve to continue."
      form: approval
  - id: stop
    depends_on: [gate]
    when: "$gate.output.decision == 'reject'"
    cancel: "Review issues were not approved"
  - id: next
    depends_on: [review, gate, stop]
    trigger_rule: none_failed_min_one_success
    bash: echo continue
```

A rejection is an answer, so `gate` completes either way. `next` also depends on
`stop`, which cancels the run on a rejection before `next` can start.

Use `all_done` instead only when the next step should run even after the gate fails.

`all_success`, `one_success`, and `all_done` keep their existing behavior.
`if_skipped` supplies a value for a skipped output binding; it does not make a
blocked node eligible to run or permit binding a failed output.

:::note[`trigger_rule` is not `fan_out.join`]
They share value names and have **different defaults**, so it is worth keeping straight:

- **`trigger_rule`** (any node) decides whether *this* node runs, given the states of the
  nodes it `depends_on`. Default `all_success`: don't run if an upstream failed.
- **[`fan_out.join`](#the-four-fields)** (fan-out nodes only) reduces the outcomes of one
  node's N children into that node's single outcome. Default `all_done`: children are
  independent, so one failing still yields the others.

Upstream dependencies are steps you chose to sequence; fan-out children are N instances of
one step. Hence the different defaults.
:::

### `when:` Condition Syntax

Conditions gate whether a node runs based on upstream node outputs.

**String operators** (value compared as string):
```yaml
when: "$nodeId.output == 'VALUE'"
when: "$nodeId.output != 'VALUE'"
when: "$nodeId.output.field == 'VALUE'"    # JSON dot notation for output_format nodes
```

**Numeric operators** (the right-hand side must be a number; a non-numeric output at run time skips the node):
```yaml
when: "$nodeId.output > '80'"
when: "$nodeId.output >= '0.9'"
when: "$nodeId.output < '100'"
when: "$nodeId.output <= '5'"
when: "$nodeId.output.score >= '0.9'"      # dot notation + numeric comparison
```

**Compound expressions** (`&&` binds tighter than `||`):
```yaml
when: "$a.output == 'X' && $b.output != 'Y'"
when: "$a.output == 'X' || $b.output == 'Y'"
when: "$score.output > '80' && $flag.output == 'true'"
# Precedence: (A && B) || C
when: "$a.output == 'X' && $b.output == 'Y' || $c.output == 'Z'"
```

To express `A && (B || C)`, expand it to `A && B || A && C`:
```yaml
when: "$a.output == 'x' && $b.output == 'y' || $a.output == 'x' && $c.output == 'z'"
```

**Declared inputs** (see [Workflow Signature](#workflow-signature-inputs-returns-and-inputs)):
```yaml
when: "$INPUTS.mode == 'fast'"              # branch on a caller's `with:` value
when: "$INPUTS.mode == 'fast' && $check.output.ok == 'true'"
```

**Previous loop iteration**: only in a `loop_group` body:
```yaml
when: "$LOOP_PREV.run-tests.output.verdict == 'red'"
```

`$LOOP_PREV.<nodeId>.output[.field]` reads that body node's typed output from the
previous iteration; it is a condition reference, not text substitution. On iteration 1,
there is no prior output, so it resolves to `''` and the non-empty equality above is false.

- `$nodeId.output` references the full output string of an upstream node. A condition that reads a node this one does not wait for is rejected at load (see [The producer must be upstream](/reference/variables/#the-producer-must-be-upstream))
- `$nodeId.output.field` accesses a JSON field (for `output_format` nodes)
- `$nodeId.output.a.b` accesses nested object fields, checked against every declared schema
  segment. Paths stop at arrays; indexing, wildcards, and expressions are unsupported.
- A field used in a scalar condition must resolve to a string, number, boolean, or null. A present object or array makes the condition unevaluable; expose a scalar decision field or inspect structured data in a script node.
- `$INPUTS.<name>` references a declared input supplied by a caller's `with:` (or a direct
  run's `--input`). A name this run does not carry makes the condition unevaluable; it never quietly
  becomes an empty string. `INPUTS` is a reserved scope: a node cannot be given that id
  (the loader rejects it), so `$INPUTS.x` always means an input.
- A reference-resolution error in a condition fails the node. For an include gate, it fails the entry node with the include name and reference diagnostic; descendants are skipped with `when_condition_parse_error`, retaining the include and expression in the cause. Real runs report the descendant skips once per boundary; dry runs show the same failure and skip diagnostics.
- Invalid or unsupported expression syntax is rejected when workflows load and by `archon validate workflows`.
- A quoted right-hand side is a literal, even when it looks like a reference: `$a.output.status == '$ghost.x'` compares the field to the text `$ghost.x`, and `ghost` does not have to be a node. Only the left-hand side of a comparison references a node or input. Inlining a block with `include:` renames the node ids on left-hand sides and leaves quoted literals as written; `$INPUTS.<name>` inside a literal is still the include-time input macro (see [`$INPUTS` in `when:` conditions](#inputs-in-when-conditions)).
- A numeric operator (`<`, `>`, `<=`, `>=`) needs a number on the right-hand side, quoted or bare; any other literal is rejected at load. If the left-hand value is not a number at run time, the node is skipped (fail-closed).
- Grouping parentheses are not supported. Use AND/OR precedence or compute a decision in a `script:` node and gate on its scalar output.
- Skipped nodes propagate their skipped state to dependants
- A **failed** producer's output is never evaluated, fielded or whole-text. A `when:`
  joined past a failure via `trigger_rule: all_done` must branch on a different node's
  output; referencing the failed producer's own output fails the condition's node loudly
  (see [Reading across a skipped branch](#reading-across-a-skipped-branch))

:::danger[Current-node whole AI output comparisons are rejected]
A `when:` that uses `$nodeId.output` to compare the **entire output** of a `prompt:`, `command:`, or `loop:` node with no
`output_format`, or of any `loop_group:` node, against a literal is
**rejected at load time**:

```yaml
# REJECTED — $analyze is an AI node with no output_format
- id: analyze
  prompt: "Is this a bug or a feature?"
- id: decide
  depends_on: [analyze]
  when: "$analyze.output == 'BUG'"
```

This loader rule does not reject previous-iteration `$LOOP_PREV.<nodeId>.output` comparisons.

The model writes `This is a BUG.` and the byte-for-byte comparison is false, so the node
is skipped with no error and the run finishes looking successful having quietly done less
than you asked. Declare the shape you are branching on instead:

```yaml
- id: analyze
  prompt: "Is this a bug or a feature?"
  output_format:
    type: object
    properties:
      status: { type: string, enum: [BUG, FEATURE] }
    required: [status]
- id: decide
  depends_on: [analyze]
  when: "$analyze.output.status == 'BUG'"
```

Unaffected: `bash:` and `script:` producers keep whole-output comparison
(`when: "$check.output == 'true'"`) because their stdout is author-controlled and exact by construction, and so do `workflow:` sub-run
results (the callee owns that contract). A scalar field access (`$analyze.output.status`) is
allowed.

**A `loop:` opts out the same way a `prompt:` node does**: declare `output_format` on it
and the loop's output becomes the validated JSON document, so `$loop.output.field` is
available to gate on. (Before #2563 the field was dropped at parse and this was a no-op.)

**A `loop_group:` still has no opt-out.** It keeps the field, but the group's output is the
*last iteration's raw text* and a schema never replaces it with the JSON document the way it
does on a `prompt:` or `loop:` node. The group never calls the provider itself. Compute the
decision in a `bash:`/`script:` node, or an `until_bash` check, and gate on that node's
output instead.
:::

### `$node_id.output` Substitution

In node prompts and commands, reference the output of any upstream node. The node must be in
`depends_on`, directly or through other nodes, or the workflow does not load: see
[The producer must be upstream](/reference/variables/#the-producer-must-be-upstream).

```yaml
nodes:
  - id: classify
    command: classify-issue

  - id: fix
    command: implement-fix
    depends_on: [classify]
    # The command file can use $classify.output or $classify.output.field
```

Standard variables (`$WORKFLOW_ID`, `$USER_MESSAGE`, `$ARTIFACTS_DIR`, etc.) and node output
references resolve in one pass over the template. A substituted value is inserted as written
and never scanned again, so a message or an upstream output that quotes `$nodeId.output`
reaches the node unchanged. See [Substitution Order](/reference/variables/#substitution-order).

Output references can follow nested object fields. For example, this wait asks
`Proposed: add` when `review` emits `{"proposal":{"action":"add"}}`:

```yaml
nodes:
  - id: review
    prompt: Propose an action
    output_format:
      type: object
      properties:
        proposal:
          type: object
          properties:
            action: { type: string }
          required: [action]
      required: [proposal]
  - id: gate
    depends_on: [review]
    wait:
      attention: "Proposed: $review.output.proposal.action"
    when: "$review.output.proposal.action == 'add'"
```

A whole-value binding such as `with: { proposal: "$review.output.proposal" }`
preserves its object value. `$LOOP_PREV.review.output.proposal.action` uses the same
path rules for a prior loop iteration (empty on the first iteration). Paths contain
object field names only: no array indexing, wildcards, or expressions. `when:` still
requires a scalar, and `$node.field` shorthand cannot nest.

A reference to a **failed** producer (fielded or whole-text) fails the node doing the
substitution instead of splicing in the failed producer's leftover output; a `bash:`/
`prompt:`/`command:` body must not assume a dependency succeeded just because it was
allowed to run (`trigger_rule: all_done`).

:::caution[Assign output references, then quote the variable in shell bodies]
In `bash:` and `until_bash:`, Archon injects `$nodeId.output`, `$nodeId.output.field`, and `$LOOP_PREV.nodeId.output[.field]` using two forms:

- Small string outputs are single-quoted inline, such as `'a b   c *'`.
- Outputs exceeding 32,768 UTF-16 code units (JavaScript `string.length`) spill to the run-owned `$ARTIFACTS_DIR/.archon/node-output-spills/<write-id>.<node>[.<field>].nodeoutput` file and become `$(cat '<path>')`. These files follow the [run-artifact retention lifecycle](/reference/archon-directories/#user-level-archon).

A bare argument such as `printf '%s' $emit.output` works with the inline form, but the unquoted command substitution in the spill form splits words and expands globs. Wrapping the reference in double quotes breaks the inline form instead: `value="$emit.output"` becomes `value="'a b   c *'"`, preserving the single quotes as data. Single quotes around a reference also produce the wrong value.

**Rule: assign, then quote the variable.** Keep the reference as the whole, unquoted assignment value; quote the shell variable wherever you use it:

```bash
value=$emit.output
printf '%s' "$value"

status=$emit.output.status
[ "$status" = "ok" ]
```

Assignments suppress word splitting and glob expansion in both regimes. `export value=$emit.output` and `local value=$emit.output` are also safe. Numeric and boolean fields are injected raw, but use the same idiom so a change to a string value remains safe.

`archon validate workflows` warns about quoted references and bare references outside complete assignments. Heredoc bodies remain outside this check.
:::

### `output_format` for Structured JSON

In a packaged workflow, `output_format: review-result` loads the schema mapping from
`<pack>/.shared/schemas/review-result.yaml`. A named schema follows the same validation,
provider behavior, and type generation as an inline mapping. Use a flat resource name and
the `.yaml` extension on disk. A schema file that is missing, unreadable, not a mapping or
not a usable JSON Schema fails only the workflows that name it, with the file's path;
discovery logs a warning for one that no workflow names. A run captures the pack's shared
schemas with its source.

Use `output_format` to enforce JSON output from an AI node. For Claude, the schema is passed via the SDK's `outputFormat` option and `structured_output` is used directly. For Codex, the schema is sent as the turn's `outputSchema` and the agent's final JSON message is used. Both ensure clean JSON for `when:` conditions and `$nodeId.output` substitution:

`archon validate workflows` warns when an enforced object schema declares `properties`
but has neither a non-empty `required` array nor `additionalProperties: false`. Such a
schema can accept missing fields or a schema-echo response, leaving downstream field
references empty and skipping gated work. Require the fields downstream nodes need;
use `additionalProperties: false` to reject undeclared fields, and string `enum` values
to constrain decisions. The warning leaves runtime semantics unchanged: intentionally
optional fields and open-record maps remain supported. Codex strict-mode errors take
precedence over this warning.

> **Codex strict-mode normalization.** Archon adds `additionalProperties: false` to object schemas before sending them to Codex. For a one-level `oneOf` or `anyOf` with flat inline properties, partial branches inherit the enclosing object's declared properties and required names. Branch constraints and composition operators remain enforced. Branch-only fields must be declared on the parent. An explicitly closed or typed partial branch is refused; declare all parent properties in that branch. A union without enclosing object properties or required names uses self-contained branches, which may contain nested objects, arrays and independent unions. Compositions that merge enclosing fields refuse nested compositions, nested object or array constraints, references or resource identifiers. `allOf`, `dependentRequired`, `dependentSchemas`, schema-valued `dependencies`, `if`/`then`/`else`/`not`, and any use of `contains` or `unevaluatedItems` are refused with the keyword, schema path and supported alternative. Use flat inline branches or a provider without strict conversion for these shapes. Ordinary nested objects and array items outside compositions remain supported. Launch preflight, `archon validate workflows`, and Codex requests share this preparation, so unsupported shapes fail before agent execution. This does not guarantee keyword acceptance by every configured Codex route. Open-record `additionalProperties` values are replaced with `false` and logged as `codex.output_format_open_record_closed`; Codex structured output cannot represent open records.
>
> **Codex strict-mode object schemas.** OpenAI's Structured Outputs validator rejects an object schema that omits `properties`, or where a key declared in `properties` is absent from `required`. When an object declares a record-valued `properties` field, Archon also refuses required names absent from the prepared object's `properties`, naming the fields and schema path: strict closure would forbid those required fields. An object with `required` but no `properties` does not receive this named-field diagnostic. Apart from copying enclosing requirements into partial composition branches, Archon does not fill in missing `properties` or `required`: it cannot infer a bare object's intended shape, and filling `required` would silently change an optional field into a required one. Instead, the launch preflight and `archon validate workflows` report the node and exact schema path before any run starts. Declare every object's properties and include every property key in `required`. To express an *optional* value, give its type an absent-value form: a `["string","null"]` or `["object","null"]` union, or an enum with a sentinel like `"none"`: the field is then always "present" in the output, carrying the absent value when not applicable.

```yaml
nodes:
  - id: classify
    command: classify-issue
    output_format:
      type: object
      properties:
        type:
          type: string
          enum: [BUG, FEATURE]
        severity:
          type: string
          enum: [low, medium, high]
      required: [type, severity]
```

- The output is captured as a JSON string and available via `$classify.output` (full JSON) or `$classify.output.type` (field access)
- Use `output_format` when downstream nodes need to branch on specific values via `when:`
- **Validated + reask + fail-fast.** The parsed output is validated against your schema for *every* provider (a net for refusals that bypass even SDK enforcement). A reply the provider stopped at its output-token limit is refused even when it parses and fits the schema, because a cut-off list can still be valid: it is not asked again, and the node fails as `schema_unmet` with the limit named (see [Structured output guarantees](/getting-started/ai-assistants/#structured-output-guarantees)). On any other miss, Pi re-asks up to 3× in a fresh session with the schema errors appended, and Codex asks the same thread to correct its answer up to 3× with only the errors, keeping the agent's work. Claude retries inside its SDK. `capabilities.structuredOutputCorrection` in the [provider capabilities](/reference/provider-capabilities/) says which providers Archon corrects. A node that declares `output_format` but still has no schema-valid output **fails**: it no longer completes-with-prose and silently feeds `''` downstream.
- **Claude waits for background work.** A Claude node whose agent starts background work (an `Agent` helper, a background `Bash` command, a `Monitor`) gives its structured result after that work finishes. Claude Code asks for the result whenever a turn ends, including a turn that ends only to wait, so Archon holds the agent's turn end while a subtask is still running, then sends the agent back to read the results and answer. The hold never refuses a `StructuredOutput` call, so waiting uses none of Claude Code's structured-output retries. Claude Code puts the work's results into the conversation only after the agent's next tool call, so Archon asks the agent to read them with a tool call first. An agent that still gives its result as its first action after the hold answers without the results, then answers again when they arrive: Archon keeps the last answer, but the node pays for both. To rule this out, set `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1"` under `env:` in a [run config](/reference/configuration/#run-scoped-configuration); helpers then run in the foreground and return their results as tool results, and the node gives up their parallelism.
- **`metrics` is a reserved key.** A top-level `metrics` value must be an array of metric records in the engine's record shape, whatever your schema declares; a malformed record fails the node. `archon metrics` aggregates them across runs. See the [metrics guide](/guides/metrics/).
- **Field access is strict at every depth.** Each segment in `$classify.output.details.type` must be an explicit `properties` entry. An undeclared segment, at any depth, fails workflow validation when the local schema is known, and fails the consumer at runtime otherwise. Properties in any `allOf`, `anyOf`, or `oneOf` branch count as declarations, including nested compositions. Declarations are a union across branches; a branch-only field may be absent in the selected payload. A composition-only schema is strict too: undeclared fields fail at load. Arrays, `additionalProperties`, and `$ref` do not authorize nested properties. Declared missing/null fields or parents resolve to `''`, after the entire path is checked. A schemaless `bash:`/`script:` producer must emit every nested key and every intermediate value must be an object. Child workflow results carry the selected producer's declared paths through completion and resume; a child result recorded before nested paths carries only its top-level fields, so a nested read from it fails as undeclared until the producer reruns. See [node output references](/reference/variables/#node-output-references).

`output_format` is not AI-only, and it is not only a branching aid: it is how *any* producing node declares the shape of the value it hands downstream, including a workflow's own result. [Result contracts](#result-contracts) is the one description of that ownership: who declares a schema, what an `include:` alias and a `workflow:` sub-run each guarantee, and how a small result points at a large file.

#### TypeScript for `output_format`

A script that reads a node's output should not restate the schema as a hand-written interface. [`archon workflow types`](/reference/cli/#workflow-types) generates the types from the YAML, which stays the one owner of the shape:

```bash
archon workflow types my-pack            # writes .archon/workflows/my-pack/.shared/outputs.generated.ts
archon workflow types my-pack --check    # exits 1 while that file is stale
```

```ts
import { OUTPUT_ENUMS, type NodeOutput } from '../../.shared/outputs.generated.ts';

type Classified = NodeOutput<'triage', 'classify'>;        // { readonly type: 'BUG' | 'FEATURE'; readonly severity: ... }
const SEVERITIES = OUTPUT_ENUMS.triage.classify.severity;  // readonly ['low', 'medium', 'high']
```

The file holds types and `as const` tuples only, with no imports. Each node is emitted once, under the workflow file that declares it, including a `loop_group:` body node; a workflow that includes another reads the included nodes' types under the included workflow's name. A wait node's output is the engine's own shape and is not emitted.

The generator states a schema exactly or refuses it. It reads `type` (a name or a list, `'null'` included), `properties`, `required`, `additionalProperties`, `items`, `enum`, `const`, `anyOf` and `oneOf`. Keywords that narrow a value without changing its type, such as `pattern`, `minimum` or `minItems`, are accepted and left to runtime validation. Any other keyword (`$ref`, `allOf`, `not`, tuple `items`, and so on) fails the command with the workflow, the node and the keyword; so does a shape keyword without a `type` beside it. Commit the generated file and run `--check` in CI.

### `allowed_tools` and `denied_tools` for Tool Restrictions

Restrict which built-in tools a node can use without relying on prompt instructions. Each provider enforces its supported restrictions. The following examples use Claude tool names:

```yaml
nodes:
  - id: review
    command: code-review
    allowed_tools: [Read, Grep, Glob]   # whitelist — only these tools available

  - id: implement
    command: implement-feature
    denied_tools: [WebSearch, WebFetch] # blacklist — remove these tools

  - id: mcp-only
    command: mcp-command
    allowed_tools: []                   # empty list = disable all built-in tools
```

- `allowed_tools: []` selects no built-in tools governed by the filter. On Claude this makes an MCP-only node: attach servers with the `mcp` field (see [Node Fields](#node-fields)). A Claude node that declares `skills` keeps the `Skill` tool even with `allowed_tools: []`, so leave `skills` unset on a node that must have only MCP tools. On Pi, an empty list does not mean the node has no tools, as explained below.
- If both are set on Claude or Pi, `denied_tools` wins: a tool named in both lists is removed.
- A Claude workflow node never has `ScheduleWakeup`, even when `allowed_tools` names it. The node's query ends with its turn, so a scheduled wake-up would never run.
- When neither field is set, the node uses the provider's default tool set. On Pi, setting only `denied_tools` does not start from that default set, as explained below.
- These node fields are supported on Claude and Pi. A node naming either on a provider without the `toolRestrictions` capability — Codex, which does not support per-call tool restrictions — fails the run before any node starts, naming the field. Every node that calls a provider is covered: an agent node, a node reached through a composed `include:` with `fan_out:`, and a `loop:` node, which sends the node's restrictions to its provider on every iteration. A node kind that never calls a provider — a `loop_group:`, an `include:` — names no requirement, so the loader warns that the field is ignored and the run proceeds.

On **Pi**, these lists filter only `read`, `bash`, `edit`, `write`, `grep`, `find`, and `ls` (case-insensitive). An empty allow list selects none of these tools; a deny list subtracts from the allow list, or from this full set when no allow list is given. Names outside this set produce a `pi.unknown_tools` warning and do not filter other tools. Explicit restrictions select from this set rather than Pi's configured `defaultTools`, so a deny-only node can gain built-ins its `defaultTools` leave out: with Pi's default four (`read`, `bash`, `edit`, `write`), `denied_tools: [bash]` gives the node `read`, `edit`, `write`, `grep`, `find`, and `ls`. List the tools you want in `allowed_tools` instead when the node must stay within its defaults.

`allowed_tools: []` does **not** restrict user Pi extension tools, and naming them in `denied_tools` does not block them. The lists also do not filter tools Archon adds separately: native tools such as `attention` when supplied, and `structured_output` when structured output is requested. Extensions remain user-owned Pi configuration. Remove or exclude unwanted extensions through [Pi's settings resources](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/settings.md#resources); see [Pi Extensions](/getting-started/ai-assistants/#extensions) for package and local-file controls.

### Inline sub-agents

Define Claude sub-agents directly in the workflow YAML, without authoring `.claude/agents/*.md` files. The main agent can spawn them in parallel via the `Task` tool, useful for map-reduce patterns where a cheap model (e.g. Haiku) briefs items and a stronger model reduces.

```yaml
nodes:
  - id: triage
    prompt: |
      Fetch open issues via `gh issue list ...`. For each issue, spawn the
      brief-gen sub-agent in parallel (one message, multiple Task tool calls)
      to produce a 2-3 sentence brief. Then cluster briefs for duplicates.
    model: sonnet
    allowed_tools: [Bash, Read, Write, Task]
    agents:
      brief-gen:
        description: Summarises a single GitHub issue in 2-3 sentences
        prompt: |
          You are concise. Read the issue provided in the caller's prompt.
          Return JSON { summary, primarySymptom, affectedArea }.
        model: haiku
        tools: [Bash, Read]
```

Keys:

- Agent IDs must be **kebab-case** (`^[a-z0-9]+(-[a-z0-9]+)*$`)
- Each definition requires `description` and `prompt`; `model`, `tools`, `disallowedTools`, `skills`, and `maxTurns` are optional
- Map is merged with any SDK-level agents and composes independently with native Claude `skills:` selection
- Claude only. A node naming `agents:` on a provider without the `agents` capability — Codex, and community providers that don't support inline agents — fails the run before any node starts, naming the field. A `loop:` node cannot name `agents:` at all: the loop's own provider call never applies the field, so a loop naming it fails to load on every provider, and `archon validate` reports it. A composed `include:` with `fan_out:` is judged on its body nodes' own providers when the run starts, and an `include:` whose target does not exist fails to load.

**When to use `agents:` vs `.claude/agents/*.md` files:**

- **`agents:` (inline)**: use when the sub-agent is specific to ONE workflow's needs. Keeps the workflow self-contained in a single YAML file; travels cleanly in PRs and forks.
- **`.claude/agents/*.md` (on-disk)**: use when the sub-agent is shared across multiple workflows OR the whole project (for example, a `triage-agent` used by several maintenance workflows). On-disk agents live outside workflow YAMLs and are picked up automatically by the Claude Agent SDK.

Both sources coexist: inline agents and on-disk agents are both available to `Task(subagent_type=...)` at runtime.

### Script tools

An agent node can offer its model named scripts as tools. The agent decides when to call one and reads the result in the same turn; Archon validates the call, runs the script and records it.

```yaml
nodes:
  - id: inspect
    prompt: Look up the checks of pull request $ARGUMENTS and say whether they are green.
    tools:
      lookup_checks:
        description: Get the check status of a pull request
        script: lookup-checks        # .archon/scripts/lookup-checks.ts
        input_schema:
          type: object
          properties: { pr: { type: integer } }
          required: [pr]
        output_schema:
          type: object
          properties: { green: { type: boolean } }
          required: [green]
        timeout: 30000
```

| Field | Type | Description |
|-------|------|-------------|
| `description` | string | What the tool does, as the model reads it. Required |
| `script` | string | A named script, resolved the way a `script:` node resolves one. In a pack it resolves inside the pack. Inline code is refused. Required |
| `input_schema` | object | JSON Schema of the call's arguments. Its root must be `type: object`. Required |
| `output_schema` | object | JSON Schema of the script's stdout. Required |
| `timeout` | number | Milliseconds one call may run. Without it a call runs until it exits or the run stops |
| `deps` | string[] | Dependencies, as on a `script:` node |

A tool name starts with a letter and holds up to 64 letters, digits, `_` or `-`. On Claude the model sees it as `mcp__archon__<name>`.

**A call runs the way a `script:` node runs**: the same script discovery, runtime, environment and execution backend. The arguments arrive as one JSON document on stdin, and stdout must be one JSON document that satisfies `output_schema`.

- Arguments that do not satisfy `input_schema` start no script. The agent gets an error and can correct the call.
- A script that exits non-zero, runs past its `timeout` or prints output that does not satisfy `output_schema` is also an error returned to the agent. It does not fail the node.
- A tool whose script cannot be found, or whose schemas cannot be compiled, fails before the model is called.

**A tool must be safe to rerun.** A retried attempt starts the node over and the agent makes its calls again; nothing is replayed from the earlier attempt, and a call that was running when the attempt stopped may have finished or not. Use tools to read: look something up, compute, check. Tools that write are not supported yet. The engine can stop a run from continuing automatically after a write whose outcome is unknown (see [a failure whose outcome is unknown](#a-failure-whose-outcome-is-unknown)), but a tool cannot yet be declared as one that writes, so a call cut off by a stop is not marked that way and a retried attempt may run it again ([issue 5230](https://github.com/coleam00/Archon/issues/5230)). Nothing stops a script from writing; a write in a tool is yours to make safe to repeat.

Each call writes one `script_tool_call` event on the run, with the tool name, the provider's call id, the status (`completed` or `failed`), the input, and the output or the error. Credential values the script could see are removed from the event. The node's own output is whatever the agent answers; a tool result is not added to it.

On Pi, a tool named like a tool Pi already offers the node (`read`, `bash`, or `structured_output` on a node with `output_format`) is refused before the model is called. Rename the tool.

## Durable waits

A `wait:` node records its condition in the workflow run, changes the run to `paused`, and returns the worker slot. Time and event waits carry an absolute deadline and resume through the ordinary DAG resume path when it arrives, enforced by the process that owns the run (see below). An attention wait has no deadline: it needs attention until someone answers it, and the answered run continues on its own. Restarting Archon preserves every kind.

Declare exactly one condition:

```yaml
nodes:
  - id: cool-down
    wait:
      duration_ms: 3600000

  - id: maintenance-window
    depends_on: [cool-down]
    wait:
      until: "2026-08-25T22:00:00Z"

  - id: checks
    depends_on: [maintenance-window]
    wait:
      event: checks.complete
      deadline_ms: 86400000

  - id: rerun-checks
    depends_on: [checks]
    wait:
      attention: >-
        Re-run the failed external check, then answer with what you found.
```

- `duration_ms` starts once, then persists the resulting absolute time. An early manual resume pauses again against the same time; it does not restart the duration.
- `until` accepts an ISO-8601 timestamp after `$node.output` substitution.
- `event` requires `deadline_ms`. If no matching signal arrives by the deadline, the node completes with `status: expired`; event waits cannot remain open forever.
- `attention` is a non-empty question the run needs answered. The message can reference node outputs, enclosing loop scopes (`$LOOP_PREV`) and `$INPUTS`; other workflow variables such as `$ARTIFACTS_DIR` stay literal. It takes an optional `form` and, for some forms, `options`; see [Attention waits](#attention-waits).
- `duration_ms` and `deadline_ms` are capped at 1000 years so their persisted RFC3339 timestamps always remain executable.

A satisfied time or event wait produces the fixed structured output `{ status, waited_ms, event?, payload? }`. `status` is `satisfied` or `expired`. An attention wait's output is its answer, in the shape its form fixes. Downstream `when:` or `until_bash` wiring can branch without parsing prose. `output_format`, `retry`, and `always_run` cannot be set on a wait; the engine owns its output and continuation lifecycle.

### Attention waits

An attention wait pauses until someone answers it, in the form it declares. For several independent questions in one pass, [fan out one child per question](#several-independent-questions). Archon does not route the question or care who answers: a person in the console, an agent through the CLI, or a handler workflow all use the same answer channel.

```yaml
  - id: ask
    depends_on: [plan]
    wait:
      attention: "$plan.output.question"
      form: select                       # message (default) | approval | select | multi_select
      options:                           # select and multi_select only
        - id: use-main
          label: "Base on main"
          does: "Rebases the branch onto main."   # optional; shown with the option
          value: { base: main }                   # optional, select only; returned with the answer
        - { id: use-dev }
      other: true                        # optional, select only; adds a free-text "other" option
      recommendation:                    # optional; select and approval only
        option: use-main
        why: "Main already has the fix."
        confidence: high                 # optional: low | medium | high
      labels:                            # optional; values may use runtime references
        about: "$plan.output.topic"
```

| Form | Answer accepted | The next node reads |
|---|---|---|
| `message` | free text, which may be empty | `{ text }` |
| `approval` | `approve` or `reject`, plus optional text | `{ decision, text }` |
| `select` | exactly one declared option id, plus optional text | `{ decision, text, value? }` |
| `multi_select` | one or more distinct declared option ids, plus optional text | `{ decisions, text }` |

- `options` is required for `select` and `multi_select` and a load error on the other forms. Option ids are unique and kebab-case; `label` is display text only.
- An option may say what choosing it does in `does`, which every surface shows with the option. A `select` option may also carry `value`, any JSON value. The engine never interprets it, and no console, CLI text or chat surface renders it, but it is part of the wait: the JSON attention output (`--json`), the API and the run record return it with the options, so do not put secrets in it. When the answer chooses that option, the wait's output includes its `value` unchanged, so the next node reads what the choice means as `$ask.output.value` instead of looking the id up again. An option without `value` leaves the output as `{ decision, text }`. Read `value` whole, for example as a script binding; its fields are not declared in the wait's output contract, so `$ask.output.value.<field>` is a load error. `value` on a `multi_select` option is a load error.
- `other: true` adds one option with the reserved id `other` after the declared options of a `select` wait, for "none of these; here is what to do instead". An answer that chooses it is refused on every surface unless it carries non-empty text. The next node reads `{ decision: "other", text }`: `decision` is the literal `other`, `text` is the instruction, and there is no `value`. The option appears in the persisted wait, the attention queue item (which also carries `other: true`), the CLI and the console like a declared one. A chat plugin's notice offers only the declared options as controls, because a control sends no text, and its CLI answer commands (`cliAnswer`) say how to answer in your own words: `archon workflow answer --ref <run-id>:<occurrence> --choose other --text <text>`. A declared option with the id `other` on the same wait is a load error, or a node failure when the options are a reference; without `other: true`, `other` is an ordinary id and needs no text. `other: true` on another form is a load error. A recommendation cannot name the reserved option. An Archon binary from before `other` reads such a wait as a plain `select` and accepts `other` without text, so answer it with a binary that knows the field.
- `recommendation` names the option the workflow recommends, `why`, and optionally a `confidence` of `low`, `medium` or `high`. It is valid on `select` and `approval` waits (where it names `approve` or `reject`). A recommendation of an option the wait does not offer is a load error. The console, the CLI and the conversation's pause notice show it ahead of the choices. The answer may choose any declared option; [`answer --recommended`](/reference/cli/#workflow-answer) chooses the recommended one.
- `options` may instead be one whole reference to an upstream output, `options: "$plan.output.options"`, and so may `recommendation`, `recommendation: "$plan.output.recommendation"`. A reference is read when the wait pauses and must pass the same rules as its literal form, and the resolved recommendation must name a resolved option. If it does not, the wait node fails with an error naming the producer; it never pauses with a question nobody can answer. For plain-property declarations in the producer's `output_format`, the loader also checks that an options field is an array of `{ id, label?, does?, value? }`, where `value` may have any type. When the options declaration uses `allOf`, `anyOf`, or `oneOf` along its field path, in its items, or in an item property, its declared path is checked at load and its option shape is checked at runtime. Composition in unrelated fields does not bypass the plain-property check.
- `form` is always a literal, because it fixes the node's output contract, so a strict `$ask.output.decision` reference is checked at load time.
- An undeclared option is refused on every surface. In the `approval` form `reject` is an answer like any other and never cancels the run; wire `cancel:` with `when: "$ask.output.decision == 'reject'"` if a rejection should end it.
- `labels` is an optional flat map of strings, resolved when the wait pauses. The engine gives labels no meaning; your own handler workflows select items in the [attention queue](/getting-started/operate/) by them. The wait's `wait_started` event records the labels it opened with, which is what [`archon workflow attention --count-by … --since …`](/reference/cli/#workflow-attention) counts, including waits already answered.

Answer by the wait's ref, `<run-id>:<occurrence>`, with [`archon workflow answer --ref`](/reference/cli/#workflow-answer), `POST /api/attention/answer`, chat, or the console. The ref names the pause, so an answer that targets an earlier pause of the same run is refused. The answer is recorded with the surface it came through and the time (`answeredVia`, `answeredAt` on the wait, and a `wait_answered` event). The run stays `paused` until a continuation host (`archon serve`, or `archon workflow wake`) continues it, or `archon workflow resume --run <run-id>` continues it by hand. Only one host executes each continuation.

On the first answer, an attention wait compares its current message, form, options, and recommendation with the question it paused on. If they changed, it discards the old answer and asks a fresh question. After this one re-ask, the next answer is accepted without comparing the question again, even if it changed. This bound prevents a question built from a value that changes on every resume from blocking the run forever. Loop-owned questions use the paused iteration's body outputs and saved loop reference values without repeating body work. Older loop waits without saved loop references can still resume when their question does not use those references; otherwise validation fails with a restart explanation. An older Archon binary can strip the saved references when writing the wait, so keep the newer binary for runs using this protection. An older binary also cannot read a wait whose options declare `does` or `value`: it reports the run as unreadable rather than answering it, and if it continues the run it asks the wait again, dropping an answer the newer binary recorded. Answer and continue such a wait with a binary that knows these fields.

A wait paused before attention waits took answers has no pause id. It reads as a `message` wait, takes no answer, and continues with `archon workflow resume --run <run-id>`. A bare resume also completes any `message` wait, with empty text; the other forms refuse it until they are answered.

Before forms existed, an attention wait produced `{ status, waited_ms }`. It now produces only its answer, so a workflow that reads `status` or `waited_ms` from an attention wait fails to load; read `text` instead. A run paused at such a wait usually resumes from the workflow source it captured, which still reads the old fields, so it cannot resume: abandon it and start a fresh run of the edited workflow.

A run paused at an event wait shows the ref of that wait: `event_wait_ref` in `archon workflow get --json`, `workflow status --json` and the run over HTTP, and a `signal it with:` line in their text and in the run's pause output. The ref is the run id and the wait's occurrence (`<run-id>:<pause-id>`; an event wait an older version recorded without a pause identity has no ref and takes only abandon), so a ref to an earlier wait of the same run cannot signal a later one, even when the event and deadline repeat. Signal it with [`archon workflow signal --ref <ref>`](/reference/cli/#workflow-signal), or through the authenticated API:

```bash
curl -X POST http://localhost:3090/api/wait/signal \
  -H 'Content-Type: application/json' \
  -H 'X-Archon-User: <trusted-user-id>' \
  -d '{"ref":"<event_wait_ref>","data":{"conclusion":"success"}}'
```

Use a Better Auth session cookie instead of `X-Archon-User` when browser authentication is enabled. The header is only for a trusted reverse proxy or loopback client; an auth-disabled local install can omit it. `data` is optional and becomes the wait's `payload`. The signal and its audit event are committed together. A ref whose wait was already signaled, expired, or ended is refused as `item_closed`, one to an earlier wait of a run now at another as `item_moved`, and one to a pause that is not an event wait as `not_event_wait`; nothing is written.

The process that owns the run enforces a `duration_ms`/`until`/`event` deadline itself, and notices a signal, while it is alive. A run `archon workflow run` started and still follows needs no server either: at the wait's deadline the follower starts a detached pass of `archon workflow wake`, which continues the run, and another after the engine's retry time if that pass is refused, for example for a full resource. A run started with `--no-follow` on a CLI-only install continues through a wake job or `archon serve`. If the owner has exited, [`archon workflow wake`](/reference/cli/#workflow-wake) resumes due and signaled waits without a server; a running `archon serve` performs the same scan automatically unless started with `--no-wake`. The signal records the event; `archon workflow signal` then tries to continue the run at once in its own process. A signal sent over HTTP is continued by the server's scan, or, on a server started with `--no-wake`, only recorded: `archon workflow wake`, a watch, the wake job or another server then continues the run, and the response's `continuation` says whether one is known to run ([API reference](/reference/api/#attention-queue)). The same scan continues an attention wait that was answered without being resumed, for example through `--json`. A run can always be advanced by hand with `archon workflow resume --run <run-id>`. An event wait an older version recorded without a `pauseId` cannot be signaled and is not continued on its deadline: attention lists it as needing the operator, who abandons it. Slot release and automatic continuation also check `pauseId`, a fresh UUID for each new deadline wait.

A wait may be the sole terminal sink in a `loop_group` body. Archon then escalates the persisted cursor to the group and rechecks the group's completion condition after the wait completes. `max_iterations` still bounds uninterrupted autonomous iterations, but continuing past a terminal `attention` wait (an answer) permits one fresh iteration even after that bound; each further probe needs another answer. The next iteration reads the answer as `$LOOP_PREV.<wait-id>.output`. A non-terminal body wait is rejected because resuming a partial iteration would otherwise require replaying already-completed sibling work. A terminal `attention` wait is read past for the group's output, so `$group.output` is the work the wait depends on; see [Pausing to ask inside the body](/guides/loop-nodes/#pausing-to-ask-inside-the-body). Waits below more than one nested `loop_group` boundary are not supported.

Durable waits are not supported in container-isolated workflows. The server cannot reconstruct the CLI-owned container context needed for an automatic continuation, so Archon rejects this combination before creating the run. Automatic quota-window continuation is likewise skipped for container runs.

YAML declares the engine-visible coordination condition; computation stays in a `bash:`, `script:`, or `prompt:` node whose structured output can feed the wait.

## Retry Configuration

**AI nodes** (`command:`, `prompt:`) and each `loop:` iteration automatically retry on **transient** errors (failures the provider reports as transient, rate-limited or overloaded, and timeouts) using a default configuration: **2 retries** (3 total attempts), **3 s base delay** with exponential backoff. You will see a platform notification before each retry attempt.

**Deterministic nodes** (`bash:`, `script:`) do **not** auto-retry: they run exactly once unless you add an explicit `retry:` block. This keeps side-effectful scripts (deploys, `gh` mutations, external CLIs) from being silently re-run on a transient-looking failure; opt in per node when re-running is safe. `loop_group:` does not accept `retry:`; configure retries on its body nodes.

A `loop:` policy retries the failed iteration, without advancing `max_iterations` or replaying earlier iterations. Its retry budget resets after each successful iteration. Without a declaration, it keeps the same defaults as other AI nodes. Loops accept omitted `on_error`, `transient` or `schema_unmet`; `on_error: all` is rejected, so unknown, fatal and output-contract failures never gain retries. With `on_error: schema_unmet`, an iteration whose output did not meet its schema runs again, and transient failures still retry as under `transient`; unknown failures are not retried.

To enable or customise retry, add a `retry:` block:

```yaml
nodes:
  - id: flaky-node
    command: flaky-command
    retry:
      max_attempts: 3       # 3 retries = 4 total attempts
      delay_ms: 5000
      on_error: transient

  - id: aggressive-retry
    prompt: "Summarise the output"
    retry:
      max_attempts: 4       # 4 retries = 5 total attempts
      on_error: all         # Retry even non-transient errors (use with caution)

  - id: check
    prompt: "Check the change and report a verdict"
    output_format: { type: object, properties: { verdict: { type: string } }, required: [verdict] }
    retry:
      max_attempts: 1
      on_error: schema_unmet  # Also retry a final output that did not meet its schema

  - id: iterate
    retry:
      max_attempts: 1
      delay_ms: 0            # No wait for ordinary transient failures
    loop:
      prompt: "Finish the task"
      until_bash: "bun run test"
      max_iterations: 5

  - id: deploy               # bash/script only retry when retry: is set
    bash: "./deploy.sh"
    retry:
      max_attempts: 3
      delay_ms: 5000
      on_error: all
```

### Retry Fields

`retry:` is required to enable retry on `bash:`/`script:` nodes; on `command:`/`prompt:` nodes and `loop:` iterations it customises the defaults below. Whenever `retry:` is declared, `max_attempts` is required.

| Field | Type | Default (AI nodes) | Constraints | Description |
|-------|------|--------------------|-------------|-------------|
| `max_attempts` | number | `2` | 1–5 | Number of retry attempts (not including the initial attempt). `1` = one retry (2 total attempts). No default on `bash:`/`script:`: omitting `retry:` means a single attempt |
| `delay_ms` | number | `3000` | 0–60000 on loops; 1000–60000 otherwise | Base delay in ms before the first retry. Doubles each attempt (exponential backoff) |
| `on_error` | `'transient'` \| `'schema_unmet'` \| `'all'` | `'transient'` | | Which errors trigger a retry; each value retries everything the one before it does. Loops accept `'transient'`, `'schema_unmet'` or omission. `'transient'` = transient, rate-limited and capacity failures and timeouts only. `'schema_unmet'` = also a final output that did not meet its `output_format` schema, without retrying unknown failures; it keeps the transient retries and does not mean "only this class". `'all'` = also unknown failures, including any non-zero `bash:`/`script:` exit (FATAL failures such as auth, config errors and cancellation are never retried regardless) |

### Error Classification

Archon sorts a failed attempt into one of four buckets before deciding whether to retry. The bucket comes from the kind of failure Archon recorded, never from the error message. For a provider error, the provider picks the bucket through the typed failure class it reports on its result, taken from its SDK's structured signals (error codes, HTTP status fields, typed exceptions), never from the error text. Pi is the one exception: its SDK publishes no status field, but on many paths writes the HTTP status at a fixed place at the start of the error text (`429: …`, or `<provider> API error (429): …`). The Pi adapter reads only a status in one of those two forms and reports the typed class it justifies; the engine consumes that class, and the words around the status are never read. Error text that starts any other way gives Pi no class:

| Bucket | Provider failure classes | Retried by default? |
|--------|--------------------------|---------------------|
| **FATAL** | `auth`, `quota_exhausted`, `budget_exceeded`, `misconfigured` | Never (even with `on_error: all`) |
| **TRANSIENT** | `transient`, `rate_limited`, `overloaded` (rate limits and capacity get longer retry budgets) | Yes |
| **SCHEMA_UNMET** | `schema_unmet`: the provider's own structured-output attempts ended without output meeting the schema | No (unless `on_error: schema_unmet` or `all`) |
| **UNKNOWN** | `unknown` | No (unless `on_error: all`) |

A `quota_exhausted` failure is never retried in the same window, but when the provider reports when the limit resets, the run [waits until that reset](/reference/configuration/#workflow-attention-and-continuation-settings) instead of failing.

`misconfigured` means the setup must change before the node can succeed: a bad proxy URL, a missing or too-old CLI, an unknown model, an unreadable checkout or provider MCP config file, or a declared MCP server that cannot connect. Fix the configuration and run again. A host-local read failure in captured home MCP config pauses the existing run for continuation on a host that can read it; see [MCP servers](/guides/mcp-servers/).

Capacity failures (`overloaded`) get at least five retries: six provider attempts with delay centers of 45, 90, 180, 300 and 300 seconds. Each delay has ±50% jitter; the 300-second cap applies before jitter, so a wait can reach 450 seconds. The nominal total wait is 15 minutes 15 seconds, excluding provider execution time. Node `delay_ms` does not change this schedule, including a loop policy with zero delay. The larger budget applies only while the current failure is capacity; ordinary transient failures keep their own budget. Rate limits keep their existing five-retry minimum and flat 45-second delay with ±50% jitter; once a rate limit occurs, that larger budget remains for the rest of the iteration or node attempt sequence. A rate limit that still refuses the node after those retries does not fail the run: the run pauses on the provider-limit wait (attention queue kind [`usage_limit`](/getting-started/operate/)) and continues from that node by itself.

Each retry wait is logged and recorded as `node_retry_scheduled`, with the node path, class, one-based retry attempt, effective budget and delay; loop retries also record the iteration. The failed attempt keeps its own record (`node_failed`, or `loop_iteration_failed` for a loop iteration), but the scheduled retry after it leaves the node running, not failed: a run cancelled or interrupted during the wait shows the node as running, and resuming an interrupted run runs it again. Exhaustion preserves the provider failure and message. These are retry delays, not a deadline that ends a run.

Claude's typed `overloaded` code and Codex's `serverOverloaded` map to `overloaded`. Generic server errors and HTTP 503 do not establish capacity: Pi classifies a 503 as `transient` like any other 5xx, and capacity-looking prose stays `unknown`.

Every built-in provider reports a typed class:

- **Claude** reports every class, from its SDK's error codes, result subtypes, HTTP status, process-exit fields and the reason Claude Code gives when it refuses to start. A sign-in the organization rejects or has ended, and an account that must first accept updated Consumer Terms, is `auth`. A configuration problem is `misconfigured`: an invalid proxy URL, a launch option that managed settings refuse, a CLI below the minimum version, invalid managed settings, a provider the managed settings disallow, an unusable temp or working directory, a missing shell tool, bypass permissions as root, an unknown model, a Claude Code executable that is missing or cannot launch, an unreadable MCP config file, a declared MCP server that cannot connect, a declared skill Claude cannot reach, a named plugin that is not installed or that Claude Code cannot list, or a session whose loaded plugins do not match the node's `plugins:`. Claude reports `schema_unmet` when its SDK gives up on structured output (result subtype `error_max_structured_output_retries`).
- **Codex** reports a failed turn from Codex's own error code: `auth` for missing or rejected credentials, `quota_exhausted` for a used-up usage limit (with `resetAt` when Codex reports a full window) and for a reached OpenAI API key, project or organization spend cap (never with `resetAt`: the run fails without a retry or a scheduled wait, and you resume it once the spend limit is raised), `rate_limited`, `overloaded` for capacity exhaustion, `transient` for a dropped connection or a Codex process that exits mid-turn, and `budget_exceeded` for Codex's session budget. It reports `misconfigured` when its binary cannot be found or run (a bad `CODEX_BIN_PATH` or `codexBinaryPath`, no binary in a compiled install, a file that is not executable or built for another architecture), when the Codex process exits before answering anything (a binary without `app-server`, or one that rejects a flag; its stderr is the evidence), when Codex reports the node's model as not found for the account (`modelNotFound`; choose another model), or when its MCP config file cannot be read. A workflow node is also `misconfigured` when a declared MCP server cannot connect, when a named plugin is not installed, when its `mcp:` file reuses a server name from the Codex config, or when Codex reports a live MCP server the node did not declare. Every other failure is `unknown`, including a thread that can no longer be resumed.
- **Pi** reports `misconfigured` when a node has no model, the model ref is malformed, or the model is not in Pi's catalog, and `auth` when it has no credentials for the model's provider. Pi may already have retried a failed request inside its own agent loop (see [Pi retries inside its own runtime](#pi-retries-inside-its-own-runtime)). The turn reaches Archon as a stop reason and message text. When that text starts with an HTTP status in one of the two forms above, the turn is classified from the status alone, through the same status table Claude uses: `auth` for 401/403, `rate_limited` for 429, and `transient` for any 5xx. Every other Pi failure is `unknown`, including a dropped connection, which Pi's SDK reports as text with no status, and an error whose SDK text starts some other way even when the response was a 429 or 5xx: a Google Generative AI error, for one, starts with its JSON body. A used-up usage limit that returns 429 with the status at the start of its text is `rate_limited`, so once the node's retries are spent it can take [the rate-limit wait](/reference/configuration/#workflow-attention-and-continuation-settings); Pi reports no reset time, so it cannot be `quota_exhausted`.

Set `on_error: schema_unmet` on a node that should retry a final output that did not meet its schema, and `on_error: all` on one that should also retry `unknown` failures.

#### Failures the engine detects

Archon puts a failure it detects itself in a bucket by its kind:

| Failure | Bucket | Retried by default? |
|---------|--------|---------------------|
| A timeout: an AI node's `idle_timeout`, or a `bash:`/`script:` node's `timeout` | TRANSIENT | Yes. Each retry of a hung AI node can wait another full `idle_timeout` |
| An AI provider stream that ends without any output | TRANSIENT | Yes |
| A `bash:`/`script:` node that exits non-zero or cannot start | UNKNOWN | No (unless `on_error: all`). What the script printed does not matter |
| An AI node's or `loop:` iteration's structured output that fails its `output_format` after reasks, no schema-valid structured output at all, or a reply the provider stopped at its output-token limit (never asked again) | SCHEMA_UNMET | No (unless `on_error: schema_unmet` or `all`) |
| A `bash:`/`script:` node's stdout that fails its `output_format` | no bucket | Never |
| A config error: a missing command file, a bad input reference, an `output_format` that cannot compile | FATAL | Never |
| A cancelled node | FATAL | Never |
| A provider error without a typed class | UNKNOWN | No (unless `on_error: all`) |
| A failure recorded as `outcome_unknown`: the node may have had a side effect whose outcome Archon cannot know | FATAL | Never. See [A failure whose outcome is unknown](#a-failure-whose-outcome-is-unknown) |

A failure recorded before Archon stored failure kinds counts as UNKNOWN.

#### Pi retries inside its own runtime

Pi retries a failed model call itself before Archon sees the failure. Archon reads Pi's settings from `~/.pi/agent/settings.json` and the project's `.pi/settings.json`, and does not change them:

| Pi setting | Default | Effect |
|------------|---------|--------|
| `retry.enabled` | `true` | Pi retries a turn whose error text matches its own list of transient errors (overload, rate limit, some server errors, network failure, timeout) |
| `retry.maxRetries` | `3` | Retries per turn |
| `retry.baseDelayMs` | `2000` | First delay, doubling each retry (2s, 4s, 8s) |
| `retry.provider.maxRetries` | `0` | A separate HTTP-level retry, in the Anthropic, OpenAI, Azure and Google adapters, that reads the status code and honors `Retry-After`. Off by default |

See Pi's [settings reference](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/settings.md#network-and-retries) for the full list. Pi decides what to retry by matching the error text against its own list of patterns, not by status alone: it retries 429 and some 5xx responses, never a quota or billing rejection even when it arrives as a 429, and the list changes with Pi releases. A failure that Pi does not retry, or that outlasts its retries, reaches Archon with the class described in [Error classification](#error-classification). When its text starts with a 429 or 5xx status in one of the forms Pi reads, the node's own retry budget applies, and past that budget a `rate_limited` failure follows [the rate-limit wait](/reference/configuration/#workflow-attention-and-continuation-settings). When it does not, the failure is `unknown`. A failure whose text carries no status, such as a dropped connection, stays `unknown`, and Archon does not retry it again unless the node sets `retry: { max_attempts: 2, on_error: all }`. Neither `loop:` nor `loop_group:` can opt in: the first rejects `on_error: all` and the second accepts no `retry:` block, so an `unknown` failure there is never retried. Node retries multiply with Pi's: with Pi's defaults and `max_attempts: 2`, the failing model call can be sent up to 12 times (3 node attempts × 4 Pi attempts each), and each node retry also repeats the model calls the node made before it failed. To leave retrying to Archon alone, set `"retry": { "enabled": false }` in Pi's settings.

### One retry layer

The node retry is the only retry Archon adds, with one exception: when the provider reports that the session a node resumed no longer exists, the engine makes a single fresh-session attempt (see [When a resume can't be restored](#when-a-resume-cant-be-restored)). Each provider makes one attempt per call and reports a typed failure, and the engine decides whether to try again. Before each retry the conversation receives a notice such as ``Node `node-id` failed with transient error (attempt 1/3). Retrying in 3s...``. A vendor's own client may still retry a single API request inside one attempt, such as Claude Code's API retries or Pi's `retry` setting. When every node retry is spent, the run fails; resuming it is your choice (see [DAG Resume on Failure](#dag-resume-on-failure)).

## Run budgets

`budget:` caps how much work and money one run may consume in total. It is not a concurrency
limit: `fan_out.max_parallel` controls how many things run at once, while a budget controls how
much runs overall. There is no default; a workflow without `budget:` runs exactly as before.

```yaml
budget:
  max_work_units: 20   # positive integer
  max_spend_usd: 5     # positive number, USD
```

Declare either ceiling or both. A malformed block, including a misspelt key, is a load error,
so a typo never silently means "no ceiling".

**What counts.** One work unit is one started attempt of a `prompt:`/`command:` node or a
`bash:`/`script:` node. Each retry is another attempt. Waits and `cancel:` nodes do no work and consume nothing. Spend is the
cost the provider reports for each AI attempt; `bash:` and `script:` nodes cost nothing.

**Refusal.** Before an attempt starts, the engine checks the ceilings. Once a ceiling is
reached, it does not start the attempt: the run fails with exit reason `budget_refused`, a
`run_budget_refused` event recording the reason, the refused node, the limits and what was
consumed, and a message naming the node that was not started.

**Bounded overshoot.** The check happens before an attempt, so an attempt already running
finishes. Work units are exact, even across a parallel layer. Spend can exceed `max_spend_usd`
by the cost of the attempts that were already running when the ceiling was crossed.

**Providers that cannot report cost are refused before the run spends.** With
`max_spend_usd`, every node that can call a provider must resolve to one whose
`costReporting` capability is true. Otherwise the run is refused at start, before any node
runs, and `archon validate workflows` reports the same error. Every such node counts,
including one on a `when:` branch the run may not take. The refusal names the node and its provider.

**Unknown cost is not zero.** With `max_spend_usd`, every AI attempt must also report a
complete cost. The run fails as soon as one does not, before later work starts:

- Claude after resuming a session that an earlier process created, which reports no cost for
  that query;
- an attempt where only some provider calls reported cost (for example a structured-output
  retry), recorded on the node as `spend.costUsd.partial: true`;
- an attempt that started and never finished, such as one interrupted by a crash or Ctrl-C;
- an attempt that failed with a provider error that reports no cost, such as a Claude rate
  limit, overload or startup timeout. The failed attempt may already have made billed calls,
  so the run fails instead of retrying the node.

Use `max_work_units` alone for providers that do not report cost, or when a failed attempt
should be retried rather than end the run. Unknown cost is still
recorded, but it does not refuse the run.

**Resume.** The totals are rebuilt from the run's own durable records each time the run
resumes, so a resumed run continues from what it already consumed. A run refused for
exhaustion refuses again on resume: the ceiling comes from the run's captured workflow source,
not from the YAML on disk. Start a new run with a higher ceiling to continue.

**Supported shapes.** A budgeted workflow may not contain `loop:`, `loop_group:`, `workflow:`
(with or without `fan_out:`), or `include:` with `fan_out:`, including any reached through
`include:`. The budget does not count their work yet, so the workflow fails to load instead.
An included workflow's own `budget:` is dropped with the run-owned-field warning; the composing
run's budget governs every node.

**Node-level `maxBudgetUsd`** applies alongside a run budget: it caps one Claude node, while
`budget:` caps the whole run. On a provider that cannot enforce it, the run is refused before
any node starts.

## DAG Resume on Failure

When a `nodes:` (DAG) workflow fails, the prior run stays in the database as a candidate for resume. Resume is **explicit**: you opt in by flag or button.

**How to resume:**

- **CLI**: `archon workflow resume --run <run-id>` continues that run: a failed or paused one, or one its killed process left `running`. Find the id with `archon workflow runs`. See the [CLI reference](/reference/cli/#workflow-resume) for what it checks before resuming a `running` run.
- **Chat**: Answering a _paused_ workflow in chat (a Slack decision button, or the chat agent's `attentionAnswer` tool) continues it from where it left off. An answer given through `attentionAnswer` is recorded in the turn; a continuation host continues the run afterwards. Chat has no typed resume command; the chat agent resumes a run with its `runResume` tool, as `archon workflow resume` does. For a prior **failed** run, `/workflow run <name>` does **not** silently resume: it shows a prompt offering three choices: resume it (`archon workflow resume --run <id>`), abandon it (`archon workflow abandon --run <id>`) and run fresh, or start fresh anyway. Pass `--force` to skip the prompt: `/workflow run <name> --force <args>` always starts a fresh run. Each failed or paused run of that workflow in the conversation is a candidate to continue, except a run waiting for attention or a run with no working path, which never counts. When two or more candidates remain, `/workflow run <name>` continues none of them: it lists them with the `archon workflow resume --run <id>` command for each, and `--force` to start fresh.
- **Web UI**: Open the failed run in the console and use **Resume** in the run detail action bar.

**What happens on resume:**

1. The CLI / orchestrator takes the run it was named, loads its `node_completed` events and private addressable-session handles, then transitions the row back to `running`.
2. Completed nodes are skipped; only failed and not-yet-run nodes are executed. Failed nodes are retried when the failures are what stopped the run: resuming a **failed** run, or continuing after a provider-limit pause or a released source. A run that paused at a node that waits on purpose (an attention, time or event wait, or a child it is blocked on) instead replays the failures from before that pause when it continues, so a node the run had already moved past does not run again.
3. You receive a platform message like: `Resuming workflow — skipping 3 already-completed node(s).`

**Crashed servers / orphaned runs**: Archon does **not** auto-fail `running` rows on server startup, because that would kill workflows actively executing in another process (CLI, adapter). If a server crash leaves a row stuck as `running`, it remains visible in the console run list. To continue it, run `archon workflow resume --run <run-id>`: it resumes the run when no owner answers for it on this host, and refuses, naming the owner, when one does. Do not cancel or abandon it before resuming: both mark it `cancelled`, which cannot be resumed.

To stop or discard a run instead:

- **Web UI cleanup**: open the run and use **Cancel** in the run detail action bar. When no owner answers, Cancel refuses, shows what the run recorded, and offers **Abandon**; use it to discard the run after verifying the owner is gone.
- **CLI orphan cleanup**: after verifying the owner is gone, use `archon workflow abandon --run <run-id>` to discard the run.
- **Live detached CLI run**: use `archon workflow cancel --run <run-id>` (or Cancel on any surface) to stop the exact run's owner before marking it `cancelled`; see the reaped-leader exception under [Bash and script node timeouts](#bash-and-script-node-timeouts).

Plain `archon workflow run` never resumes implicitly.

> Not to be confused with `archon workflow cleanup --days <n> --yes`, which **deletes** old terminal runs (`completed`/`failed`/`cancelled`) from the database for disk hygiene. It does not transition `running` rows.

**Session context on resume**: Handles required by an explicit `context: { resume: node-id }` selector are restored for completed nodes, including every completed node that itself resumed a source and a completed loop group's owner sessions, so a resumed run continues the same [chain of resumers](#chains-of-resumers). The ambient sequential cursor is not reconstructed; a downstream node that relies on implicit inherited context should use an explicit selector or re-read durable artifacts. A failed AI node starts a new provider session when resume runs it again, so the reading and tool calls it had already made before the failure are repeated; resume does not replay its in-progress conversation. A node that must not repeat that work has to leave what it learned in durable artifacts and re-read them.

**Fresh start**: If zero nodes completed in the prior run, Archon starts fresh (no nodes to skip).

### A failure whose outcome is unknown

A node failure can record the kind `outcome_unknown`: the node may have had a side effect (a write, a call that timed out after sending) and Archon cannot know whether it happened. No built-in node records this kind yet; a node that writes through a tool is the intended first use.

A node whose latest stored record cannot be read is an unknown outcome too. A record whose data is not JSON, or is JSON that fails the record check, says only that the node started, completed or failed, not what it did, so Archon cannot know whether its side effect happened either. The rule below treats it the same way: the run's terminal record and run views show the node as failed with failure kind `outcome_unknown`, whatever the row's type, and the messages that name it say its stored record could not be read and that resuming runs it again. A run that had already failed for another reason gets stop reason `outcome_unknown` when a continuation by itself (a scheduled resume, or a parent driving the run again as its child) finds such a node and is refused, so `archon workflow attention` lists it from then on. Each such row is logged once per read as `workflow.event_data_unreadable`, with the run id, the step name, the data's length and the error's name, never the data. A later readable record of the node replaces it; the unreadable one then only marks the run's cost partial.

The rule: while a run holds a live unknown outcome, nothing continues it by itself. A node's failure is live while its latest stored record is that failure, unless it sits in a composed fan-out whose join, in the same loop round, completed after it (`join: all_done` absorbs a failed instance, as today).

- The node is never retried, whatever its `retry.on_error` says.
- When a node fails over a live unknown outcome it owns, the walk it ran in starts nothing more: no queued node of the same layer and no later layer, an `always_run` node or one with `trigger_rule: all_done` included. At the top level Archon stops the nodes still running beside it, then fails the run with stop reason `outcome_unknown`. Inside a `loop_group` body or a composed fan-out instance, the body or instance ends there and its aggregate fails over it.
- A node owns its own record and the records of what ran under it: the body of the `loop_group` it is, and the instances of the composed fan-out it is. Another node's record does not stop its walk. So a node that fails ordinarily while an instance of a running `join: all_done` fan-out holds such a failure records an ordinary failure (stop reason `node_error`), and a resume by hand past an ordinary failure still reaches the uncertain node and runs it again.
- A pause that a parallel `wait:` of the same pass published does not survive: the pass fails the run, not leaves it paused.
- Every claim that would continue the run by itself is refused while the run holds a live unknown outcome anywhere: a timed or event wait coming due, an answered attention wait, a source release, and a parent continued after the child it waited on. A run whose sibling's source is unreadable is failed instead of released. A node that fails this way after a provider usage limit fails the run before it waits.
- A process can stop between storing such a failure and failing the run (a crash, a kill, a full disk), leaving the run paused at a parallel wait or source release. The next continuation pass that comes due for it fails it with stop reason `outcome_unknown`, as its pass would have, but only while the run still carries that pass's claim. A run left failed with a scheduled resume, which an older binary wrote, has the schedule dropped instead.
- `archon workflow attention` lists the failed run as `stopped`, naming the nodes whose outcome is unknown, also when it is a child run or has no item, until it is resumed or abandoned. A new run on its item does not close it.

The operator decides what happens next: check what the node did, then resume the run with `archon workflow resume --run <run-id>`, which runs the failed node again when the pass reaches it, or discard it with `archon workflow abandon --run <run-id>`. The unknown outcome never refuses a resume by hand; the usual admission checks (the item, the run limit, a busy resource) still apply. Only that resume by hand runs an uncertain node again: a continuation by itself never does, and a join it recomputes gets back the failure its own join absorbed instead of running that instance again.

What each aggregate does with a node or instance that fails this way:

| Where it fails | What happens |
|---|---|
| A composed fan-out instance under `join: all_success` | The fan-out node fails once its instances finish, and the run ends with the reason |
| A composed fan-out instance under `join: all_done` | A failed instance, as today: the other instances run, the join completes with the `archon_failed` marker in that slot, and the run goes on. A later failure is reported as any failure. A later pass that recomputes the join (its cached result went stale) gets that instance's recorded failure back and does not run it again. An instance whose failure only an inner fan-out's join absorbed runs again, so its ordinary failure is retried |
| A `loop_group` body node | The body starts nothing more, the group fails, and the run ends with the reason. A loop group that completes over the failure still holds it |
| A child run of a `workflow:` node or fan-out | The child run ends with the reason, and attention lists the child. The parent treats it as any failed child. A parent continued by itself does not drive that child again; a parent resumed by hand does |

This is separate from `retryable: false`, which a `bash:`/`script:` contract failure records and which only stops the immediate retry of that node. A failure with `retryable: false` keeps the later layers, usage-limit wait, source release and stop reason of any other failure.

### Opting Out of Resume Caching

By default, resume skips any node that completed successfully in the prior run and feeds its cached output to downstream consumers. That's the right behavior when a node's exit code captures the validity of its output (e.g. AI prompts, scripts that produce structured stdout).

It's the wrong behavior when a node's success status doesn't capture output validity. Typically that is a producer whose exit code reports the side effect (a file written, a service called) but whose downstream consumer parses the side effect's contents on every run. If the producer succeeded but wrote garbage, resume will replay the cached "success" forever without ever re-executing the producer.

Set `always_run: true` on the node to force re-execution on resume, even when the prior run marked it completed:

```yaml
nodes:
  - id: fetch-data
    bash: ./scripts/download.sh > $ARTIFACTS_DIR/data.json
    always_run: true        # Re-fetch on resume; download.sh exit code doesn't validate the JSON

  - id: process-data
    prompt: "Summarize $ARTIFACTS_DIR/data.json"
    depends_on: [fetch-data]
```

On resume, `fetch-data` re-runs regardless of prior success, so `process-data` reads a freshly produced file. Normal cached nodes in the same run are still skipped. `always_run` is per-node.

## Persistent Sessions Across Re-Runs

Different from resuming a failed/paused run or selecting an upstream node with `context.resume`: when you invoke the same workflow *again* with a follow-up prompt, every AI node normally starts fresh and pays to re-establish context. Set `persist_session: true` on a node to make its provider session ID stick across runs, so subsequent invocations continue the prior conversation for that role. Only a provider that can fork a session continues it; with any other provider the node starts fresh on every run (see [Concurrent runs](#concurrent-runs)).

```yaml
name: feature-dev
description: plan → implement → review with cross-run memory
provider: claude
nodes:
  - id: planner
    prompt: "Plan the implementation for: $ARGUMENTS"
    persist_session: true

  - id: implementer
    depends_on: [planner]
    prompt: "Implement: $planner.output"
    persist_session: true

  - id: reviewer
    depends_on: [implementer]
    prompt: "Review the implementation against the plan."
    persist_session: true
```

Run it once with `"add OAuth login"`, again with `"now add MFA"`. Each role continues its prior conversation. The reviewer remembers what it already flagged; the planner remembers it chose Google OAuth.

### Scope

Sessions are keyed by `(workflow_name, node_id, scope_key, provider)`. The scope is the conversation that launched the run, so each chat thread has its own per-node memory. A run the Web UI or REST API starts in the background still belongs to the chat it was launched from, so runs from one chat continue each other's sessions.

A run started without a conversation (for example, by code that calls the workflow engine or store with no origin) has no scope. Its `persist_session` nodes start fresh, save nothing for later runs, and get no scope artifacts. Resuming that run is unaffected: it continues from its own completed nodes like any other run.

The **CLI is different**: `archon workflow run` starts a run without a conversation, so its `persist_session` nodes start fresh on every invocation, unless `--conversation` names an Archon conversation: the run then has that conversation's scope. Resuming a run that a chat launched keeps that chat's scope.

### Concurrent runs

Two runs of the same workflow in the same scope can run at the same time. Neither waits for the other, and they never write into the same provider conversation:

- When a run starts, it reads the scope's persisted sessions once. Each `persist_session` node continues from that copy, not from a session another run saved after this run started.
- The node continues the saved session only when its provider can **fork** it (declares `sessionFork: true`). The fork is a new session with the saved history, so the saved one stays unchanged. Claude, Codex and Pi fork.
- A provider that cannot fork would resume the saved session in place, so two runs could append to one conversation. Instead, the node does not continue it. The run records a `node_session_not_continued` workflow event naming the session it skipped (an 8-character preview) and posts a notice in the conversation. `archon validate workflows` also warns before any run, for the provider the node resolves to, including one from config defaults or a `model:` tier or alias. A `persist_session` node on such a provider does not carry context between runs; pass state between runs through artifacts instead.
- When a node finishes with a session, that session becomes the saved one. With overlapping runs, the run whose node finished last wins. A node that finishes without a session id leaves the saved session as it was.

### Workflow-level default

```yaml
persist_sessions: true   # All AI nodes default to persist_session: true
nodes:
  - id: validator
    persist_session: false   # Opt this node back out
```

### Capability requirement

The resolved provider must declare `sessionResume: true` in its capabilities, and so must the provider of a `context: same` node. The check uses the provider the node resolves to, so a `model:` tier or alias counts: `archon validate workflows` reports a provider without it as an error, and a run refuses to start before any node runs. The workflow still loads, because loading does not know the install's config defaults, tiers or aliases. Continuing a session across runs also needs `sessionFork: true`; see [Concurrent runs](#concurrent-runs).

### Supported node types

`persist_session` applies to `command:` and `prompt:` nodes only. Other node types skip it:

- **`bash:` / `script:`**: never invoke a provider, so the field is meaningless. Setting it produces a parse warning (shown by `archon validate workflows`) and is ignored.
- **`wait:` / `cancel:`**: the same. No AI call, no session to persist.
- **`loop:` / `loop_group:`**: have their own per-iteration session threading. Cross-run persistence isn't wired for them in this release; the field is warn-and-dropped on loop and loop_group nodes. Use a `prompt:` node if you need cross-run memory.

When a workflow-level `persist_sessions: true` is combined with any of these node types, the capability check and persistence logic both skip the non-applicable nodes: no false validation errors, no silent runtime mistakes.

To continue a node's conversation outside Archon, read its session id from `archon workflow get <run-id> --verbose` and pass it to the provider's own resume command, such as `claude --resume <id>`. Claude Code finds a session by the directory it ran in, so run that command from the node's working directory: the run's worktree when the run used one.

### `context: fresh` overrides

A node with `context: fresh` skips persistence (and in-run threading). The explicit "always fresh" intent wins over `persist_session`. A `context: same` node also takes no workflow-level `persist_sessions` default: it carries its own cross-run continuity, scoped to the run's item (see [Continuing a node's own session](#continuing-a-nodes-own-session)).

`context: { resume: source }` also wins over the consumer's saved cross-run session for that invocation. After the exact named fork succeeds, its new branch is saved normally when `persist_session` applies.

### Clearing memory

Resetting a workflow's saved sessions is the `nodeSessionReset` operator operation, the same on every surface:

| Surface | Command |
| --- | --- |
| CLI | `archon workflow reset-sessions --workflow <name> (--scope <key> \| --all-scopes) [--node <id>]` |
| HTTP | `POST /api/node-session/reset` with `{ workflow, scope \| allScopes: true, node? }` |
| Chat | Ask the assistant: it is told the conversation's id as the scope, and resets through the `nodeSessionReset` tool when its provider runs Archon's tools in process. `/workflow reset-sessions` replies with the CLI command, this conversation's id filled in |

The scope of a conversation's sessions is the conversation's id. The input names exactly one of `scope` and `allScopes`, so a dropped scope can't silently wipe every conversation's memory. When conversations are private to their owner (web auth enabled, or `ARCHON_WEB_AUTH_HEADER` set), only the operator (the CLI) may reset every scope, and a signed-in user's `scope` must name a conversation they may reach: a web or CLI conversation must be one they own, while a chat or forge conversation (Slack, GitHub) keeps its platform's own access model and needs no ownership. See [`workflow reset-sessions`](/reference/cli/#workflow-reset-sessions).

### Cost caveat

Persistent sessions on Pi replay the full rollout on each turn, so token cost grows with iteration depth. Claude auto-compacts. If a workflow's persistent sessions get expensive, reset them and start fresh.

### When a resume can't be restored

If the stored session is gone (for example, a Pi JSONL file was moved), the provider can't resume it. Rather than silently pretending nothing was lost, the provider starts a **fresh** session for that node and the executor surfaces a visible warning:

> ⚠️ Node `planner`: could not resume the prior session — continued with a fresh session, so the earlier context was not restored.

The node still completes on that fresh session, and its new session id is persisted so the *next* run continues from it. The node is **not** re-run: the fresh session is already a clean start, so re-running would only repeat it. Expect this only when a resumed session became unavailable; warm resumes and first-time runs are unaffected.

Claude does not fall back on its own: it rejects a resume whose session it cannot find. When Claude Code reports that refusal by its typed startup reason (`resume_target_not_found`) and the rejection arrived before any output or tool call, Archon runs the node once more on a fresh session and shows the same warning, on the host and in a container run alike. This covers `persist_session` nodes, sessions threaded from an earlier node in the run, and plain `loop:` iterations with `fresh_context: false`, which get a loop-specific notice instead. A second rejection or a rejection after output fails the node. A configured or installed Claude Code older than 2.1.334 does not report the reason, so Archon does not retry its rejected resume on a fresh session: the node fails with Claude Code's own error (see [Binary path configuration](/getting-started/ai-assistants/#binary-path-configuration-compiled-binaries-only)). A named resume (`context: { resume }`) never falls back and fails.

Codex does not fall back: a thread it cannot resume or fork fails the node as `unknown`, with Codex's own error as evidence (for example `no rollout found for thread id …`). Codex reports a missing thread with the same JSON-RPC code as any other invalid request, so Archon cannot tell it apart safely enough to start over on its own. A `persist_session` node on Codex forks the thread an earlier run saved, so once that thread is gone (its rollout under the Codex home was deleted, or the run uses another `CODEX_HOME`) the node fails on every run in that scope. Clear the saved session with [`archon workflow reset-sessions`](/reference/cli/#workflow-reset-sessions) to start the node fresh.

#### By-reference recovery via scope artifacts

A lost session doesn't have to mean lost context. Workflows that use `persist_session` in a run launched from a conversation also get a **stable cross-invocation artifact scope** at `scopes/<workflow>/<scope>/` (a sibling of the per-run `runs/<id>/` directory, under the same artifacts root; the scope is the launching conversation's UUID, the same key sessions use). Whenever a persistence-participating node also declares an `output_type`, the engine mirrors its typed output sidecar (`nodes/<id>.md` + `nodes/<id>.meta.json`) into that scope directory in addition to the run directory.

On a cold resume, the warning then goes further: if the scope directory holds typed artifacts from an *earlier* invocation, the message lists them **by reference** (file paths, never pasted content), so the recovered context can be read on demand:

> Artifacts from the previous invocation are available for recovery (read on demand):
> - plan: `~/.archon/workspaces/acme/widget/artifacts/scopes/feature-dev/<conversation>/nodes/planner.md`

To opt in to recovery, give your `persist_session` nodes an `output_type`:

```yaml
nodes:
  - id: planner
    prompt: "Plan the implementation for: $ARGUMENTS"
    persist_session: true
    output_type: plan   # mirrored to the durable scope → recoverable after a cold resume
```

Notes:

- **Opt-in only.** Workflows without `persist_session` get no scope directory, no mirroring, and no pointer: default behavior is unchanged. Persist nodes without `output_type` keep session continuity but leave nothing behind for recovery.
- **Last writer wins.** Concurrent runs of the same workflow in the same scope write per-node files into the shared scope directory; the most recent run's output for a given node is what a later cold resume sees.
- **CLI caveat.** `archon workflow run` starts a run without a conversation, so it gets no scope directory. This is the same caveat as session persistence itself.

## Binding Values into Command and Script Nodes

A `command:` file and a named `script:` file are opaque to inline substitution: the engine
never rewrites their bodies, so `$producer.output.green` written inside one stays literal
text. Before node-local bindings, the only way to hand such a node a VALUE was an artifact
file: the producer wrote `$ARTIFACTS_DIR/verdict.green`, the consumer re-read and re-parsed
it, and a one-bit boolean traveled through the filesystem.

`with:` on a `command:` or `script:` node replaces that bridge. It binds upstream values by
name into the channels those bodies already read: `$INPUTS.<name>` in a command file,
`INPUTS_<UPPER_SNAKE>` env vars in a script:

```yaml
nodes:
  - id: implement
    command: implement-issue
    output_format:
      type: object
      properties:
        green: { type: boolean }
      required: [green]

  - id: record-verdict
    script: record-verdict            # reads process.env.INPUTS_GREEN — no .green file
    runtime: bun
    depends_on: [implement]
    with:
      green: $implement.output.green
```

Values keep their **logical type**: a whole `$node.output[.field]` (or `$INPUTS.<name>`)
reference passes the value itself (a boolean stays a boolean, an object stays an object)
and non-string literals (`retries: 3`, `flag: true`) pass as written. Text delivery uses one
deterministic rule everywhere: strings raw, everything else canonical JSON text, so a bound
object arrives in the env var single-encoded (`{"a":1}`) and is parsed **once**. Any other
string is a template, substituted exactly like `input:`.

### Reading across a skipped branch

When mutually exclusive branches join with `trigger_rule: all_done`, a consumer may need a
value from a producer that was **skipped**. Declare that case per binding with the
`{ from, if_skipped }` directive instead of a file latch:

```yaml
  - id: join
    script: decide-ready
    runtime: bun
    depends_on: [initial-ready, iteration-ready]
    trigger_rule: all_done
    with:
      initial:   { from: $initial-ready.output.ready,   if_skipped: false }
      iteration: { from: $iteration-ready.output.ready, if_skipped: false }
```

`if_skipped` is **data**: the value the binding takes when its producer did not run. The
coalescing decision ("ready if either branch said so") stays in the consuming script, which
is the YAML-coordinates / code-computes split. A skipped producer with **no**
`if_skipped` fails the node with the
binding, producer, and fix named: a binding never silently resolves to `''`. The plain form
`initial: $initial-ready.output` is the same read with no `if_skipped`, so it fails too. An
empty output of a producer that did run stays an empty text. A value that mixes a reference
with other text, such as `"Plan: $plan.output"`, is a template and not a binding to one
output: there the whole output of a skipped node is empty text.
`if_skipped` is literal data, so reference-looking text there is neither substituted nor
validated as an output reference.
The same rule and directive hold in an include's or a `workflow:` node's `with:` (see
[Passing values into an included block](#passing-values-into-an-included-block)). A
`workflow:` or `fan_out:` node fails before any child starts.

`if_skipped` covers a producer that completed as **skipped**, including an exec node that
ran until an opted-in timeout. A producer that **failed** always fails the binding too,
whether or not `if_skipped` is declared: a
`loop_group`'s failure paths in particular can leave real, non-empty output behind (its last
completed iteration's text), so this is an explicit check, not an accident of empty output.
There is no way to opt a binding out of this: declaring `if_skipped` never papers over a real
failure, and neither `when:` nor an inline `$node.output` reference in a prompt/bash/command
body can substitute for it: every one of them fails the same way against a failed producer,
whether the reference is fielded or whole-text.

Two guarantees the loader enforces: every bound producer
[must be upstream](/reference/variables/#the-producer-must-be-upstream) (a
[typed-outputs binding](#binding-every-output-of-a-type) holds every
producer of its type to the same rule), and two binding names may not fold to
the same `INPUTS_*` env key. At runtime, node-local bindings are the **nearest** input
layer: they win over a composed block's inputs, which win over the run's `$INPUTS`.

Exec nodes also receive `ARCHON_RUN_ENV_KEYS`, a JSON array of the full run-contract
key list: fixed engine environment keys (including the manifest itself) and generated
input keys from run inputs, composed inputs, and node-local bindings.
Project commands launched outside the run can use this list to remove the run contract
without stripping independently configured `INPUTS_*` settings. Generated
bindings override same-key project settings; removing a generated key does not
restore the shadowed project value.

Exec nodes also receive `ARCHON_ENV_FILES`, a JSON object that maps each of the node's run
values (every input and binding, the user message, `LOOP_PREV_OUTPUT` and the context) to a
file holding that value whole, at `$NODE_SCRATCH_DIR/archon-env/<KEY>` for as long as the node
invocation lasts. **Reading the file works at every size**, so it is the read to use for a
value that can grow, such as a `history_of` input or a plan's result:

```bash
plan="$(cat "$(jq -r .INPUTS_PLAN <<<"$ARCHON_ENV_FILES")")"
```

```python
import json, os
plan = open(json.loads(os.environ['ARCHON_ENV_FILES'])['INPUTS_PLAN']).read()
```

A Bun script's [`input(name)`](/guides/script-nodes/) reads the file for you. The environment
variable also carries the value while it fits: Linux refuses to start a process with an
environment string (`KEY=value`) over 128 KiB (131,072 bytes, counting its terminating NUL), so
a value over that size is left out of the environment and its key is set empty. The limit
applies on every platform, so a workflow behaves on a developer's Mac as it does on a Linux
server or in a container. Project env is not measured. A literal environment read of an
oversized value in the node's own body
(`$INPUTS_PLAN`, `${#INPUTS_PLAN}`, `os.environ['INPUTS_PLAN']`, `process.env.INPUTS_PLAN`)
fails the node before it starts, with an error naming the value, its size and the limit, and
giving the file read above. A read the engine cannot see (a computed name, a helper module)
finds the key empty.

Host exec nodes also receive `ARCHON_RUN_REPOSITORY`, the repository the run's forge calls
act on as JSON: `{"repo":{"host":…,"path":…}}` when the run sets both of its pack's
`forge.repository` inputs, else `{"remote":"<url>"}` for the project's registered repository
URL without its credentials, else `null`. It is empty in a container run. A Bun script reads it through
[`repository()`](/guides/script-nodes/#the-runs-repository). Project env cannot override it.

Bindings carry *values*. For documents (a plan, a findings report, a diff), keep using the
artifact chain below; a path in a binding plus a file on disk is still the right shape for
anything big enough to have structure of its own.

### Reading where a node started: `$node.execution.checkoutStart`

The engine observes the checkout when each invocation of a prompt, command, bash, script,
or loop node starts, and records it on that node's execution record. A binding can read the
observation of an upstream node's invocation:

```yaml
  - id: assert-changed
    script: assert-changed
    runtime: bun
    depends_on: [implement]
    with:
      baseline: "$implement.execution.checkoutStart"   # arrives as INPUTS_BASELINE (JSON)
```

The value is the checkout observation from the start of `implement`'s invocation: the
commit, that commit's tree, and whether the worktree was clean. A dirty start also names a
manifest under `$ARTIFACTS_DIR` listing each path that differed from the commit with Git's
blob id of its content, its mode, and its type. Retries and the turns of a `loop:` node keep
their invocation's first observation; the next invocation (for example, the next iteration
of an enclosing `loop_group`) records a new one. A resumed run reads the same recorded
value. Observation never changes the checkout: no stash, no index write, no `git add`.
The recorded commit is the one `git status` reported comparing the worktree against; if
HEAD keeps moving while the checkout is read, the observation is `unavailable` rather than a
guess.

The reference is valid only as the whole value of a `command:` or `script:` binding, and
only for a producer that executes against the checkout. Anything else is a load error.
Every `bash:` and `script:` node, and the agent's shell in an AI node (see
[Durable state documents](#durable-state-documents) for the provider exception), also
receives its own execution identity, including this attempt's observation, as JSON in the
`ARCHON_NODE_EXECUTION` environment variable. The
implement workflow compares these two observations to decide whether an invocation
changed anything since it started.

### Binding every output of a type

A `$node.output` binding names one node by id. It cannot say "every review verdict this run
produced": those outputs come from a node inside a `loop_group` body, once per iteration,
and often from inside an included block whose node ids the includer
[cannot read](#limits-of-include). `output_type` is the name the engine already keeps for
that, so a `script:` node can bind by type:

```yaml
  - id: rounds
    loop_group:
      until_bash: ...
      max_iterations: 4
      nodes:
        - id: review
          command: review
          output_type: review-report
          output_format:
            type: object
            properties: { ready: { type: boolean } }
            required: [ready]

  - id: record
    script: record-rounds          # reads process.env.INPUTS_REVIEWS
    runtime: bun
    depends_on: [rounds]
    with:
      reviews: { outputs: review-report }
```

When `record` starts, `INPUTS_REVIEWS` holds one JSON array: every output of that type the
run has recorded, oldest first.

```json
[
  { "node": "review", "loop": [{ "group": "rounds", "iteration": 1 }],
    "at": "2026-11-06T10:00:00.000Z", "value": { "ready": false } },
  { "node": "review", "loop": [{ "group": "rounds", "iteration": 2 }],
    "at": "2026-11-06T10:06:00.000Z", "value": { "ready": true } }
]
```

`node` is the producer's id in the flattened workflow (`review__publish` for the `publish`
node of an include named `review`), `loop` its enclosing `loop_group` iterations, outermost
first and empty at top level, `at` when the engine recorded the output, and `value` the
output itself. The script selects, filters and reduces; the YAML only names the type.

What the binding guarantees, and where it stops:

- **It reads recorded outputs, the ones `$TYPED_ARTIFACTS_FILE` lists.** One record per
  node per loop iteration; a node that failed or was skipped recorded none. When every
  producer was skipped, the value is an empty array, not an error.
- **The type must exist in the workflow.** A bound type that no node declares as its
  `output_type` is a load error naming the binding, so a misspelt type never reads as "this
  run produced none".
- **Every producer is ordered before the reader, checked at load.** Each node in the
  workflow that declares the type must be an upstream dependency of the reader, directly,
  transitively, or through the `loop_group` that holds it. A producer the reader could race
  is a load error naming the `depends_on` edge to add. Two producers are outside that check:
  the instances of a [composed fan-out](#fanning-out-a-composed-block-inside-the-run-include--fan_out),
  whose nodes exist only at run time, so order the reader after the fan-out node yourself
  (a type that only those instances declare is refused as undeclared); and a `workflow:`
  child, which is another run whose outputs this binding never reads.
- **A value is a JSON document.** Declare `output_format` on every producer of a type you
  bind. An output that is not JSON fails the binding, naming the producer.
- **An unreadable record fails the node.** A record the engine cannot read has no
  trustworthy type, so it might be one of the outputs asked for. The node fails before its
  script starts, with the record named; it never receives a shorter list that looks complete.
  A reader that must run anyway says so on the binding:
  `reviews: { outputs: review-report, if_unreadable: null }` delivers the declared value
  (here `null`, never a partial list) and the engine logs the record it could not read. Like
  `if_skipped`, it is data: the script decides what a null means, and should say so in its
  own output. The value is `null` or an array, the shape a read delivers. It covers unreadable records only; an output that is not JSON still fails.
- **Resume reads the same records.** A resumed run keeps its artifact directory, so the
  reader sees what was recorded before the pause or failure. A node replayed as already
  complete has its output recorded again from its stored output, with a new `at`: sort by
  `loop` when you need iteration order across a resume.
- **`archon workflow dry-run` and `archon workflow test` deliver it.** The simulation records each stubbed
  or executed producer's output as it goes, so a fixture's reader receives the array its
  stubs imply.
- **Script nodes only.** A `command:` node that binds `{ outputs }` is a load error; an
  agent reads the same records through [`$TYPED_ARTIFACTS_FILE`](#reading-typed-artifacts-by-type),
  which stays for that and for a script that wants paths rather than values.

The array arrives in one environment variable, so keep typed outputs small: a verdict that
points at a report file ([a small result that points at a large file](#a-small-result-that-points-at-a-large-file)),
not the report.

Node outcomes (which nodes failed, were skipped, completed) stay in
[`$NODE_OUTCOMES_FILE`](#reading-what-other-nodes-did-node_outcomes_file). They are one
listing of the whole run with nothing for a node to declare, so a binding form would add
YAML that selects nothing.

## The Artifact Chain

Nodes pass documents to each other as files. Each run gets its own `$ARTIFACTS_DIR` outside the repository; a node writes a file there and a later node reads it. A command that writes an artifact should say where it writes and in what format, and a command that reads one should say where to find it. Values small enough to branch on travel as node output instead; see [`$node_id.output` Substitution](#node_idoutput-substitution) and [Binding values](#binding-values-into-command-and-script-nodes).

### Typed Artifacts (`output_type`)

The chain above relies on each node knowing the exact filename its upstream wrote. To locate an output **by type** instead of by guessed filename, declare `output_type` on a node:

```yaml
nodes:
  - id: planner
    command: plan-feature
    output_type: plan        # tag this node's output
```

When a node sets `output_type`, the executor writes a typed sidecar after the node completes:

- `$ARTIFACTS_DIR/nodes/<id>.md`: the node's output text
- `$ARTIFACTS_DIR/nodes/<id>.meta.json`: metadata (`outputType`, `runId`, `producedAt`, `size`)

That exact layout remains the contract for top-level nodes. A typed node inside a `loop_group`
writes one pair per successful body execution instead: `nodes/loop.<owner-digest>__<body>.md` and
the matching `.meta.json`. The stable digest is derived from the complete original body ID and
outermost-to-innermost loop lineage, so delimiter-shaped IDs and repeated inner iteration numbers
cannot alias another execution. Metadata keeps the readable provenance as
`loopGroupPath: [{ groupId, iteration }, ...]`. A body node expanded from an `include:` retains its
load-time `<include>__<node>` ID in metadata and as the sanitized body suffix.

This works on **every** node type, `bash`/`script` included. The write is **best-effort**: if it fails, the node still succeeds and a warning is logged; the typed sidecar may simply be absent. `output_type` is an open set of labels (`plan`, `findings`, `code`, `summary`, …). Pick a convention and keep casing consistent, since lookup is case-sensitive.

#### Reading typed artifacts by type

Executable nodes receive a typed-artifact listing at `$TYPED_ARTIFACTS_FILE`: a JSON observation file inside the run's artifact directory. Each agent attempt receives a fresh listing before it starts, including transient retries. Plain `loop` structured-output reasks also receive fresh listings. Ordinary agent structured-output reasks (including agents in a `loop_group` body) reuse their attempt's listing. `bash:` and `script:` nodes receive one before execution. Each `until_bash` check receives a separate listing after the iteration's work. It has the shape `{ "runId", "artifactsByType": { "<outputType>": [ …metadata ] }, "errors": [ … ] }`, so a script or agent selects a type without knowing `nodes/`, sidecar names, or loop filename rules. Each entry is the same metadata the sidecar holds (`nodeId`, `outputType`, `path`, `runId`, `producedAt`, `size`, and optional `loopGroupPath`), and `path` is relative to `$ARTIFACTS_DIR`.

```ts
// A script: read the listing the same way in host or container runs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const listing = JSON.parse(readFileSync(process.env.TYPED_ARTIFACTS_FILE!, 'utf8'));
if (listing.runId !== process.env.WORKFLOW_ID) throw new Error('listing is for another run');
for (const error of listing.errors) console.error(`unreadable: ${error.path} (${error.kind})`);
for (const gate of listing.artifactsByType['green-gate'] ?? []) {
  const body = readFileSync(join(process.env.ARTIFACTS_DIR!, gate.path), 'utf8');
  console.log(gate.nodeId, body);
}
```

A script that wants the values of one type, not their paths, binds them instead:
[`with: { reviews: { outputs: review-report } }`](#binding-every-output-of-a-type).

In an agent prompt, point at the listing rather than the layout: "Read `$TYPED_ARTIFACTS_FILE`, select `artifactsByType["plan"]`, and open each entry's `path` under `$ARTIFACTS_DIR`."

Properties worth knowing:

- **Observation, not a ledger.** Entries of a type are ordered by `producedAt` ascending, with ties broken by content path. Each listing freezes the artifacts and metadata observed when it was written; it is not an execution history or a completion-order log, and re-running the same node owner overwrites its sidecar. An agent attempt sees artifacts published **before that attempt started**. Concurrent siblings have no publication-order guarantee; declare `depends_on` to order a producer ahead of its consumer. A plain `loop`'s `until_bash` runs after its agent work, and a `loop_group`'s runs after its body, so each sees the typed artifacts published during that iteration.
- **Failures stay visible.** `errors` lists every record the read could not turn into an artifact (malformed or foreign-run sidecar, unsafe path, missing or unreadable content). A corrupt sidecar has no trustworthy type, so it never disappears into an empty type list. An absent key means no matching readable metadata; `runId` lets a consumer reject a listing handed to it out of scope.
- **Everywhere an invocation runs.** The path is delivered in `bash:` and `script:` nodes (as both `$TYPED_ARTIFACTS_FILE` and the `TYPED_ARTIFACTS_FILE` environment variable), agent prompts and loop attempts. A prompt that references it in a context with no listing fails rather than substituting an empty string. Dry-run preview/body contexts without listings substitute an empty string, so they cannot detect a reference made from a context that never receives a listing. Executed dry-run `until_bash` probes receive fresh listing files under disposable simulation storage when their outputs are authored or executed. Generated data makes observation paths unavailable; see [fixture execution](/reference/cli/#workflow-test).

Successful bash stdout is retained by default on the completed run as a bounded audit preview in `node_completed.data.node_output`. Output over 32 KiB (32,768 UTF-8 bytes) ends with a truncation marker, and the event also includes `node_output_truncated: true` plus `node_output_original_bytes`. Because stdout is persisted, never print secrets or credentials from bash nodes. This preview is separate from `output_type`: declaring `output_type` opts into a best-effort file sidecar that may contain the full output and is not required for ordinary bash audit retention.

Each of a bash or script node's stdout and stderr is limited to 64 MiB (67,108,864 bytes), in a container as on the host. Output past it ends the process and fails the node with a message naming the limit, not a slice of the output; output cut short at the limit is never passed on as the node's output.

### Reading what other nodes did: `$NODE_OUTCOMES_FILE`

A node joined past a failure with `trigger_rule: all_done` can run, but a binding to the
failed producer fails it, and the typed-artifact listing only names nodes that completed. To
report what happened, read the node-outcome listing instead. Every executable invocation that
receives `$TYPED_ARTIFACTS_FILE` also receives `$NODE_OUTCOMES_FILE` (and the
`NODE_OUTCOMES_FILE` environment variable in `bash:` and `script:` nodes), written at the
same moment from the run's recorded node events:

```json
{
  "run_id": "…",
  "first_failed_node": "rounds.pr__publish",
  "nodes": [
    { "node_id": "plan", "state": "completed", "output": { "steps": 3 } },
    { "node_id": "rounds", "state": "failed", "error": "…" },
    { "node_id": "outcome", "state": "skipped", "reason": "trigger_rule",
      "cause": { "kind": "upstream_failed", "origin": "rounds" } },
    { "node_id": "report", "state": "running" },
    { "node_id": "rounds.pr__publish", "state": "completed",
      "loop_group_path": [{ "groupId": "rounds", "iteration": 1 }], "output": { "url": "https://…/pull/43" } },
    { "node_id": "rounds.pr__publish", "state": "failed",
      "loop_group_path": [{ "groupId": "rounds", "iteration": 2 }], "error": "…" }
  ]
}
```

```yaml
  - id: report
    script: report
    runtime: bun
    depends_on: [outcome]
    trigger_rule: all_done
```

```ts
const outcomes = JSON.parse(readFileSync(process.env.NODE_OUTCOMES_FILE!, 'utf8'));
if (outcomes.run_id !== process.env.WORKFLOW_ID) throw new Error('listing is for another run');
const failed = outcomes.nodes.filter(node => node.state === 'failed');
```

Properties worth knowing:

- **Same per-node shape as the terminal record.** Each entry carries the fields of the
  terminal record's `nodes` (`node_id`, `state`, `error`, `reason`, `cause`, `fan_out_outcome`),
  so a node can say during the run what `archon workflow get` says after it. `node_id` is the
  step path: a `loop_group` body node is `<group>.<id>`, and a node expanded from an `include:`
  keeps its load-time `<include>__<node>` id, so the publish node of an included `pr` block
  inside `rounds` is `rounds.pr__publish`.
- **Joining with the typed-artifact listing.** A typed artifact names its producer by the bare
  node id (`nodeId: "pr__publish"`) plus `loopGroupPath`; the outcome entry for the same
  invocation is `node_id: "rounds.pr__publish"` with an equal `loop_group_path`. Match an
  artifact to its outcome by equal loop frames and a `node_id` that ends in `.` plus the
  artifact's `nodeId` (or equals it, for a top-level node). Comparing `nodeId` with `node_id`
  directly finds nothing for a loop body node.
- **One entry per invocation.** A `loop_group` body node appears once per iteration, with
  `loop_group_path` in the same shape as a typed artifact's `loopGroupPath`. Graph nodes that
  have recorded nothing yet are `pending`. Top-level nodes keep the run graph's order, loop
  iterations follow in the order they first recorded a state, and a retry or resume updates an
  entry in place.
- **Find yourself by `node_id`, not by state.** A node's own entry shows what was recorded
  before its listing was written. A `bash:` node records its start first, so it sees itself
  `running`. A `script:` node and an agent attempt write the listing first, so they see
  themselves `pending`, or the state an earlier attempt left.
- **`first_failed_node` is the earliest failure across all invocations.** It is the step path
  of the first failure the run recorded, even when a later iteration of the same node
  completed. To find the failing entry, filter `nodes` by `state === "failed"`.
- **A failed node's output is never listed.** `output` appears only on a `completed` entry
  whose node produced structured output (`output_format`); a failed entry carries only its
  `error`, under the same rule that fails a binding to a failed producer.
- **Observation, not a ledger.** Like the typed-artifact listing, each file freezes what was
  recorded when it was written. A resumed run's listing includes nodes replayed from the
  earlier attempt as `completed`. A `loop_group` body node is never replayed: a resumed group
  runs its body again, and each run updates the entry for its iteration.

### Retained subprocess evidence

Separately from the value channel above, the engine retains **what each subprocess printed** in
the run's own transcript (`~/.archon/workspaces/<project>/logs/<run-id>.jsonl`), as one
`exec_output` row per subprocess:

Use `archon workflow logs <run-id>` to print the current transcript or add `--follow` to
stay attached while the run executes; `archon workflow run` prints the same transcript while it
follows the run. `archon workflow get <run-id>` exposes the resolved local path, so callers do not need to reconstruct the
project storage layout.

| Field | Meaning |
| --- | --- |
| `step` | The node id. An `until_bash` probe uses `<node>-iteration-<n>`. |
| `content` | `<bash>`, `<script>`, or `<until_bash>`. |
| `exit_code` | `0` on success. On failure, the process exit code, or a symbol when there is none: `ENOENT`, `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`, or the signal name (`SIGTERM`) for a timeout kill. |
| `stdout_tail` / `stderr_tail` | Last 2000 characters of each stream. Absent means that stream was empty. |

This covers every `bash:` and `script:` node and both loop variants' `until_bash` probes, on
success and failure alike, including a probe's *tolerated* non-zero exit, which is otherwise
unrecorded. Workflows do not need to build their own logging to answer "what did this node
actually do?".

Three properties worth knowing:

- **Streams stay separate.** `stderr` is never merged into `stdout`, so a `git` or `gh` warning
  cannot be mistaken for the value a node returned.
- **It is capped; `$nodeId.output` is not.** A tail over 2000 characters is marked in place with
  `…[truncated to last 2000 chars]`. The cap applies only to this evidence copy: a node's output
  still reaches its consumers whole.
- **Credentials are removed on write.** Values the engine put in the subprocess environment
  ([keys named like a secret](/reference/cli/#logs), and credentials Archon injected), the same
  secret-named values of Archon's own environment, every GitHub token Archon minted or selected,
  and every stored AI credential Archon has read are replaced with `[REDACTED]` before the row is written. The key-name
  rule does not apply to workflow inputs (`INPUTS_*`): they
  [are not for secrets](#running-a-workflow-that-declares-inputs) and stay readable. This protects
  the transcript, not the `node_output` preview above. The "never print secrets" rule still stands.

## Cross-Run State with `$STATE_DIR`

`$ARTIFACTS_DIR` is scoped to **one run**. When a workflow needs to remember something
*between* runs: a dedup ledger of issues already commented on, a "last processed" cursor,
a nudge log, write it to `$STATE_DIR`:

```yaml
nodes:
  - id: load-state
    runtime: bun
    script: |
      import { readFile } from 'fs/promises';
      const path = `${process.env.STATE_DIR}/triage/seen.json`;
      let seen: string[] = [];
      try {
        seen = JSON.parse(await readFile(path, 'utf-8'));
      } catch {
        // First run — no ledger yet.
      }
      console.log(JSON.stringify({ seen }));
```

`$STATE_DIR` is `~/.archon/workspaces/<project>/state/`, pre-created before the first node
runs, and delivered to `bash:`/`script:` subprocesses as the `STATE_DIR` environment
variable as well.

**It is scoped per project, not per workflow.** Every workflow in the project sees the same
directory. That is deliberate: it is what lets two cooperating workflows (say a triage pair
that must not both comment on the same issue) share one ledger. If you want isolation,
namespace it yourself: `$STATE_DIR/<workflow-name>/`, exactly as you already organize
subdirectories inside `$ARTIFACTS_DIR`.

### Concurrency: no locking, and what that means

The engine does **no** locking on `$STATE_DIR`. Two runs of the same stateful workflow in
one project (each in its own worktree, so the checkout rule does not serialize them)
share one directory, and the failure mode is a lost update:

1. Run A reads `{1, 2}`
2. Run B reads `{1, 2}`
3. Run A writes `{1, 2, 3}`
4. Run B writes `{1, 2, 4}`: A's entry is gone

For a dedup ledger that means an item gets reprocessed on the next run: a duplicate comment,
a repeated nudge. Note that write-then-rename prevents *torn reads* but does **not** prevent
lost updates: the read happened before either write.

This is an **authoring** concern, not an engine one. Options, in order of preference:

- **Durable state documents.** Use `archon state` for concurrent JSON updates with audit history, including multiple hosts sharing PostgreSQL. See below.
- **Append-only file ledger.** Concurrent small `O_APPEND` writes are atomic on POSIX, so each
  run appends its own lines and readers fold the file. This is the fix if lost updates
  matter.
- **Accept last-writer-wins.** Fine when the state is a cache or a cursor that self-corrects.
- **Don't run the workflow concurrently.** A workflow with `worktree: enabled: false` shares
  one working path. With the default `mutates_checkout: true`, a second start queues while
  another run holds the path, naming the holding run as its blocker, and is admitted once that
  run ends; `archon workflow run --no-queue` refuses it instead. A binding's start queues or is
  skipped according to its `overlap`. See
  [trigger admission](/guides/workflow-triggers/#choose-a-resource-capacity-and-overlap-policy).
  `mutates_checkout: false` skips the checkout rule, so it does not prevent
  concurrent state writes.

Put the state write in a `script:` node, not in an AI node's Write tool. A `script:` node is
a guarantee; a prompt instructing an AI node to append is a convention it may not follow.

## Reading the item a run belongs to

A run on an [item](/reference/cli/#items) can read what is recorded about it: the item's
runs, the questions open in them, and the answers to them together with the item's
[rulings](/reference/cli/#ruling), the decisions an operator recorded without a
question being asked, and the item's [links](/reference/cli/#link) to other items.
A ruling given to one run reaches every later run on the item this way, whichever workflow
it is. The engine adds none of it to a prompt; a workflow that
wants it reads it in a `script:` node and hands it on like any other output:

```yaml
nodes:
  - id: rulings
    runtime: bun
    script: |
      import { emit, item } from 'archon:script';
      const read = item();
      emit({
        rulings: (read?.answers ?? []).flatMap(answer =>
          answer.kind === 'ruling' && answer.withdrawn === null ? [answer.text] : []
        ),
      });
  - id: review
    depends_on: [rulings]
    prompt: |
      Review the change. These rulings on the item stand: $rulings.output.rulings
```

`item()` reads the item of the run's top-level run, so a `workflow:` child reads its
parent's item. It returns `null` for a run on no item. A withdrawn ruling stays in the
list with `withdrawn` set; what a ruling means is for the reading node to judge. `links`
holds every link from or to the item, each with its `direction` and the `other` item; an
ended link stays with `ended` set. An active `part_of` sets where an item lands, and a
trigger can start a stage on the items linked to one whose run ended; [`link`](/reference/cli/#link) says how. Like `state`, it runs on the host: a container-isolated node cannot call it.

Each run's `workflow` is the name it was started under. For a workflow in a pack in the
project that is its `name:` (`stage-check`); for the same pack installed with
`archon plugin add` it is `owner/plugin:<entrypoint>`, where the entrypoint is the name the
pack's manifest publishes, which may differ from `name:`. `pack` holds the run's pack `key`
(the folder name for a project pack, `owner.plugin` for an installed one) and `workflow`,
the workflow's `name:` within that pack, which is the same for both copies. It is `null`
for a workflow outside a pack and for runs recorded before the engine kept a run's pack and
in-pack name. `cancelledByNode` is `{ nodeId, reason }` for a run ended by its own `cancel:`
node. It is `null` for any other run, including one an operator cancelled, and for runs
recorded before the engine kept that node.

`pack.workflow` is local to its pack: another pack's runs on the same item may share the
name. To find the runs of a workflow of your own pack, compare both values, taking your
pack's `key` from your own run's row rather than writing it in, since it differs between
the project copy and an installed one:

```ts
const runs = item()?.runs ?? [];
const own = runs.find(run => run.id === runId())?.pack;
const checks = runs.filter(
  run => run.pack?.key === own?.key && run.pack?.workflow === 'stage-check'
);
```

A `workflow:` child's own run is not on the item, so a child finds no row there; pass it
what it needs from its parent.

### Reading an earlier run's result

A stage that needs what an earlier run on its item returned declares it as an input, naming
the workflow:

```yaml
name: merge
inputs:
  build:
    result_of: build    # the latest completed run of `build` on this run's item
  review:
    result_of: review
returns: { node: decide, outcome: verdict }
nodes:
  - id: decide
    prompt: |
      The build returned $INPUTS.build. The last review returned $INPUTS.review.
      ...
```

When a run starts, after any wait for its [resource](/guides/workflow-triggers/#workflows-that-declare-a-resource) slot, the engine fills each
`result_of` input the run was not supplied:

- The value is the result the latest **completed** run of that workflow on the item returned:
  the value its `returns:` node's `output_format` certified, or the text of an untyped
  `returns:` node. It is the value `archon workflow get <id> --json` shows at
  `terminal_record.returns.value`. "Latest" is the run that completed last.
- A failed, cancelled, paused or running run has no result, even when its `returns:` node
  completed. When there is no completed run of the workflow on the item, or the latest one has
  no readable result (it declares no `returns:`, its `returns:` node was skipped), the value is
  `null`. The engine never falls back to an older run; a node that needs the older ones
  declares a [`history_of` input](#reading-an-items-earlier-runs). The start says on the run's conversation which run each input read,
  or why it is `null`, so a misspelled workflow name shows as "no completed run".
- In a pack's workflow, a bare name in `result_of` names that pack's own workflow by its
  `name:`, as `include:` does. In an installed pack the engine reads the runs of the pack's
  workflow under its installed name (`owner/plugin:<entrypoint>`), so the pack reads the same
  in the project copy and the installed one, and its own workflow wins over a project workflow
  of the same name. A name the pack does not hold reads the project's workflow of that name;
  to read another installed pack's workflow, write its qualified name.
- A run on the item that the engine cannot read fails the starting run, naming that run: it
  may be the latest one, so no value is read in its place. An unreadable terminal record of
  the run read fails the starting run too. For a plain `result_of` input, one of an older
  run does not. An [`at: checkout`](#the-result-that-holds-at-this-runs-commit) input reads
  the terminal record of every completed run of the workflow to find the one that holds at
  the commit, so an unreadable record of any of them fails the start.
- The value is read from the database, not the run's artifacts directory, so it reads the same
  on every host that shares the database. A typed result is stored whole whatever its size.
  An untyped `returns:` node's text past the 32 KiB node output cap is kept whole only in a
  file on the host that ran it, so it reads `null` on every host; declare `output_format` on
  the `returns:` node to make a large result readable.
- A supplied value wins, as it does over a `default:`: `--input`, a parent's `with:`, or a
  [run-ended binding](/guides/workflow-triggers/)'s mapping. A stage a run-ended binding starts
  needs no `{ "result" }` mapping to read the ended run's result: that run completed before
  the stage starts, so it is the latest one, unless a later run of the same workflow completed
  first.
- The value is resolved once, written into the run's `$INPUTS`, and kept on resume.
- A start with no item is refused unless every `result_of` input is supplied, or set in the
  project's pack settings. A top-level start is refused before a run is created, with reason
  `item_missing`, as for [asks](#asks-decisions-a-run-leaves-on-its-item). A `workflow:` child
  carries no item, so its parent passes the value through `with:`; a child that lacks it is
  cancelled as `precondition_failed` before any node runs, with the reason as its `error`, and
  the parent's node fails as `Sub-run '<child>' was cancelled: <reason>`.
- `result_of` with `default:` or `required: true` is contradictory, and the workflow is refused
  at load, naming the input and both keys. A dry run has no item and previews an unsupplied
  `result_of` input as `null`.

`archon workflow runs --item <key>` shows, for each run, `hasResult`: whether a reader would
get a value from it, `resultCommit`: the commit its result holds at, and `changeSize`: how
large the change was when the run completed or failed (`files`, `added`, `removed`) from
`base`, the merge base of `commit` with the run's landing branch (`$BASE_BRANCH`), to
`commit`, the clean commit it ended on: what a pull request to that branch shows. A merge of
the landing branch into the change adds nothing to it. `changeSize` is `null`, never zeros,
when the checkout ended on no clean commit, the run resolved no landing branch or no single
remote, or the landing branch shares no commit with the change. The landing branch is read
as last fetched; the [CLI reference](/reference/cli/#items) says where and lists every case.

### The result that holds at this run's commit

A result is true for one commit: a review approved the change as it was, not as it is after a
later push. The engine records the commit each completed run's result holds at. Add
`at: checkout` to a `result_of` input to read only a result that holds at the commit this
run's checkout started on:

```yaml
inputs:
  approval:
    result_of: review
    at: checkout    # the latest completed `review` whose result holds at this run's commit
```

- A run's result holds at commit C when its checkout was clean at C when its `returns:` node
  completed, and still is when the run completes. A build whose `returns:` node commits holds
  at the commit it made; a review that does not change its checkout holds at the commit it was
  given.
- A result holds at no commit when:
  - the checkout had an uncommitted or untracked change at either point. A validation that
    passed with an uncommitted file present did not pass at the commit. Ignored files do not
    count;
  - anything moved HEAD after the `returns:` node completed, even to another commit and back,
    so the result is not taken to be about a commit it never judged. The engine sees a move in
    the reflog of HEAD and of its branch; a checkout whose HEAD, or the branch it is
    on, keeps no reflog (`core.logAllRefUpdates` off when it was created) cannot show it did
    not move, so its results hold at no
    commit;
  - another node of the same layer ran, or could still start, beside the `returns:` node. It
    may have moved the checkout while the `returns:` node judged, and the engine cannot tell
    that commit from one the node made itself. A sibling already skipped by its `when:` or
    replayed by a resume, or a layer that runs one node at a time, does not count. Give a
    commit-bound `returns:` node its own layer;
  - the workflow declares `mutates_checkout: false` and the commit is not the one the run
    started on, or anything moved HEAD since its first pass began, even to another commit and
    back. Such a run does not hold others out of its checkout, so another run can move its checkout while it judges;
    it never commits itself, so any move came from elsewhere. A resumed run of such a workflow
    whose earlier pass completed a node holds at no commit: no mark covers that pass;
  - the run is outside a git repository, on a commit-less branch, or on a backend the engine
    cannot read from (a container);
  - no `returns:` node completed in the pass that completed the run: none is declared, or a
    resume reused the one a failed pass completed;
  - the run completed before results were recorded at commits.
- The value is `{ commit, result }`: `commit` is the commit the result holds at, and `result`
  is what that run returned. It is the latest completed run of the workflow on the item whose
  result holds at that commit, or `null`. It is never the latest run in its place: when the
  change has moved to a commit no run of the workflow holds at, the value is `null`, and the
  start message names the latest run of that workflow and the commit it holds at.
- The commit is read from this run's starting checkout. A dirty checkout still reads at its
  HEAD commit, because a land merges commits, not worktree changes. A checkout at no commit
  reads `null`.
- `at:` without `result_of:` is contradictory, and the workflow is refused at load. A dry run
  previews the input as `null`, as it does any unsupplied `result_of`.

A result at a commit is not an approval by itself: it is whatever the stage returned there,
and the reading node judges it. A land stage runs on the change's own checkout, for example
started on the build's branch with
[`checkout: ended-run`](/guides/workflow-triggers/#work-in-the-checkout-the-ended-run-left).
It merges `approval.commit`, not its HEAD when it acts, and only when the verdict approves:

```yaml
name: land
description: Merge the commit the review approved.
inputs:
  approval: { result_of: review, at: checkout }
returns: decide
nodes:
  - id: decide
    runtime: bun
    script: |
      import { execFileSync } from 'node:child_process';
      import { emit, item } from 'archon:script';
      const approval = JSON.parse(process.env.INPUTS_APPROVAL ?? 'null');
      if (approval === null) {
        // Say where the latest review holds, whatever it returned, and do not merge.
        const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
        // Runs read in start order; the latest review is the one that completed last.
        const reviews = (item()?.runs ?? [])
          .filter(run => run.workflow === 'review' && run.status === 'completed')
          .sort((a, b) => String(a.completedAt).localeCompare(String(b.completedAt)));
        const at = reviews.at(-1)?.resultCommit ?? 'no commit';
        emit({ merge: null, message: `the latest review holds at ${at}, the change is now at ${head}` });
      } else if (approval.result.verdict !== 'approve') {
        emit({ merge: null, message: `review at ${approval.commit} returned ${approval.result.verdict}` });
      } else {
        // Merge exactly this commit; a forge merge given this SHA refuses if the remote moved.
        emit({ merge: approval.commit, message: null });
      }
```

`item().runs[].resultCommit` and `archon workflow runs --item <key> --json` show the commit
each run's result holds at, so a node that got `null` can say why. `changeSize` beside it lets
a stage see whether the change grew since an earlier run on the item.

### Reading an item's earlier runs

A stage that needs every earlier round on its item, not only the latest result, declares a
`history_of` input naming the workflow, and optionally `reset_on`, the workflow whose
completion starts a new count:

```yaml
name: verdict
inputs:
  rounds:
    history_of: stage-check   # every completed `stage-check` run on this run's item
    reset_on: plan            # ...since `plan` last completed on it
nodes:
  - id: judge
    prompt: |
      The earlier rounds since the plan, oldest first: $INPUTS.rounds
      ...
```

When a run starts, at the same moment and from the same read as a `result_of` input, the
engine fills each `history_of` input the run was not supplied with a JSON list, oldest first.
Each entry is one completed run:

| Field | Value |
|-------|-------|
| `run_id` | The run's id. |
| `completed_at` | When it completed, as an ISO timestamp. |
| `result` | What a `result_of` input reading that run gets: its `returns:` value, or `null`. |
| `asks` | The [asks](#asks-decisions-a-run-leaves-on-its-item) it left, in the order it wrote them. Each has `name`, only when the ask has [one](#named-asks-find-an-answer-by-its-name); `question`; `recommendation`, `{ option, why }` or `null`; `answer`, `{ option, text }` once an operator answered it, else `null`, where `option` is the chosen option's id (`other` for an answer in the operator's own words) or `null` for an answer that chose none of its options; and `closed`, how it closed (`answered`, `withdrawn`, `replaced`), or `null` while it is open. |

- Only **completed** runs count, as with `result_of`: a failed, cancelled, paused or running
  run is not in the list. An item with no such run gives `[]`.
- With `reset_on`, the list holds the runs that completed after the last completed run of
  that workflow on the item. Runs are ordered by when they completed, in the order the
  engine recorded their completions, so two runs that completed in the same second are on
  the side of the reset they completed on, and a run that started before the reset and
  completed after it is in the list. Without `reset_on`, or before that workflow has
  completed on the item, every run counts. It is the same rule a [start limit](/guides/workflow-triggers/#limit-how-often-a-stage-starts-on-an-item)'s
  `resetOn` follows, read from the item's runs rather than the limit's own record: deleting
  the reset run brings the runs before it back into the list, while the start limit still
  counts from that reset.
- The list has no size bound: each entry holds its run's whole result.
- The start says on the run's conversation how many runs each input read and since which run.
- An unreadable run on the item, or an unreadable terminal record or ask row of a run in the
  list, fails the starting run; no part of the list is read in its place. An unreadable
  terminal record of a run outside the list, such as the reset run, does not.
- In a pack's workflow, bare names in `history_of` and `reset_on` name the pack's own
  workflows, as they do in `result_of`.
- As with `result_of`: a supplied value wins, the value is kept on resume, a start with no
  item is refused unless the input is supplied, and a `workflow:` child gets it from its parent's
  `with:`.
- `history_of` with `default:`, `required: true` or `result_of`, `reset_on` without
  `history_of`, and `reset_on` naming the same workflow as `history_of` are contradictory,
  and the workflow is refused at load. A dry run has no item and previews an unsupplied
  `history_of` input as `[]`.

## Reading a project's items over a window

`items()` reads the items of the run's project that had a run started in a window, each as
`item()` reads one, with all of its runs, but for the item's `spend` and each run's `spend.coverage`,
which only a read of one item has. Here a run's `spend` is the total stored on it, so for a run
that has not ended it is null or left from when it last stopped (paused, failed or cancelled);
read what such a run has spent so far
with `item()` or [`archon workflow get`](/reference/cli/#workflow-get). `items()` is [`archon workflow items`](/reference/cli/#workflow-items),
and returns `{ window, items, next }`. A page holds at most 100 items, but each item is read
whole, so a page has no byte bound: emit what the node computes from the pages, not the pages
themselves. Pass `next` back as `after` to read the following page:

```yaml
nodes:
  - id: merged
    runtime: bun
    script: |
      import { emit, items } from 'archon:script';
      let page = items({ since: '30d', limit: 100 });
      const keys = [];
      for (;;) {
        keys.push(...page.items.filter(read => read.merged !== null).map(read => read.item.key));
        if (page.next === null) break;
        page = items({ after: page.next, limit: 100 });
      }
      emit({ keys });
```

`since` and `until` take [`archon metrics`](/reference/cli/#metrics-name) syntax and default to
the last 30 days; `after` is passed alone. A figure over the items, such as a merge rate, needs
no script: a pack [declares it as data](/guides/metrics/#item-metrics-a-pack-declares) and
`archon metrics --project` evaluates it. Like `item()`, it runs on the host.

## Reading another run's result

`runResult(id)` reads one run of the run's own project by its full id: the run's `status`,
the `outcome` it ended with, and `result`, the value a [`result_of` input](#reading-an-earlier-runs-result)
naming it would read. It is [`archon workflow result`](/reference/cli/#workflow-result). A
run that is still active, did not complete, declares no `returns:`, or returned text past
the output cap comes back with its status and `result: { kind: 'none', reason }`, never as
an empty value. The run's `cancelledByNode` is `{ nodeId, reason }` when its own `cancel:`
node ended it, and `null` for any other run and for runs recorded before the engine kept
that node. Read the runs an `item()` or `items()` read marks `hasResult`:

```yaml
nodes:
  - id: judged
    runtime: bun
    script: |
      import { emit, items, runResult } from 'archon:script';
      const judgments = [];
      for (const read of items({ since: '7d', limit: 100 }).items)
        for (const run of read.runs.filter(run => run.hasResult)) {
          const { result } = runResult(run.id);
          if (result.kind === 'result') judgments.push({ item: read.item.key, value: result.value });
        }
      emit({ judgments });
```

A run of another project is refused (`HostCommandError` carrying `other_project`), as is an
id no run has (`not_found`). Each call is one host CLI start. Like `item()`, it runs on the host.

## Durable state documents

Use `archon state` for a standing agent's small JSON ledger, cursor or index when updates
can overlap, need audit history, or run on several hosts. `$STATE_DIR` remains the free-form
file area for caches and non-JSON data, with its existing concurrency limitations.
State documents use the selected store: files, SQLite or PostgreSQL. Container runs are
not supported because the CLI and store are not delivered there.

A document belongs to a project, shared by all its workflows, or to install scope
(`--install`), shared across projects. A node reaches only its run's project and install
scope. Choose names such as `review/acme/123` with slash-separated lowercase letters,
digits, `.`, `_`, or `-` (1–200 characters total); `archon state list --prefix review/`
finds them again. A document is any JSON value, so a markdown note is a JSON string;
`put --raw` and `get --raw` pass it as plain text. Use artifact pointers for large content:
a document's serialized JSON is capped at 64 KiB. Values are fetched explicitly; the engine
adds no state to prompts.

Every revision records its writer: the run and node path for a write from inside a run,
or the surface (`cli`) for any other write. It never records who made the change. If a
document needs to say where an entry came from (a person, an agent, a tool result), keep
that inside the document's own entries.

`put --if-revision 0` creates a document; subsequent whole-document changes must name the
revision read. Concurrent replacements have one winner; losers exit `3`. `patch` applies
JSON Pointer `set`, `remove`, or `append` operations to the latest revision; concurrent
patches serialize instead of racing, though an earlier write can make a later patch invalid.
When a patch was computed from what you read, such as setting a field to a value you
derived from its old one, pass `patch --if-revision <n>` so a concurrent change makes it
exit `3` instead of being silently replaced. Appending an item, or setting a key only you
write, can patch the latest revision without it.
An absent document starts as `{}`; appending to `/seen` creates the array. Invalid patches
or oversized values exit `4` and write nothing. Exit `5` means the CLI opened a different
store than the run's. Exit `2` means `claim` found nothing claimable. Exit `1` means usage
or storage failure.
The [CLI reference](/reference/cli/#state) describes pointer and tombstone semantics.

A run can claim a document with a lease: `put` or `patch` with `--lease` takes it in the
same write that marks the document as claimed, and `--release-lease` gives it back in the
write that records the outcome. Reads report the lease with `live`, so a workflow handing
out work never reads another run's status to decide whether a claim still stands. The
engine keeps a lease live while its run can still finish, including when the run is paused
or failed and can resume, and ends it when the run completes, is cancelled or abandoned, or
is deleted. A take while another run's lease is live exits `3`; taking over an ended lease is
an ordinary conditional write. A lease does not block other writers: writes without a lease
flag keep it. To make a write depend on the lease, pass `--held` to `put`, `patch` or
`delete`: the write happens only if the calling run holds the live lease, and otherwise
exits `3` with `reason: "lease_not_held"`. To hand out work, rank the candidates in a
script and pipe them to `archon state claim` as `[{"name", "ifRevision"}, ...]`: it takes
the lease of the first one that is unchanged and not leased by a live run, reports why it
passed over the earlier ones, and exits `2` when none is claimable. What a document means
once its lease has ended stays with the workflow. See the
[CLI reference](/reference/cli/#state) for the fields.

Let the agent judge what to remember, then commit its structured output in a script node
when the write must happen. For example, a review agent returns a completed PR identifier;
its dependent host-side node appends that identifier to a ledger:

```yaml
nodes:
  - id: review
    prompt: Review the supplied PR and return its identifier after completing the review.
    output_format:
      type: object
      properties:
        completed_pr: { type: string }
      required: [completed_pr]
  - id: commit-state
    depends_on: [review]
    runtime: bun
    with:
      completed_pr: $review.output.completed_pr
    script: |
      const command: string[] = JSON.parse(process.env.ARCHON_CLI_COMMAND!);
      const child = Bun.spawn([...command, 'state', 'patch', 'review/ledger'], {
        stdin: 'pipe', stdout: 'inherit', stderr: 'inherit',
      });
      child.stdin.write(JSON.stringify({ops: [
        {op: 'append', path: '/seen', value: process.env.INPUTS_COMPLETED_PR},
      ]}));
      child.stdin.end();
      if (await child.exited !== 0) throw new Error('State commit failed');
```

This recipe runs on the host. Container-isolated nodes cannot use `archon state` in
this release: they do not receive the host's `ARCHON_CLI_COMMAND` or access to its store.
Commit state in a host-side step. `$STATE_DIR` remains available for free-form files on
the host, but it also is not mounted into container runs.

Bash/script nodes already receive `WORKFLOW_ID` and `ARCHON_NODE_EXECUTION`; writes
record their run ID and node path. On the host, `archon` on their PATH is an engine-written
shim that runs the JSON argv in `ARCHON_CLI_COMMAND`, so `archon state …` reaches the engine
running the run (see [workflow host integration](/reference/forge/#workflow-host-integration-and-audit)). If the nested CLI opens a store that does not know the
run, it refuses the write (exit `5`) instead of writing to another project. Operators can inspect
`archon state log review/ledger` and correct a value using `put --if-revision` or `patch --if-revision`.

An AI node's agent can also write state itself, by running `archon state` from its shell.
On Claude, Codex and Pi the agent's shell receives the same `WORKFLOW_ID` and
`ARCHON_NODE_EXECUTION`, and `ARCHON_CLI_COMMAND` on the host (empty in a container run),
so the write records the run and the AI node's path. It also receives `ARTIFACTS_DIR`, the
same directory `$ARTIFACTS_DIR` names in the node's prompt, where a provider can keep per-run files. On the host the shell's PATH also starts
with the `archon` shim for that command; a Codex shell keeps Codex's own PATH, so invoke the
argv there. The agent's provider process and shell get `ARCHON_HOME` empty, in container
runs too, so a slip such as `rm -rf "$ARCHON_HOME"` after a skipped `export` cannot name the
install; the install's home is in `ARCHON_INSTALL_HOME`, which `archon` reads when
`ARCHON_HOME` is empty, so `archon` there (shim or argv) still acts on the run's install, and
a scratch `ARCHON_HOME` the agent exports still wins. Bash and script nodes get the install's
`ARCHON_HOME`, also in a run the agent starts from its shell. Configured project env cannot override these keys. Any process that sets a run's `WORKFLOW_ID` and matching
`ARCHON_NODE_EXECUTION` is recorded as that run: the writer is provenance, not access control.

The ledger prevents lost state updates; it does not make an external review/comment and
the state commit one transaction. Use resource admission to serialize work that must not
repeat an external action. Retention is operator-run: `archon workflow cleanup --days <n> --yes`
removes old history but retains each latest revision, including tombstones. Keeping the
tombstone prevents a recreated document from reusing an old revision and accepting a stale write.

### When you *want* output in the repository

`$STATE_DIR` and `$ARTIFACTS_DIR` both live outside the repo on purpose: run output should
never land in a user's git history, and inside an isolated run anything written to the
worktree is destroyed at cleanup. Three sanctioned ways to get content into git anyway:

1. **It is repo content.** Documentation, generated code, a committed spec: write it into
   the worktree like any other file and let the workflow commit it normally. This is not an
   exception; it is the normal path for anything that *is* source.
2. **An explicit copy node.** Produce the file in `$ARTIFACTS_DIR`, then add a `bash:` node
   that copies exactly what should be versioned into the worktree, and commit it. The copy
   is visible in the DAG, so "why is this in my repo" has an answer.
3. **Traceability without git.** If you only need to *find* the output later, you do not need
   it in the repo at all: the artifact routes (`GET /api/runs/:runId/artifacts`) and
   `output_type` sidecars address a run's output by run id and by type.

## Composing Another Workflow with `include:`

An `include:` node runs another workflow's nodes as part of this one. This lets you factor a
shared block of nodes (for example a multi-step review flow) into its own workflow file and
reference it from many workflows, instead of copy-pasting the nodes and letting the copies
drift apart.

**A node runs with the configuration its own workflow file declares; the run owns isolation,
interactivity and budget.** That one sentence is the whole rule. A composed workflow
that declares `provider: codex` / `model: large` / `effort: high` runs on exactly those,
whichever workflow composed it, and a composed workflow that declares nothing resolves from
your config, tier presets and personal AI preferences at run time, exactly as it would on its
own. The composing workflow contributes ordering and gates; it does not reach inside.

```yaml
nodes:
  - id: pr
    include: open-pr

  # Inlines every node from code-review, attached after pr.
  - id: review
    include: code-review
    depends_on: [pr]

  - id: summary
    prompt: "Summarize the review findings for the PR author."
    depends_on: [review]   # resolves to the included workflow's terminal node
```

The include target (`code-review` here) is an ordinary workflow file discovered by
name, honoring the usual precedence (`bundled` < `~/.archon/workflows/` < repo
`.archon/workflows/`).

### What travels, and what belongs to the run

At load time each workflow's **node-affecting** configuration is written onto its own nodes
and then removed from the definition, so nothing can fall back to an outer file's values:

| Field | Composed behaviour |
|---|---|
| `provider`, `model`, `effort`, `fallbackModel`, `betas`, `sandbox`, `persist_sessions` | **Travel** with the workflow, onto its own nodes that reach a provider: agent and loop nodes, and `loop_group` nodes. `persist_sessions` goes only to agent nodes outside a `loop_group` body that are not `context: same`. A `bash:`, `script:` or other node that takes no AI turn gets none of them. A node's own value always wins. `archon validate` judges this same collapsed graph; a finding about a field that travelled tells you to change it at workflow level. |
| `requires` | **Unions** into the composing workflow, so a missing capability refuses the run at invocation instead of failing mid-block. |
| `inputs`, `returns` | **Consumed** by composition: `inputs:` validates the caller's `with:`, `returns:` selects `$includeId.output`. |
| `returns.outcome` | **Owned by the workflow being run.** An included workflow's declaration does not propagate to its composer. A top-level composer may declare its own outcome in its own `returns:`; an include alias is rebound before that contract is validated. |
| `worktree`, `container`, `budget` | **Run-owned.** Whoever starts the run decides these; a composed file's values are dropped with a load-time warning. Declare them on the top-level workflow. |
| `mutates_checkout` | **Run-owned.** It is dropped with the same warning, including under `include:` + `fan_out:`, whose instances run inside the composing run. |
| `webSearchMode` | **Dropped, and this one is a real gap.** It is the only workflow-level field with no per-node counterpart, so there is nowhere for it to travel. Set it on the top-level workflow, where it then applies to every node in the run. |

Two consequences worth knowing:

- **A composition can span providers.** Parent on Claude, one composed block on Pi, another
  on Codex, all in one run: each resolves independently. `archon workflow dry-run
  <name>` prints each node's effective provider and model and where the value came from.
- **A composed workflow's first AI node starts a fresh session**, exactly as it would if
  you ran that file on its own, even when the preceding node used the same provider. That
  holds when the block starts with a `bash:` or `script:` node too: the first AI node
  after it is still fresh. Set `context: shared` on that node if you deliberately want the
  caller's thread to continue into the block.

### How expansion works

Expansion happens at **load time (discovery)**, before the workflow ever runs. By the time
the executor sees the DAG there are no include nodes left: the inlined nodes are ordinary
executable nodes in the include's containing scope, so runs, events, resume, and answers all
behave exactly as if you had written the nodes by hand. A top-level include produces top-level
nodes; an include in a `loop_group` body produces body-local nodes. There is no separate child run.

- **Namespacing.** Each included node `n` receives id `<includeId>__<n.id>` (double
  underscore) within that scope. Including `code-review` under `id: review` yields
  `review__scope`, `review__code`, `review__synthesize`, and so on. These
  namespaced ids are what appear in the event stream and in `archon workflow get <id>`;
  body-local events additionally carry their enclosing group prefix. To show such a node
  by a readable name, read its `composed` origin instead of splitting the id: a node
  event, its stored `data.node` and a Web `dag_node` frame carry `composed: { nodeId,
  workflow, includes }`, the id as written, the workflow that declared it, and the
  include ids that brought it in, outermost first. A node the run's own workflow
  declares has no `composed`.
  Ids inside a `loop_group` body are not prefixed. So an include id, like a plain node id,
  cannot equal the id of a node in a `loop_group` body in its scope, including a body
  inside an included block, nor a namespaced id beside it. Loading fails and names both
  nodes; rename the include.
- **Edges and command bodies.** Internal `depends_on` edges and `$id.output` references are
  rewired to the namespaced ids automatically. This includes named `command:` and
  `loop.command` files: discovery resolves their bodies and compiles them into the flat DAG
  before namespacing. Compilation recurses through nested `loop_group` bodies. An unresolved
  included command cannot start a fresh execution because its references cannot be proven safe.
  Command nodes fail composition immediately; loop commands retain a private compilation error
  so a paused loop can still resume from its persisted, validated prompt snapshot.
  The include node's `depends_on` and default `trigger_rule` wire the block's
  **entry** nodes (those with no upstream inside the block). The include's `when:`
  gates the **whole block**, including descendants. Cached nodes on resume are checked
  against the gate again. Inside a `loop_group`, that gate reads `$LOOP_PREV` from the
  loop containing the include, even when a descendant runs inside a nested loop.
  If both the include and an entry define `when:` and either condition joins clauses
  with `||` (a `||` inside a quoted value does not count), loading fails because the grammar cannot
  group them without changing precedence; put the gate only on the include or inside the block.
- **Sink asymmetry (a downstream node depending on the include).** A `depends_on:
  [<includeId>]` on a downstream node fans out to **all** of the block's sink nodes (every
  node with no dependents inside the block), so it waits for the whole block to finish.
  But `$<includeId>.output` resolves to only the **primary** sink: the first sink in
  definition order (the same terminal-selection rule `loop_group` uses). For a
  single-sink block like the review block the two coincide; they differ only when a block
  has multiple leaf nodes.
- **Output.** `$<includeId>.output` in another node resolves to the block's primary sink,
  including when it appears in that node's `command:` or `loop.command` file body. In the
  example, `$review.output` is the output of the block's `implement-fixes` node.
- **Inside a `loop_group` body.** An include expands inside that sealed body at load time.
  Its nodes keep the usual `<includeId>__<nodeId>` names, then the loop runtime prefixes
  persisted step names with the group id (for example `fix-loop.review__synthesize`). Every
  iteration re-runs the expanded nodes exactly like equivalent inline body nodes. The group's
  `until_bash` can read `$<includeId>.output` and expansion binds it to the block's declared
  `returns:` node. A `workflow:` node is different: it creates a child run at runtime and
  remains unsupported inside a loop-group body.

### Passing values into an included block

An include can pass an identifier-keyed map of JSON values through `with:`. The included
block uses those values through `$INPUTS.<name>` in its inline text:

```yaml
# parent workflow
nodes:
  - id: plan
    prompt: Plan the requested change.

  - id: review
    include: reusable-review
    depends_on: [plan]
    with:
      plan: $plan.output
      base_branch: main
```

```yaml
# reusable-review workflow
nodes:
  - id: inspect
    prompt: Review $INPUTS.plan against $INPUTS.base_branch.
```

Input names must start with a letter or underscore and may then contain letters, numbers,
underscores, or hyphens. Values may be any JSON value (string, number, boolean, null, array,
object) and are inserted verbatim into prompt text during load-time expansion: they are
**never expressions**: nothing is evaluated, computed, or interpreted. A string value is
spliced in as text exactly as written; a non-string value keeps its logical type wherever the channel
is typed (a nested `with:` value position) and arrives as its canonical JSON text on text
surfaces, including `INPUTS_*` environment variables and a script's `input()`. An inserted `$node.output` reference
remains a reference and resolves through the normal runtime output substitution. A missing
input referenced by the block is a load error. Whether **extra** caller keys are allowed
depends on whether the block declares `inputs:` (see
[Workflow Signature](#workflow-signature-inputs-returns-and-inputs)): a block with no
`inputs:` ignores unrecognized keys; a block that declares `inputs:` rejects an undeclared
key at load. The exception is a block included from its includer's own pack: it reads that
pack's settings without declaring them, so a setting it reads need not be passed, and a
setting passed through `with:` is not refused. Any other undeclared key is still refused (see
[Pack settings](#pack-settings)).

An object value is a literal, with two exceptions. An object with exactly the shape
`{ from, if_skipped }` (`if_skipped` optional) is the binding directive, with the same
rules as on a command or script node (see
[Reading across a skipped branch](#reading-across-a-skipped-branch)): `from` must be one
whole `$node.output[.field]` reference, so a plain `{ from: alice }` is a load error. It
reads the producer's value with its type when the producer ran, `if_skipped` when it was
skipped, and fails the reading node when it failed. As on a command node, the include must
list the producer in `depends_on` and use a `trigger_rule` that lets the block start when
the producer was skipped, such as `all_done`:

```yaml
  - id: review
    include: review-block
    depends_on: [fix]
    trigger_rule: all_done
    with:
      fixes: { from: $fix.output.summary, if_skipped: null }
```

The directive resolves at run time, so the block can read the input only where a run-time
value can go: a `command:` or `script:` node's `with:` value that is exactly
`$INPUTS.<name>`, a `workflow:` node's or nested include's `with:`, the
`INPUTS_<UPPER_SNAKE>` env var of a `bash:` or `script:` node or a `loop:` or `loop_group:`
`until_bash:` check, and an AI node's prompt or command body. Any other surface that names the input, such as `when:`, `systemPrompt:`, a
`loop:` prompt, or an attention message, is substituted at load, so it is a load error that
names the node and field.

A plain value that is exactly one `$node.output[.field]` reference follows the same rule
wherever the block reads the input as a value: a `with:` value that is exactly
`$INPUTS.<name>`, or an `INPUTS_<UPPER_SNAKE>` variable. When the producer did not run, the
reading node fails. Every `bash:` and `script:` node of the block, and every `until_bash:`
check, receives all of the block's inputs, so each of them fails, also one that never reads
that input. Where `$INPUTS.<name>` stands in a prompt or other text, the reference itself is
inserted there at load, and the whole output of a skipped node is empty text. Pass
`{ from: $node.output }` to make an AI node's prompt fail instead.

The second exception is `{ outputs }` with an optional `if_unreadable`: only a script
node's own `with:` reads it (see
[Binding every output of a type](#binding-every-output-of-a-type)), so here it is a load
error naming the input. Any other object, such as `{ from: alice, to: bob }`, stays a
literal. A directive-shaped object always means the directive; there is no escape for
passing one as data. Only a top-level value is read this way, so the same object nested
inside an array or another object (`[{ from: alice }]`, `{ user: { from: alice } }`)
passes as a literal. The same rules hold for a `workflow:` node's `with:`.

Substitution applies everywhere the value could reach the model, including inside Markdown
code fences and inline code spans: `$INPUTS.<name>` has no documentation-only meaning, so a
fenced occurrence is still a live parameter.

Executable source never receives the value. In an inline `bash:` body and in `loop.until_bash`
or `loop_group.until_bash`, the macro becomes a double-quoted reference to the input's
environment variable: `$INPUTS.base_branch` expands to `"${INPUTS_BASE_BRANCH}"`, so a value
containing `$(...)` or quotes stays data. Write the macro bare: the expansion brings its own
quotes, so `"$INPUTS.base_branch"` becomes `""${INPUTS_BASE_BRANCH}""`, which leaves the
reference unquoted and splits a value containing spaces. Inside single quotes the reference
stays literal, and inside a heredoc its quotes become part of the text; read
`$INPUTS_<UPPER_SNAKE>` directly there. An inline `script:`
body (`bun` or `uv`) has no language-neutral quoting form, so `$INPUTS.<name>` there is a load
error naming the variable to read instead (`process.env.INPUTS_BASE_BRANCH`,
`os.environ["INPUTS_BASE_BRANCH"]`).

#### Command bodies use the same explicit interface

Named `command:` and `loop.command` files are the preferred home for substantial prompts and
can use both workflow-local `$node.output` references and declared `$INPUTS.<name>` values.
For an `include:`, Archon resolves and snapshots the command body during load-time composition,
then applies the same input binding and node-id namespacing as an inline prompt. The authored
workflow stays command-first; the executor receives a deterministic flat DAG.

Every live reference in the command body must belong to the included workflow's lexical node
scope. A direct `$caller.output` reference is rejected whether or not the parent happens to
have a node called `caller`; declare an input and pass it with `with:` instead. Failure to
resolve or read an included command is never a warning or best-effort bypass: a fresh execution
fails before an AI turn. A paused loop remains resumable from its saved prompt snapshot even if
the command is later deleted or made invalid.
Canonical references are live even inside Markdown code fences and inline code because runtime
substitution is syntax-agnostic.

Named `script:` files are different: they are opaque programs, not prompt templates. Archon
does not scan or rewrite their source, so it delivers a composed workflow's declared inputs to
them the same way it delivers everything else user-controlled, as environment variables.
Every `bash:` and `script:` node, and each `loop.until_bash` and
`loop_group.until_bash` completion check (including checks after resume), receives its
workflow's resolved inputs as `INPUTS_<UPPER_SNAKE>` (hyphens fold to underscores, so `base-branch` arrives as
`INPUTS_BASE_BRANCH`), whether the body is inline or a named file:

```bash
# inside the composed workflow's own script, named or inline
echo "reviewing $INPUTS_PLAN against $INPUTS_BASE_BRANCH"
```

The names are the ones the node's **own** workflow declared, at any nesting depth: a block
three files deep still reads its own input names, not the caller's. Values are delivered
through the environment and never spliced into the source, so a value containing shell
metacharacters is data, not syntax. In an included `bash:` or `until_bash` body the
`$INPUTS.<name>` macro is a shorthand for the same variable (see above); an inline `script:`
body must read the variable.

`workflow:` sub-runs deliver the same `INPUTS_<UPPER_SNAKE>` variables, from inputs persisted
in the child's run metadata.

### Resuming a caller's session from a block

Declare a session input in the included workflow and name it in `context.resume`:

```yaml
inputs:
  reviewer:
    session: true
nodes:
  - id: follow-up
    prompt: Address the remaining review findings.
    context: { resume: $INPUTS.reviewer }
```

The caller passes a source it declares in scope:

```yaml
nodes:
  - id: review
    prompt: Review the change.
  - id: fix
    include: review-follow-up
    depends_on: [review]
    with: { reviewer: review }
```

A source may be a node id or an include id. An include id uses that block's `returns:` node,
or its first sink if it has no `returns:`. A block can forward its own session input to a nested
block with `with: { reviewer: $INPUTS.reviewer }`. In a `loop_group` body, a source follows the
same scope and ancestry rules as an inline `context.resume`. Loading checks that the resolved
source runs upstream and produces a session. The flattened graph holds an ordinary named resume,
so the [provider rules](#addressable-session-ancestry) apply to it unchanged: `archon validate
workflows` and the run start check the providers the source and the block's step resolve to.
A block that declares a session input but never resumes it or passes it on loads with a warning.

Session inputs can cross static includes. An `include:` with `fan_out:` refuses session inputs
at its boundary. A nested static include inside a fan-out block can still resume a source from
its own instance.

### Limits of `include:`

- **No deep access.** A parent can read `$includeId.output` (the terminal) but not the
  output of an individual node inside the block. The block's internal node names are an
  implementation detail.
- **Literal targets only.** `include:` requires an exact, case-sensitive workflow name: no
  `include: $something` and no cross-repo includes.
- **No child runs inside a `loop_group` body.** A `workflow:` node remains unsupported there;
  use `include:` when the reusable nodes should participate in the same run and repeat as
  part of the group's static body.
- **Depth-capped and cycle-checked.** Includes may nest up to 3 levels deep; cycles
  (`A` includes `B` includes `A`) and over-deep chains are load errors that drop only the
  offending workflow: other workflows still load.

A workflow used purely as a building block still appears in
`archon workflow list`. Mark it as a building block in its `description:` so it isn't picked
for a standalone run.

## Workflow Signature: `inputs:`, `returns:`, and `$INPUTS`

A workflow can declare a **structural signature** (what it takes and what it returns) so a
reusable block has an explicit, caller-facing contract instead of relying on positional
accidents. Two workflow-level fields:

```yaml
name: review-block
description: Reviews a diff — composes into a parent, and runs on its own
inputs:
  diff:
    required: true
    description: the diff to review
  style:
    default: strict
returns: { node: synthesize, outcome: green }   # the result node, and the outcome it decides
nodes:
  - id: gather
    prompt: Gather context for $INPUTS.diff (style $INPUTS.style).
  - id: synthesize
    prompt: Synthesize a review from $gather.output and report whether it is green.
    depends_on: [gather]
    output_format:
      type: object
      properties:
        review: { type: string }
        green: { type: boolean }
      required: [review, green]
  - id: implement-fixes
    prompt: Apply the fixes.
    depends_on: [synthesize]
```

- **`inputs:`**: a map of input name → `{ required?, default?, description?, result_of?, at?, history_of?, reset_on?, session? }`. `required: true`
  and `default:` are mutually exclusive (a required input has no default; declaring both drops
  the key at load with a warning). `result_of: <workflow>` fills an unsupplied input with what
  the latest completed run of that workflow on the run's item returned (in a pack, a bare name
  is the pack's own workflow), and excludes both
  (see [Reading an earlier run's result](#reading-an-earlier-runs-result)). `at: checkout`
  narrows `result_of` to the latest run whose result holds at this run's commit, read as
  `{ commit, result }` (see [The result
  that holds at this run's commit](#the-result-that-holds-at-this-runs-commit)). `history_of:
  <workflow>` fills an unsupplied input with every completed run of that workflow on the item,
  oldest first, since `reset_on: <workflow>` last completed (see [Reading an item's earlier
  runs](#reading-an-items-earlier-runs)). `session: true` declares a session input, which only an
  `include:` can pass (see [Session input declarations](#session-input-declarations)). Values come
  from `with:` on the `include:`/`workflow:` node that references this workflow, or, for a direct
  run of a workflow with no session input, from `--input name=value` on the CLI or
  the run form in the web console (see [Running a workflow that declares
  inputs](#running-a-workflow-that-declares-inputs)). Whichever channel supplies them, the same
  contract applies: a missing **required** input and an **undeclared** key are both rejected, and
  a declared `default:` fills an omitted input. A workflow with **no** `inputs:` keeps the old
  lenient behavior: supplied keys **pass through unvalidated**: they are recorded on the run
  and still resolve as `$INPUTS.<name>` / `INPUTS_<UPPER_SNAKE>`, they are simply never checked
  against a declaration, because there isn't one.
- **`returns:`**: the **node id** whose output IS the workflow's result, written
  `returns: <id>` or `returns: { node: <id>, outcome?: <field>, asks?: <field>, options?: [...], names?: [<name>], other?: <boolean>, waits?: <field>, ends?: [<outcome>], summary?: <field> }`. It selects by id, so it works for any node type
  and even a **non-sink** node (a node other nodes depend on). For an `include:` block,
  `$blk.output` resolves to the `returns:` node; `depends_on: [blk]` still waits on every
  terminal node. For a `workflow:` sub-run child, the child's terminal output (threaded back as
  `$node.output`) becomes the `returns:` node's output. Everything else the engine reads from
  that output is a key of the object form; an unknown key fails the workflow at load.
- **`returns.outcome`**: an optional property of the `returns:` node's output whose value is the
  outcome the run completes with. The selected node must declare an object `output_format`
  (`type: object`) whose `properties` declares the field and whose `required` guarantees its
  presence; otherwise the workflow fails to load. The field takes one of two forms:
  - **A boolean.** Its schema must guarantee `type: boolean`. Declarations and guarantees may
    come from the root or through `allOf`, `anyOf`, or `oneOf`. Root and `allOf` constraints
    combine; every `anyOf`/`oneOf` alternative except literal `false` must supply each
    guarantee unless an enclosing constraint already supplies it. Only literal `false` is
    exempt: the loader does not detect other impossible branches such as `{not: {}}`. A `true`
    branch adds no constraint. Exact `true` completes the run with outcome `succeeded`, exact
    `false` with `failed`.
  - **A named outcome.** A root property declared `type: string` with a non-empty `enum` of
    strings, such as `{ type: string, enum: [built, stop] }`. The run completes with the value
    as it is. A string with no `enum` fails to load, and so does an `enum` with an empty
    string among its values: an outcome is a name an operator and a later stage read.

  It cannot select a `loop_group` (which returns raw text) or a fan-out `workflow:` node (which
  returns an aggregate array); add a structured collector node after either one. The removed
  `outcome_field:` key fails to load with a message naming `returns: { node, outcome }`.

  The outcome is written once, in the write that completes the run, so a run that has an
  outcome has ended. A failed, cancelled or paused run has none, even when its `returns:` node
  completed; what that node said stays readable from its `node_completed` event (`archon
  workflow get <run-id> --json --verbose --events`). If the node completed with a value its
  declaration does not admit, the run fails naming the field instead of completing. A
  completed run whose `returns:` node was skipped has none. The outcome is independent from
  lifecycle `status`: a run may be `completed` with outcome `failed`. Status still controls
  terminality, resume, cancellation, filtering, automation, and CLI exit codes.

- **`returns.asks`**: a property of the `returns:` node's output, defined and required by the engine, that holds the
  decisions the run leaves for an operator: its asks. See [Asks](#asks-decisions-a-run-leaves-on-its-item).

- **`returns.options`**: with `asks`, the one set of options every ask of the workflow offers,
  each with an `id`, what it `does`, what it `cost`s and an optional `label`. See [Declared
  options](#declared-options-one-set-for-every-ask).

- **`returns.other`**: with `options`, whether every ask also offers `other`, an answer in the
  operator's own words. `false` makes the declared options the only answers. See [Close
  `other`](#close-other-the-declared-options-are-the-only-answers).

- **`returns.names`**: with `asks`, the names an ask of the workflow may carry, so the stage that
  reads an answer finds it by name. See [Named asks](#named-asks-find-an-answer-by-its-name).

- **`returns.waits`**: a property of the `returns:` node's output, defined and required by the engine, that holds what
  the run's item now waits for outside Archon. See [Waits](#waits-what-an-item-waits-for-outside-archon).

- **`returns.ends`**: the outcomes that finish the run's item, such as a landed change or a
  dropped one. Each entry is a value `returns.outcome` can take: one of its `enum` values, or
  `succeeded` or `failed` for the boolean form. It needs `returns.outcome`, and a value the
  outcome cannot take or one listed twice fails the workflow at load. A workflow that declares
  `observes: true` cannot declare it.

  A top-level run on an item that completes with one of these outcomes ends the item. The
  write that completes the run records the same end
  [`archon item end`](/reference/cli/#item-end) records, `via: engine`, from the run
  and its `returns:` node, with the reason `Workflow '<name>' ended the item with outcome
  '<value>'`, followed by the `returns.summary` value when the run gave one. It does so even
  when the run also leaves an ask or a wait. The item leaves the attention queue, the asks
  and waits still open on it included (they stay open, and show again if a newer step opens
  the item), and the item read shows the end. The end sees the steps up to the finishing
  run, so a step started on the item after it, even one already finished, opens it. A stage the outcome starts does not
  keep the end from being written: an observing stage (a check after the merge) leaves it
  holding, and a step started on the item opens it, as any new step opens an end.

  Every other ending of a step stops its item. A top-level run on an item, of a workflow that
  does not declare `observes: true`, stops the item when it completes with an outcome that
  is not in `returns.ends`, or with no outcome at all, and leaves no ask and no wait. What
  the outcome is called does not matter, and no timer is involved. The write that completes
  the run records the stop, and
  [`archon workflow attention`](/reference/cli/#workflow-attention) lists the item as
  `stopped` until another step starts on the item, whatever its status, unless the item's
  [merge is recorded](/reference/cli/#item-merge-record). A stage the run's end starts on the
  item through a [run-ended binding](/guides/workflow-triggers/), its settled asks or one of
  its nodes is such a step once its run exists; while the start waits to be prepared (during
  an install hold too) or in its resource's queue, the stop is held back. A queued start of a
  stage that declares `observes: true` holds nothing back, and its run is no step, so the
  stop shows. A start not yet prepared has no role, so it opens an end only once it is
  prepared as a step. A `linked` binding starts on other items and
  moves nothing here. A
  run on no item, an observing run, a run that ended its item, and a run that left an ask or
  a wait stop nothing. A run whose end does start a binding also stops its item when
  admission refuses that start at its
  [start limit](/guides/workflow-triggers/#limit-how-often-a-stage-starts-on-an-item), or
  when that start is refused before launch, once the run's own asks and waits are closed; the
  listing then names the limit or the refusal. `archon validate workflows` warns for each
  outcome of a step workflow that does not end the item and that no binding its pack
  declares starts a step on (a binding that starts only an observing stage counts for none), saying when an ask or wait the workflow can leave would keep
  the item moving instead.

  `returns.final`, which marked an outcome as never stopping its item, was removed. A
  workflow that declares it fails to load with a message naming `returns.ends` and
  `observes`.

- **`returns.summary`**: a string property of the `returns:` node's output that the attention
  queue shows, as one line, on a `stopped` item: why the stage stopped. An end the run
  records gives it in its reason. The node's
  `output_format` must declare it with `type: string`; it need not be required, and a run that
  leaves it out shows none. It is read only because it is declared here, never because a
  property is called `summary`, and it changes nothing about the run.

```yaml
returns: { node: result, outcome: stage, ends: [landed], summary: why }
nodes:
  - id: result
    prompt: Say where the change stands.
    output_format:
      type: object
      properties:
        stage: { type: string, enum: [approve, replan, landed] }
        why: { type: string }
      required: [stage]
```

A run of this workflow that ends `landed` ends its item, with `why` in the reason. One that
ends `replan` with no binding for it and no ask lists its item as `stopped` with `why` as the
summary.

An included workflow's outcome declaration never becomes the composer's outcome, and a
`workflow:` child owns its outcome on its own run row; neither propagates implicitly to a parent.
The run row carries two columns. `completed_outcome` holds the outcome of both forms, and is the
one to read: when it is set, the run is over. `outcome` holds `succeeded` or `failed` for the
boolean form only, for readers that predate `completed_outcome`; both are written by the same
write. The REST run list, detail, and dashboard JSON expose both beside `status`.
CLI, console, chat, and adapter result surfaces show a non-null outcome separately from
execution status. `archon workflow run` follows the run and exits 0 when it completed or waits
for an operator, and 1 when it failed or was cancelled; with `--no-follow` it returns at the start.
Use `archon workflow wait <run-id>` to await a terminal transition or a pause and
`archon workflow get <run-id>` to inspect the current result.
See [`workflow run`](/reference/cli/#workflow-run). When no outcome is set, result
surfaces retain the normal status-only presentation. A dry run reports the same values as nullable
`completedOutcome` and `authoredOutcome` (the boolean form only), set only when the simulation
completed, derived from the declared return node's schema-valid stub (a structured value or JSON
string), or its schema-certified `bash:` / `script:` output with `--exec-code`. Its existing
`outcome` remains the simulation result and continues to control CLI exit codes and fixture
`expect` checks. Fixtures can independently assert the outcome with `fixture.authored`:
`succeeded` or `failed` for the boolean form, the value for a named outcome. Generated
placeholder stubs, including tolerated `all_done` joins, never decide an outcome.

### Asks: decisions a run leaves on its item

A stage that needs a decision it cannot make finishes its work and leaves an ask, instead of
pausing mid-run. `returns: { node: decide, asks: asks }` names the property of the returns
node's output that holds them. Nothing is inferred from a field's name: a workflow that does
not declare `asks` keeps an `asks` field as ordinary data.

The engine owns the ask schema (`packages/workflows/src/schemas/item-ask.ts`). Leave the
property out of the node's `output_format`: when the workflow is resolved, the engine adds its
schema there, so the provider call, output validation and a dry run all see it. The engine adds
the property to the node's `required` too, and every field of an ask is required, because a
provider in OpenAI strict mode (Codex) refuses an optional property. An empty list means there
is nothing to decide, so a `bash:` or `script:` returns node emits `"asks": []` when it leaves
none. An ask holds:

- `question`: one sentence that can be answered by picking an option.
- `context`: what is at stake and why it came up.
- `options`: at least two, each with a kebab-case `id`, what it `does` and what it `cost`s.
  The id `other` is reserved: an ask also offers it, answered with text, unless its workflow
  [closed it](#close-other-the-declared-options-are-the-only-answers).
- `recommendation`: `{ option, why }`, where `option` names one of the ask's options. When the
  stage has no basis to choose between them, `option` is `null` and `why` says why it
  recommends none. A whole `null` recommendation, with no reason, is still accepted. The key is
  required either way, so a `bash:` or `script:` node writes it rather than leaving it out.
- `artifacts`: [artifact pointers](#a-small-result-that-points-at-a-large-file) the operator
  should read to decide; empty when there are none.
- `name`, only when the workflow declares [`returns.names`](#named-asks-find-an-answer-by-its-name):
  one of the declared names, or `null`.

The schema's descriptions are how a node learns what an ask is, with no line in its prompt:
providers receive the output schema whole (`json_schema` on Claude, `outputSchema` on Codex).
Pi has no native structured output; its best-effort path sends the whole schema, descriptions
included, as the `structured_output` tool's parameters and in the prompt. A node sees none of
this unless it is the returns node of a workflow that declares asks or it declares
[`asks: true`](#asks-written-before-the-returns-node). The property's description reads:

> Decisions you leave for an operator. Leave one when finishing your work needs a decision that is not yours to make: the work can be read two ways that lead to different changes; doing it means giving up something the project holds to; or the right answer depends on where the project is going or what it costs someone else. Do not leave one for a choice you can make yourself (make it and say why), for something the project already decided, for something you can find out by reading or running, for a doubt rather than a decision, or to ask permission to do your work. If nobody would choose differently from you, it is not an ask. Leave every decision you need, not only the first. What happens after: when this run completes, each ask opens for an operator on the item the run is for. The operator answers it (choosing an option, accepting the recommendation, or saying what to do instead) or withdraws it. When every ask is answered or withdrawn, the set is settled and the engine records it on the item. A later completed run of this workflow on the same item replaces the asks still open. Work that depends on an open ask should wait for its answer, not build on your recommendation. Leave the list empty when there is nothing to decide.

A pack can say more in its own prompt, such as which decisions its project wants to be asked.

The workflow fails to load, naming `returns.asks`, when it declares asks without a returns
node, when the returns node has no object `output_format` the engine enforces, when the node
is a `loop_group` or a fan-out node, when `asks` names the same property as `outcome`, or when
the node's `output_format` declares that property itself (`the engine defines this property;
remove it from output_format`).

#### Declared options: one set for every ask

An answer's option id decides what starts next when an [asks-settled
binding](/guides/workflow-triggers/#start-a-different-stage-for-each-option) names it, so the
options are routing, not prose. A workflow can own them: `returns.options` declares the one set
every ask it leaves offers.

```yaml
returns:
  node: decide
  asks: asks
  options:
    - { id: send-back, label: sent back, does: The builder continues with the answer., cost: Another round. }
    - { id: take-as-is, does: The change goes on as it is., cost: Nothing more is built. }
```

- An option's optional `label` (up to 80 characters) is the short words a person reads where
  the option is shown or was chosen: the attention queue, the console and the pack graph's
  `stage.options`. A surface shows the id where there is none. The label is the author's,
  never the model's: the node's ask schema does not carry it.
- The set holds at least two options, no id twice, and not the reserved `other`, which only the
  engine offers. `options` without `asks` fails to load.
- The node writes no options. Its ask schema has no `options` field, and
  `recommendation.option` is limited to the declared ids (an `enum`), with each option's
  `does` and `cost` in its description. The recommendation's `option` may still be `null`,
  with its `why`, and so may the whole recommendation.
- Output that carries `options`, or recommends an id outside the set, fails the node's output
  validation like any other schema miss: an agent node is asked again with the errors, and a
  `bash:` or `script:` node fails. Both errors name the declared ids. A wrong recommendation
  reads `must be equal to one of the allowed values (send-back, take-as-is)`. An ask that
  wrote its own options reads `must NOT have additional properties ('options')`, followed by
  the note that `returns.options` supplies them and the ids every ask offers. (An
  additional-property error quotes the object's `description`, when it has one, for any
  output schema.)
- When the run completes, each ask is stored with the declared options, `label`, `does` and
  `cost` as the YAML wrote them, so `archon workflow attention`, the console and the item's tracker
  comment show them like any ask's options.
- `archon trigger check`, `archon pack bindings` and the check a bound start gets report an
  asks-settled binding whose `option` the workflow's asks do not offer (a declared id, or `other`
  unless it is closed): no answer could start it.

A workflow that declares no options works as before: each ask carries the options its node
wrote.

##### Close `other`: the declared options are the only answers

Every ask also offers `other`, an answer in the operator's own words. Where each declared option
starts a stage, no binding may handle that answer. `other: false` beside `options` closes it:

```yaml
returns:
  node: decide
  asks: asks
  options:
    - { id: send-back, does: The builder continues with the answer., cost: Another round. }
    - { id: take-as-is, does: The change goes on as it is., cost: Nothing more is built. }
  other: false
```

- No surface offers `other` on these asks, and an answer that chooses it is refused, naming the
  declared options. The operator may still add text to a declared option, or withdraw the ask.
- The node's ask schema says that the declared options are the only answers.
- `other` without `options` fails to load. Left out, or `true`, every ask offers `other`.
- An Archon binary from before `returns.other` refuses to load the workflow. It reads an ask that
  a newer binary stored, but still offers and accepts `other` on it.

#### Named asks: find an answer by its name

A stage that acts on one particular answer should not look for it by the question's text, which
the agent words anew on each run. `returns.names` declares the names the workflow's asks may
carry:

```yaml
returns: { node: decide, asks: asks, names: [route, scope] }
```

- Each ask then has a required `name`: one of the declared names, or `null` for a decision none
  of them covers. The node's ask schema limits it to those, so an agent picks a name and never
  invents one. A `bash:` or `script:` node writes the key too.
- A name is used once in a run. Two asks with the same name fail the run at its end, such as
  `[1].name 'route' is already the name of another ask; each name is used once`.
- Names are kebab-case, at least one, none twice. `names` without `asks` fails to load. It works
  with or without `options`.
- The name is for the code that reads the answer. The CLI's text, the console and the tracker
  comment show the question, not the name.

The name is on the ask's entry wherever its answer is read: a binding's `{ answers: true }` and
`{ item: answers }` lists, a [`history_of`](#reading-an-items-earlier-runs) input, and the
`answers` and open `questions` of [`item()`](#reading-the-item-a-run-belongs-to) and
`archon workflow runs --item <key> --json`. An ask without a name has no `name` key there. A stage
started by the settled answers, whose binding maps its input `decisions` to `{ answers: true }`,
finds one like this:

```yaml
inputs:
  decisions: { required: true }
nodes:
  - id: route
    runtime: bun
    script: |
      import { emit, input } from 'archon:script';
      const route = JSON.parse(input('decisions')).find(answer => answer.name === 'route');
      emit({ route: route?.option?.id ?? null });
```

#### Asks written before the returns node

The agent that judges is often not the returns node: a check or a verdict runs earlier, and
the returns node (often a `script:`) gathers what the run leaves. Declare `asks: true` on that
earlier node instead of restating the ask schema in its `output_format`:

```yaml
nodes:
  - id: verdict
    prompt: Judge the change.
    asks: true
    output_format:
      type: object
      properties:
        verdict: { type: string }
      required: [verdict]
```

- When the workflow is resolved, the engine adds the property `asks` to the node's
  `output_format` and to its `required`, with the schema the returns node gets: limited to
  `returns.options` when the workflow declares them, the free-options form when it does not.
  The node's output is validated against it, so a recommendation that names no declared option,
  or an ask that writes its own options, fails that node's output validation. `returns.names` and
  `returns.other` shape the schema the same way.
- The options and names are those of the workflow that runs the node. A node inlined by `include:`
  takes the including workflow's; a `workflow:` child runs its own nodes with its own.
  `asks: true` on the `include:` node itself is ignored with a load warning, like the other
  fields an include does not read: declare it on the included node that judges.
- A `loop_group` body node may declare it too.
- The engine still opens a run's asks only from `returns.asks` on the returns node, so that
  node passes the asks on, such as a script that reads `$verdict.output.asks`.

The workflow fails to load, naming the node and `asks: true`, when the node has no object
`output_format` the engine enforces (a `loop_group`, a `workflow:` node and a `wait:` node
included), when its `output_format` declares `asks` itself (`the engine defines the 'asks'
property; remove it from output_format`), or when it is the returns node and the workflow's
`returns:` declares `asks`, or names the property `asks` for another value.

What the engine does with them:

- **They belong to an item.** A top-level start of a workflow that declares asks, with no item,
  is refused before a run is created, with reason `item_missing`: its caller gets the refusal,
  which says to start it on an item (`--item <key>` on the CLI, which exits 2), and
  `archon trigger inspect <receipt-id>` shows it. The file store holds no items, so it refuses the run before it starts.
- **They open with the completion.** When the run completes, its asks open on its item in the
  same write that completes the run. A run that fails or is cancelled opens none, even when its
  returns node ran. A value that is not a list of asks fails the run at its end, naming the
  path, such as `returns.asks 'asks' on node 'decide': [0].recommendation.option names 'z',
  which is not one of the ask's options`.
- **Only a top-level run opens them.** A `workflow:` child has no item of its own; its asks stay
  data in the result it hands its parent.
- **A newer set replaces the open one.** A later completed run of the same workflow on the same
  item closes that workflow's open asks as `replaced`, even when it leaves none itself. While
  an end holds on the item ([`returns.ends`](#workflow-signature-inputs-returns-and-inputs), or
  `archon item end`), its open asks stay open and out of the attention queue.
- **They are answered by ref.** Open asks are listed in the attention queue with no run behind
  them, next to paused runs, and answered or withdrawn by their ref (`archon workflow answer
  --ref`, `archon workflow withdraw --ref`, `POST /api/attention/answer`,
  `POST /api/attention/withdraw`, or the chat agent's `attentionAnswer` and `attentionWithdraw` tools). Who may answer is the
  rule of the run that left the ask: its starter, or an admin.
- **An ask may carry no recommendation.** One whose `recommendation` is `null`, or names no
  option, shows as having none in `archon workflow attention`, in the console and in the
  item's tracker comment. The stage's reason for recommending none (the `why` of a
  recommendation whose `option` is `null`) shows in the recommendation's place: the stored ask
  keeps it as `no_recommendation`, with `recommendation` stored as `null`, and the attention
  item carries it as `noRecommendation`. The engine never writes a reason of its own.
  `workflow answer --ref <ref> --recommended` on it is refused, and the ask stays open: choose
  one of its options. An Archon binary from before this field could be `null` reports such an
  ask as unreadable and leaves it out of its queue; answer it with a binary that knows it.
- **The run stays while its asks are open.** Deleting a run that left open asks is refused, and
  run cleanup skips it, until each ask is answered or withdrawn: the run's starter decides who
  may answer. Once they are closed the run may go; the item keeps its asks, their answers and
  the settled set, and `archon workflow runs --item` still reads them.
- **A set settles once.** When every ask a run left is answered or withdrawn, the engine records
  `asks_settled` on that run once, with how many were `answered` and `withdrawn`; `answered: 0`
  means every ask was withdrawn. A trigger file with `on.asksSettled` can start a stage on the
  item when that happens, with the answers as its input: see [start a stage again when its asks
  are answered](/guides/workflow-triggers/#start-a-stage-again-when-its-asks-are-answered).
  With `checkout: "asking-run"` in `on.asksSettled`, that stage works on the asking run's branch
  at the commit it ended on: see [work in the checkout the asking run
  left](/guides/workflow-triggers/#work-in-the-checkout-the-asking-run-left).

### Waits: what an item waits for outside Archon

A stage that has to wait for something outside Archon (a change's checks finishing, a review
arriving, a deploy) ends instead of sleeping, and says what its item now waits for.
`returns: { node: host, waits: waits }` names the property of the returns node's output that
holds the waits. The run completes and releases its agent session, capacity slot and claim on
the checkout while the item waits; its worktree is kept only for a wake binding of its pack that
takes its checkout (`wake.checkout: waiting-run`). A source plugin's event binding with `wake` starts the next stage on the item
when the event arrives: see [start a stage when what an item waits for
happens](/guides/workflow-triggers/#start-a-stage-when-what-an-item-waits-for-happens).

The engine owns the wait schema (`packages/workflows/src/schemas/item-wait.ts`) and adds it to
the returns node's `output_format` and `required`, as it does the asks schema. Leave the property
out of `output_format`. An empty list means the item waits for nothing. A wait holds:

- `event`: the name the project's bindings give the event, such as `checks` or `review`:
  lowercase letters, digits and hyphens. Each name appears once in a set.
- `about`: the exact value the event will carry, such as the full commit id of the change's
  head. Only an event with this value meets the wait. Or a branch, `{ branch: dev }`: the wait
  is then met the first time that branch has settled green, at its head or, with `since_commit`,
  at the newest commit since that one whose checks have finished, through a `branch.checks.settled` wake (see [wait until a branch is
  green](/guides/workflow-triggers/#wait-until-a-branch-is-green)). A wait about a branch
  names no `subject`; one that does is refused at the run's end, naming the path.
- `subject`: the issue or pull request the event will be about, as `{ kind: pr, number: 34 }`
  or `{ kind: issue, number: 12 }`, or `null` when the event names none, as checks on a commit
  do. A review on pull request 34 has subject `{ kind: pr, number: 34 }` also when the item is
  keyed by its issue. The stage states it; the engine does not default it from the item's
  links. A model is given it as required. A bash or script returns node may leave it out,
  and an omitted subject reads as `null`.
- `since_commit`: for a wait about a branch, the full commit id the branch was red at, so that
  green at that commit or a newer one meets the wait also while the head still runs; `null` when
  only a green head may, and on every other wait. Like `subject`, a model is given it as
  required, and a bash or script returns node may leave it out.
- `within_minutes`: how long after the run completes the event is expected.

The property's description, which the model reads with the schema, reads:

> What the item now waits for outside Archon, such as checks finishing or a review arriving on a change. What happens after: this run ends, and nothing of it keeps running. Each wait opens on the item the run is for. When an event a binding maps to one of them arrives with exactly the `about` value you named, the set is met and the next stage starts on the item. An event about any other value (an older commit, say) starts nothing. A wait about a branch, `{ branch: <name> }`, is met instead the first time that branch has settled green: at its head, or, when you name the commit it was red at as `since_commit`, at the newest commit since that one whose checks have finished. Name the issue or pull request the event will be about as `subject` when the event names one: a review names its pull request, while checks name only a commit. The waits are alternatives: the first one met closes them all. When the set is still open past the time of any of them, the item is listed for an operator as overdue, naming what it waits for. A later completed run of this workflow on the same item replaces the waits still open. Leave the list empty when the item waits for nothing.

The workflow fails to load, naming `returns.waits`, for the same reasons as `returns.asks`:
no returns node, a returns node with no object `output_format` the engine enforces, a
`loop_group` or fan-out returns node, `waits` naming the same property as `outcome` or
`asks`, or an `output_format` that declares the property itself. A value whose waits name one
event twice, whose wait about a branch names a subject, or whose wait about anything else names
a `since_commit`, fails the run at its end, naming the
path.

What the engine does with them:

- **They belong to an item.** A top-level start of a workflow that declares waits, with no
  item, is refused before a run is created, as for asks. The file store holds no items.
- **They open with the completion.** The waits open on the run's item in the write that
  completes the run, and a later completed run of the same workflow on the same item closes the
  ones still open as `replaced`, even when it leaves none. While an end holds on the item, its
  open waits stay open and out of the attention queue. Only a top-level run opens them.
- **They are one set, met once.** The waits a run leaves are alternatives. The first event that
  meets one closes the whole set as met and starts the binding's stage on the item, in the
  transaction that records the event. Another delivery of the same event, or a second event
  for the same set, starts nothing.
- **Only the named value meets them.** The engine compares the event's `about`, as the source
  plugin normalized it, with the open wait's, as exact strings and in the same form: a wake
  about branch `dev` meets only a wait about branch `dev`, never one whose `about` is the text
  `dev`, and the reverse. Once a later completed run of the
  workflow has replaced the waits, an event about the older commit finds no open wait and is
  recorded on its receipt as not started, with why. The engine does not read the forge's current
  head, so a push alone replaces no wait. Nothing in the event's own payload stands in for this
  check.
- **A wait that names a subject is met only by an event about it.** For an event that names
  its subject, a binding that maps `item` matches only a wait on that item, and of those only
  one whose `subject` is the event's or names none. A binding that maps no item matches only
  an open wait whose `subject` is the event's, together with `about`, and starts on the wait's
  own item. That is how an item keyed by its issue waits for a review on its pull request. An
  event that names no subject, such as a check, meets only a wait that names none.
- **The deadline raises attention and wakes nothing.** An open set past the deadline of any of
  its waits is listed in the attention queue as an `overdue_wait` item with ref `wait:<run-id>`,
  naming each wait's event and `about` and when it opened. It stays open: a late event still
  meets it. It takes no answer; withdraw it with `archon workflow withdraw --ref wait:<run-id>`
  (held to the rule of the run that left it), or run the waiting workflow on the item again.
  `archon workflow runs --item <key>` lists the item's open waits under `Waiting for`,
  with the item or pull request each [hold](/reference/cli/#hold) on it waits for.
- **The run stays while its waits are open.** Deleting a run that left open waits is refused,
  and run cleanup skips it, until the set is met, replaced or withdrawn.

### Deterministic checks and run outcomes

These are independent signals:

- A deterministic check is an ordinary `bash:` or `script:` node. Exit zero completes the node;
  any other exit fails it and therefore affects lifecycle status. A named script read from captured
  source is also rejected if the run's full source capture no longer matches its pinned identity.
- `returns.outcome` records the outcome the workflow's result declares. It does not control
  lifecycle status, and a run carries it only once it has completed.

There is no special verification node or verification status. Put a check in a deterministic node
when its execution must govern success, and use `returns.outcome` only when the workflow must record
its own conclusion.

### Binding time: includes resolve at load, runs at runtime

`$INPUTS.<name>` is delivered by **two deliberately separate paths**, and the difference decides
which surfaces can read it:

| Caller | When `$INPUTS` resolves | Reaches `prompt:`/`bash:`/`script:` | Reaches `command:` file bodies |
|--------|-------------------------|-------------------------------------|--------------------------------|
| `include:` | **Load time** (the block and command bodies are compiled into the flat DAG) | `prompt:` yes; `bash:` as a quoted `INPUTS_<UPPER_SNAKE>` reference; inline `script:` is a load error | **Yes**: resolved command bodies receive the same input binding before execution |
| `workflow:` sub-run | **Runtime** (values become inputs on the child run) | `prompt:` yes; `bash:` and `script:` read `INPUTS_<UPPER_SNAKE>` env vars | **Yes**: command-backed prompts receive runtime substitution |
| direct run (`--input` / console form) | **Runtime**: the same path as a sub-run; when the run starts, its complete `$INPUTS` (pack settings, declared defaults, supplied values) is written to the run's own metadata, so a cold resume reads the values the run started with | `prompt:` yes; `bash:` and `script:` read `INPUTS_<UPPER_SNAKE>` env vars | **Yes**: command-backed prompts receive runtime substitution |

Both composition paths support command-backed prompts; their binding time differs. Includes
snapshot and bind the resolved command body at load time, while sub-runs resolve inputs at
runtime. Every run, sub-run or direct, fixes its complete `$INPUTS` on its own row when it
starts, so a cold resume reads exactly what the run started with, even if a default or a
[pack setting](#pack-settings) was edited since.

### `$INPUTS` in `bash:`/`script:` nodes uses env vars

`$INPUTS.<name>` text is substituted only into non-shell (AI/prompt) surfaces: a sub-run's
input value can derive from AI output, exactly the user-controlled class kept out of shell
source. A `bash:`/`script:` node instead reads each input as an **environment variable** named
`INPUTS_<UPPER_SNAKE>`: hyphens become underscores and the name is upper-cased, so `plan` →
`$INPUTS_PLAN` and `base-branch` → `$INPUTS_BASE_BRANCH`. (Because `-` and `_` both fold to `_`,
two input names that collide on one env key, e.g. `foo-bar` and `foo_bar`, are a load error.)

```yaml
# in a workflow: sub-run child
nodes:
  - id: check
    bash: |
      echo "planning: $INPUTS_PLAN"     # NOT $INPUTS.plan — bash reads the env var
```

### `$INPUTS` in `when:` conditions

A node in a `workflow:` sub-run child, or in a workflow started directly with `--input`,
can **branch** on a declared input, not just read one:

```yaml
inputs:
  mode: { default: thorough }
nodes:
  - id: quick-pass
    prompt: "Do the quick pass"
    when: "$INPUTS.mode == 'fast'"
  - id: full-pass
    prompt: "Do the full pass"
    when: "$INPUTS.mode != 'fast'"
```

The condition resolves the name against the run's inputs at evaluation time; the value is
never spliced into the expression, so an input containing a quote or an operator is
compared as data and can never be re-read as syntax. Present object and array inputs fail
the node loudly rather than stringify-comparing. An `$INPUTS.<name>` the run does not
carry **fails the node**, with the same message the prompt surface gives
(`Unknown input '$INPUTS.mdoe'. Did you mean $INPUTS.mode?`). It never resolves to an
empty string, because a condition that quietly compares nothing is the silent-branch
failure the [`when:` section](#when-condition-syntax) warns about.

:::caution[Inside an `include:` block, put `$INPUTS` on the RIGHT of the comparison]
An include is a **verbatim text** splice at load time, and a `when:` is one of the
surfaces it rewrites. That makes the right-hand form work and the left-hand form break:

```yaml
when: "$probe.output == '$INPUTS.mode'"   # ✅ becomes  $probe.output == 'fast'
when: "$INPUTS.mode == 'fast'"            # ❌ would become  fast == 'fast'
```

The second would no longer be a condition, so include expansion rejects it at load time and
shows both the authored and rewritten expressions instead of allowing a runtime skip. The
left-hand form is a `workflow:`/direct-run feature: those callers resolve `$INPUTS` at
evaluation time, while an included block is inlined into the caller's own run and has no
input scope left to resolve against.
:::

### Session input declarations

`session: true` declares a required session reference. It cannot be combined with `default:`,
`required: false`, `result_of:`, `at:`, `history_of:`, or `reset_on:`. `session: false` declares an ordinary input.
A session input is available only in `context.resume` and in a static include's `with:` argument
for another session input. It cannot be read from prompts, conditions, command or script bodies,
other value positions, or the environment.

A workflow with a session input runs only through a static include. Every start refuses it on
its own, before any of its steps runs: a run from the CLI, HTTP or chat, a dry run, a `workflow:`
child, a trigger and a fixture. To test the block, target a workflow
that includes it. Workflow validation still checks the block's resources.

### Running a workflow that declares inputs

Declaring `inputs:` does not make a workflow callable-only, unless one of them is a
[session input](#session-input-declarations). Any other workflow with `inputs:` runs on its own
**and** composes into any number of parents. Supply the values at invocation:

```bash
# one flag per input; repeat it
archon workflow run --workflow review-block --project my-app --input diff="$(git diff)" --input style=terse

# --message is still $ARGUMENTS, independent of --input
archon workflow run --workflow review-block --project my-app --input diff=... --message "focus on the auth changes"

# a large value from a file: the input is the file's exact contents
archon workflow run --workflow review-block --project my-app --input-file diff=changes.diff --input style=terse
```

In the **web console**, a workflow that declares `inputs:` renders a field per input in the run
card: description as help text, `default:` as the placeholder, `*` on the required ones. The
Start button stays disabled, and says which input it is waiting for, until every required field
has a value. A field left blank is **omitted**, so it falls back to its declared `default:`;
the console therefore cannot send a deliberate empty string, where `--input name=` can.

The grammar is deliberately small:

- `--input name=value` splits on the **first** `=`, so `--input msg=a=b` gives `a=b`.
- Values are plain strings. `--input name=` supplies a deliberate empty string.
- Repeat the flag per input; supplying the same name twice is an error, not last-wins.
- Omit an input to take its `default:`. Omitting one with no default and no `required: true`
  leaves it unset, and a body referencing it fails at the reference site.

Whatever supplies the values, they go through **one contract**: the same code a caller's `with:`
map goes through, so a map accepted when composing is accepted here:

- a **required** input with no value is refused, naming it;
- an **undeclared** key is refused, naming it and listing what the workflow does declare;
- both refusals happen **before any worktree, clone, or AI cost**;
- when the run starts, the supplied values, the declared defaults and the workflow's
  [pack settings](#pack-settings) are recorded on the run together, so a resume replays exactly
  what the run started with.

A `--input`, or a trigger binding's input (event-mapped ones included), may also name one of
the workflow's [pack settings](#pack-settings): it overrides the project's value for this one
run, and is checked against the setting's type.

:::caution[Inputs are not for secrets]
Do not pass a secret as an input. An input's value is stored in plain text in the run's
metadata, substituted into prompts, and shown unmasked in a node's stderr, retained evidence
and logs, even when the input is named `token` or `key`. Deliver a secret through a channel
Archon masks instead:

- a project environment variable stored in Archon's database (**Environment variables** on the
  project row in the web console), masked by value whatever its name;
- a credential Archon delivers itself, such as a [stored AI credential](/reference/security/#secrets-handling)
  or the run's GitHub token;
- a key in `~/.archon/.env` [named like a secret](/reference/cli/#logs), such as one ending in
  `TOKEN` or `CREDENTIAL`. These are masked by that name only, and do not reach a container run.
:::

One consequence worth knowing in **chat**, which reuses a conversation: invoking a workflow there
when exactly one resumable run of it exists in that conversation normally *continues that run*
rather than starting a new one, without any resume vocabulary
(see [DAG Resume on Failure](#dag-resume-on-failure)). With more than one, it continues none and lists
them so you can name one by id. New `inputs` values passed on such a call are
**not applied**: the continued run keeps what it started with, and Archon says so, naming the
values it ignored. To run fresh with different values, abandon the existing run first
(`archon workflow abandon --run <id>`, or the run's controls in the Web UI) and invoke again. A start
through `runStart` (`archon workflow run`, the console's launch, `POST /api/run/start`, chat's
`runStart` tool) has no such implicit continuation: they always start fresh. Continue a paused
or failed run with `runResume` (`archon workflow resume --run <run-id>`, which takes no `--input`).

A start can instead declare that it continues an ended run: `--adopt` or `--supersedes` on the CLI,
`adopt` or `supersedes` on `runStart`. An adoption continues the adopted run's checkout; a supersede
records the new run as replacing it. Either records the continued run's ID and its continuation mode
on the new run, and keeps the new run on the continued run's item. A paused run is not ended, so it
cannot be the target: resume it instead. Adoption and supersede cannot be declared together.

In chat (Slack, GitHub, Web UI), the assistant sees each workflow's declared
inputs, asks you for missing required values in conversation, and passes them through its
`invoke_workflow` tool. The same validation and pre-cost refusal apply. Assistants without
[in-process native tools](/reference/provider-capabilities/) use the existing CLI after you
select a project with `/setproject <name>`. They pass declared inputs with
`archon workflow run --workflow <workflow> --project <project> --message "<message>" --no-follow --input name=value`. These launches are headless, use CLI identity, and
return a run ID for inspection without originating-chat progress or result delivery.
Assistant prose, including slash-command examples, never launches or registers anything.

### Pack settings

A packaged workflow (`.archon/workflows/<pack>/<workflow>/<workflow>.yaml`, or an installed
pack) can read settings its **pack** declares once, instead of each workflow declaring the
same input again. Every workflow of the pack reads them as `$INPUTS.<name>` and
`INPUTS_<UPPER_SNAKE>`, exactly like its own inputs. A flat workflow has no pack and no settings.

The pack declares them in `<pack>/.pack/pack.yaml`, a top-level `inputs:` block in the same
shape as a workflow's, plus a `type` and the optional `section` and `file` keys. The file holds only `inputs:`,
[`bindings:`](#pack-bindings), [`forge:`](#pack-forge-needs),
[`deprecated:`](#pack-deprecation) and [`groups:`](#file-location) (Archon 0.19.0 and earlier refuse `groups:`, so a pack that sets it fails to load on those versions):

```yaml
# .archon/workflows/review-kit/.pack/pack.yaml
inputs:
  forge:
    type: enum            # string (default) | bool | enum | list
    values: [gh, glab]    # enum only, and required for it
    default: gh
  strict:
    type: bool            # the text true or false
    default: false
  reviewers:
    type: list            # comma-separated text, no empty items
    description: who to request reviews from
  review_policy:
    description: the project's review policy
    section: Policies     # optional grouping name
    file: true            # string only: the value is a path to a file
    default: docs/review-policy.md
```

The declaration sits in a dot folder so neither workflow loader reads it as a workflow. Values
stay text, as every `--input` is. An invalid declaration fails every workflow of the pack at
load, naming the file and the key.

Two optional keys are for a reader that lists a pack's settings, such as a settings page:

- `section:` names the group a setting belongs to. Settings with the same section belong
  together, in the order the pack lists them; a setting without one belongs to a default group.
  How groups are shown is the reader's choice. The engine does not interpret the name.
- `file: true` says the value is a path to a file, relative to the project or absolute. It is
  allowed only on a `string` setting. A fresh run of a workflow that reads the setting is
  refused at start when its value names a path that does not exist or is not a file, and
  [`archon validate workflows`](/reference/cli/#validate-workflows-name) reports the same
  value on that workflow. The value is resolved as the run resolves it: supplied, else the
  project file, else the workflow's input default, else the pack's default. A workflow reads
  the setting when `$INPUTS.<name>` appears anywhere in it, including its included blocks
  and command files, or a bash or script body reads `INPUTS_<NAME>` (or `input('<name>')`)
  by its literal name. A computed lookup is not seen. A setting no node of the workflow reads
  does not block it, and an empty value is not an error. A start a binding makes is refused
  before launch and [stops its item](/guides/workflow-triggers/) with reason
  `file_setting_missing`, except a start in another run's checkout (`checkout: ended-run` or
  `checkout: asking-run`), whose run checks the file in that checkout when it starts.

An unknown key on a setting is ignored, so a pack can use a key a newer Archon adds, and
`archon validate workflows` lists each one as a `parse_warning`. Releases before this one
refuse an unknown key on a setting, so they fail to load a pack that sets `section:` or `file:`.

A project sets the values in `.archon/packs/<pack>.yaml`, under `settings:` only:

```yaml
# .archon/packs/review-kit.yaml
settings:
  forge: glab
  reviewers: ann,bo
```

`<pack>` is the pack's folder name; for an installed pack it is `<owner>.<manifest name>`
(`acme.review-kit`), never its install path. A pack run from its own folder with
`archon workflow try --source` uses its manifest `name`, or `<owner>.<manifest name>` when its manifest
declares [`owner`](/guides/publishing-plugins/#workflow-packs), so it reads the installed
pack's file. When that file is missing and one under another key for a pack of the same name
exists, such as `review-kit.yaml` beside a run that reads `acme.review-kit.yaml`,
`archon validate workflows` warns, and a fresh run names both files in its startup message
and in a `workflow_notice`. The run still starts without the project's values, unless a
`required` setting is left unset; then the refusal names both files too.

An unknown key, a value of the wrong type, or any top-level key other than `settings:` refuses
the run when it starts, before any node runs, naming the file, the side it was read from and the
key; for an isolated run that is after its worktree was created. A `required` setting must be set there, given a default
by a workflow `inputs:` entry of the same name, or passed with `--input`.

**Where settings are read.** A run that gets a worktree reads `.archon/packs/` from the
project's **base branch as fetched when the start is prepared, with the files uncommitted in the
launch checkout on top**, as it reads its [other
definitions](/reference/configuration/#where-a-run-reads-archonconfigyaml). It never reads them
from the change it works on:

- A setting that lands on the base branch is used by the next run on any open change, without
  merging it into the change or pulling it into your checkout. For an item with a landing branch,
  that branch is the base.
- A change that edits the settings file runs under the base branch's values until it has landed.
- An uncommitted, untracked or gitignored settings file in the launch checkout counts, so you can
  try a value before you commit it. A settings file that is uncommitted there and also changed on
  the base branch refuses the start until you settle it.
- This holds also when the workflows come from an explicit source (`workflow try --source`, a
  binding's `launch.discoveryCwd`): settings belong to the project, not to the source. Such a start
  needs a base branch it can read, too.
- A `workflow:` child of such a run takes the settings its parent started with. A run that edits
  the settings file does not change the rules its children run under. A child of an in-place run
  reads the settings file in its own working directory instead: with `isolation: worktree`, that is
  the committed file in the child's worktree.

An in-place run and a folder project read the settings file in their working directory. The run
records the commit and the uncommitted files its settings came from in
`metadata.workflow_source.pack_settings`, and `archon workflow get` prints them.

**A file a setting names does not follow this rule.** A `file: true` value is kept as written, and
the run opens the path in its own checkout, so a change can edit the text of a file its settings
name. A pack that gates on such text must read it from the base branch itself, for example with
`git show`. When a setting on the base branch names a file the change's checkout lacks, the run is
refused, naming the setting, the side it came from and the path: merge the base branch into the
change, or name the file by an absolute path.

Run [`archon validate workflows`](/reference/cli/#validate-workflows-name) to check project
pack settings before starting a run. It reports invalid values, undeclared names and missing
files named by `file` settings against each discovered workflow's pack declaration. Required values that an invocation can supply
are checked only at run start.

Pack folders of the same name in the project, home and bundled scopes share one file, and each
reads it against its own declaration. A bundled pack ships its `.pack/pack.yaml` with it, so its
settings are set the same way. If a project or home pack folder takes another pack's name and
declares different settings, a workflow whose declaration lacks a setting the file sets refuses
to start ("unknown setting"). Give a pack with settings of its own a name of its own.

**Layers**, lowest first: the pack's `default:`, then the workflow's own `inputs:` default of the
same name, then the project's `.archon/packs/<pack>.yaml`, then the run's supplied inputs
(`--input`, a parent's `with:`). Both defaults are the pack author's; the project file is the
project's choice, so it beats them. The run resolves them **once, when it starts**, and stores the
result on its row; a resumed run keeps those values even if the project file changed since.

- **Settings belong to a run.** A run reads its root workflow's pack; every node of the run
  sees the same `$INPUTS`. A workflow input of the same name as a pack setting overrides the
  pack's default, never the project file.
  Two different names that fold to the same `INPUTS_*` key across a workflow's inputs and its
  pack's settings are a load error.
- **An `include:`d block from its includer's own pack reads the run's settings**, as it does
  when run directly: it needs no `inputs:` entry for a setting and the includer no `with:` line.
  An optional setting the run has no value for stays unset in the block, as it does run directly.
  The includer may still pass a setting through `with:`, which overrides the run's value for
  that block, and a default the block declares under `inputs:` for a setting's name wins over
  the run's value when included. Through a chain of includes the setting travels the same way
  as far as the pack stays the same; where the chain enters another pack, that includer passes
  it as below.
- **An `include:`d block from another pack takes nothing from its pack.** Its
  `$INPUTS.<name>` references read what its includer passes through `with:`, and a reference
  nothing supplies fails the load. A block that wants a setting gets it from its includer:

  ```yaml
  - id: review
    include: review-block   # a block of another pack
    with:
      forge: $INPUTS.forge   # the including run's setting, passed in
  ```

  A raw `$INPUTS_<NAME>` env read of one of the block's pack settings is checked the same way,
  in `bash:`, inline and named `script:`, `until_bash` and `loop_group` body nodes. The read
  loads only when the block's input contract supplies the name (the includer's `with:`, or a
  default the block declares under `inputs:`) or a `script:` node binds it in its own `with:`;
  a `bash:` node has no node-local `with:`. Otherwise the load fails, naming the node and the
  read. A block that declares `inputs:` must declare the name there too. Run directly, the same
  workflow reads its pack settings raw.

  A raw read of a name that is not one of the block's pack settings follows the block's own
  load check: in a block that declares `inputs:`, a read of an undeclared name fails to load.
  A read of a declared input gets the value passed through `with:` or the declared default;
  only a read the contract leaves unsupplied, or any read in a block that declares no
  `inputs:`, gets the including run's input of that name, if the run has one.
- **A `workflow:` child is a run of its own**: it resolves its own pack's settings when it
  starts, under the `with:` values its parent passes. The parent's `with:` cannot set one of the
  child's pack settings (unless the child also declares an input of that name); the node fails,
  naming it. Only a run's own invocation can, `--input` or a trigger binding, and its value is
  checked against the setting's type.
- A run refused at start by its project settings file is marked failed, including a run row
  created in advance by a background or detached launch.

### Pack bindings

A pack can also declare the [trigger bindings](/guides/workflow-triggers/) it recommends, in a
top-level `bindings:` block of the same `<pack>/.pack/pack.yaml`. A declaration starts nothing
and installs nothing. An operator turns it into binding files for one repository with
[`archon pack bindings`](/reference/cli/#pack-bindings), whose `--apply` registers them. The pack
states what it knows; the command fills in the repository, the execution host, the run-as user
and the checkout.

```yaml
# .archon/workflows/review-kit/.pack/pack.yaml
bindings:
  sweep:                              # the binding id: lowercase letters, digits, hyphens
    workflow: review-sweep            # a workflow of this pack
    resource: sweep                   # last segment of the resource name
    capacity: 1                       # optional, default the workflow's, else what the slot recorded
    overlap: skip                     # skip | queue
    isolation: { kind: worktree }     # optional, default { kind: default }
    schedule: { interval_seconds: 1800 }
    inputs:
      repo_host: { repo: host }       # the host of --repo
      repo_path: { repo: path }       # the owner/name of --repo
      sweep_binding: { binding: sweep }   # the path of the file written for that binding
      mode: fast                      # literal text
  opened:
    workflow: review-pull-request
    resource: review
    overlap: queue
    event:                            # the source plugin's selector, without `repository`
      kind: pr.lifecycle
      actions: [opened]
    item: { field: subject.number, prefix: pr- }   # the run is on the item pr-<number>
    inputs:
      number: { event: subject.number }   # an event field; event bindings only
  checks-done:
    workflow: review-host
    resource: host
    overlap: queue
    event:
      kind: checks.settled            # once the pull request's checks at the waited commit have finished
      actions: [settled]
    item: { field: subject.number, prefix: pr- }
    wake: { workflow: review-host, wait: checks, about: checks.revision, checkout: waiting-run }  # meets an open wait
    inputs:
      waited: { wait: true }          # the met wait; event bindings with wake only
      change: { input: change }       # an input of the run that left the wait; wake bindings too
  follow-up:                          # no schedule, event, run_ended or asks_settled: fire-only
    workflow: review-follow-up
    resource: follow-up
    overlap: queue
    item: { field: number, prefix: pr- }  # a key of the fire's event inputs
  review-order:
    workflow: review-pull-request
    resource: order
    overlap: queue
    item: { field: key }              # the input the ordered item's key fills
    order:                            # optional, fire-only: `archon item order --url <url>` starts it
      kind: pr                        # issue | pr: the subject it takes orders for
      item: { field: subject.number, prefix: pr- }  # makes the item's key
      inputs: { source: { event: subject.url } }    # inputs read from the subject
      accepts: [focus]                # optional: further inputs an operator may give
  fix:
    workflow: review-fix
    resource: fix
    overlap: queue
    run_ended:                        # starts when a run of this pack's workflow ends
      workflow: review-pull-request
      outcome: [changes, blocked]     # one outcome, or a list: one file per outcome
    inputs:
      number: { input: number }       # one of the ended run's inputs; run-ended bindings only
      findings: { result: /findings } # a JSON Pointer into the ended run's result
      decided: { item: answers }      # every decision on the item and in its runs; not with linked
  order-after-split:
    workflow: order
    resource: order
    overlap: queue
    run_ended:
      workflow: split
      outcome: split
      linked: { kind: part_of, holder: from, items: /start }  # only the items the run names
    inputs:
      brief: { entry: /brief }        # the started item's own entry; linked with items only
      part_of: { item: key }          # the key of the item whose run ended
  fix-again:
    workflow: review-fix
    resource: fix
    overlap: queue
    limit: { starts: 3, reset_on: plan }  # optional, on any binding: starts per item
    grants: fix-again                 # optional, asks-settled only: one more start of a limited binding
    asks_settled:                     # starts when the asks a run of this pack's workflow left settle
      workflow: review-fix
      settled: answered               # answered | withdrawn | any
      option: send-back               # optional: only when the answers chose this option; or a list
      checkout: asking-run            # optional: continue on the asking run's branch
    inputs:
      decisions: { answers: true }    # the settled answers; asks-settled bindings only
      decided: { item: answers }      # every decision on the item and in its runs, these included
      number: { input: number }       # one of the asking run's inputs
```

A binding sets at most one of `schedule:` (a timer binding, written as a file
`archon trigger fire --binding` reads), `event:` (an [event binding](/reference/cli/#event) for the
GitHub source plugin), `run_ended:` and `asks_settled:`. With none it is a
[fire-only binding](/guides/workflow-triggers/#start-a-binding-only-with-trigger-fire): the
same file as a timer binding without a schedule, started only when a run or an operator fires
it. Setting more than one is refused, and so is a `schedule:`, `event:`, `run_ended:` or
`asks_settled:` key with an invalid value.

A `run_ended:` binding is a
[run-ended trigger file](/guides/workflow-triggers/#start-a-stage-when-a-run-on-an-item-ends):
it starts its workflow on an item when a run of `run_ended.workflow`, a workflow of this pack,
completes on that item with `run_ended.outcome`. `{ input: <name> }` and
`{ result: <JSON Pointer> }` inputs read the ended run's inputs and result, as
`on.runEnded.inputs` does; every other input is written as the start's own input.
`archon pack bindings` writes one file per outcome, which the operator registers with
`archon trigger add`, and refuses the whole set, writing nothing, when the ended workflow does not
declare the outcome or an input read from it, or the started workflow does not declare an input
mapped to it. `run_ended.checkout: ended-run` starts the workflow in the checkout the ended run
left, as [`on.runEnded.checkout`](/guides/workflow-triggers/#work-in-the-checkout-the-ended-run-left)
does. `run_ended.linked: { kind: <link kind>, holder: from | to }` starts the workflow on every
item holding an active link of that kind to the ended run's item instead of on that item, as
[`on.runEnded.linked`](/guides/workflow-triggers/#start-a-stage-on-an-item-when-the-items-it-links-to-end)
does, and takes no `checkout`. `linked.items: <JSON Pointer>` narrows it to the items the ended
run names in the list at that pointer in its result, each entry an item key or an object with a
string `key`, as
[`on.runEnded.linked.items`](/guides/workflow-triggers/#name-the-linked-items-that-start)
does; a named item that holds no such link is refused on the ended run's item. A
`{ entry: <JSON Pointer> }` input reads from the started item's own entry of that list, so each
start gets its own value, and is refused unless `linked.items` is set. A `{ item: key }` input,
run-ended bindings only, passes the key of the item whose run ended. A `{ item: answers }` input passes every decision on the item, in time order: the answers to
waits in the item's runs and the runs below them, its asks' answers and its standing rulings, as `on.runEnded.inputs` does; a binding with `linked` cannot map it.

An `asks_settled:` binding is an
[asks-settled trigger file](/guides/workflow-triggers/#start-a-stage-again-when-its-asks-are-answered):
it starts its workflow on an item when the asks a run of `asks_settled.workflow`, a workflow of
this pack, left on that item are settled as `asks_settled.settled` says. `{ answers: true }`
passes the settled answers, `{ item: answers }` every decision on the item, this set's answers
included ([an entry of each](/guides/workflow-triggers/#start-a-stage-again-when-its-asks-are-answered)), and `{ input: <name> }` and `{ result: <JSON Pointer> }` read the asking run's inputs
and result, as `on.asksSettled.inputs` does. `asks_settled.checkout:
asking-run` starts it in the checkout the asking run left, as
[`on.asksSettled.checkout`](/guides/workflow-triggers/#work-in-the-checkout-the-asking-run-left)
does. `asks_settled.option`, an option id or a list of distinct ones, takes `settled: answered`
and narrows the binding to answers that chose that option, as
[`on.asksSettled.option`](/guides/workflow-triggers/#start-a-different-stage-for-each-option)
does. `archon pack bindings` writes one file per option, or one when the binding names none, and
refuses the whole set, writing nothing, when the asking workflow does not declare `returns.asks`
or an input read from it, the started workflow does not declare an input mapped to it, or two
files would both start when one option is chosen. With `checkout` on either form, `isolation`
must be left out: the engine picks the start's checkout.

In `{ item: answers }`, on any binding that maps it, the list is the `answers` that
`archon workflow runs --item <key> --json` lists, in the same order, less two kinds of entry
that are not decisions: an `asks_settled` record and a withdrawn ruling. An answer to a wait in
one of the item's runs, or in a run below one, is the read's entry with `kind: "attention"`; an
older run may also hold a gate's decision, with `kind: "gate"`. A ruling entry is the ruling,
with `kind: "ruling"`. An ask entry is the `{ answers: true }` entry plus `workflowName` and has
no `kind`. A wait's answer is read from its run's events, so it leaves the list, as it leaves
the item read, when that run is deleted. An entry this binary cannot read refuses the start
rather than being dropped:

```json
[
  { "kind": "attention", "runId": "8d0e4b52-…", "node": "confirm-base", "occurrence": "confirm-base-1",
    "at": "2026-12-11T08:58:00.000Z", "via": "cli", "answer": { "decision": "use-dev", "text": "" },
    "by": { "declared": "maintainer" }, "byProof": "declared", "fromRun": null },
  { "question": "Keep the flag?", "closedAs": "answered", "answer": { "decision": "keep", "text": "" },
    "option": { "id": "keep", "does": "Keep it." }, "by": null, "via": "cli",
    "at": "2026-12-11T09:05:00.000Z", "workflowName": "plan" },
  { "kind": "ruling", "id": "3f6c2a1e-…", "text": "This change does not land without a permission check.",
    "at": "2026-12-11T09:12:00.000Z", "via": "cli", "by": null, "fromRun": null, "withdrawn": null }
]
```

`limit: { starts: <n>, reset_on: <workflow> }`, on any binding, caps how many times it starts
its workflow on one item, as
[`binding.limit`](/guides/workflow-triggers/#limit-how-often-a-stage-starts-on-an-item) does:
admission refuses the start past the limit with a reason, and a completed run of `reset_on`, a
workflow of this pack, on the item starts the count again. Every file the binding is written as
counts under one name. The refused start starts nothing in its place. `grants: <binding id>`, on an asks-settled binding only, allows that
binding one more start on the item each time this one starts; it must name a declared binding
with a `limit`. A binding without `limit` starts as often as it matches.

An event binding with `wake:` starts its workflow on the item of an open
[wait](#waits-what-an-item-waits-for-outside-archon): the wait `wake.wait` that a run of
`wake.workflow`, a workflow of this pack, left, whose `about` is exactly the value of the event
field `wake.about`. A wake whose `about` is `branch.name` is about that branch and meets only a
wait about it (`about: { branch: <name> }`); every other field, `pr.head.branch` included, is
compared as text. `{ wait: true }` passes the met wait. When the event names its subject (a
review, a pull request or issue event) and the binding maps `item:`, only a wait on that item
matches, and a wait that names a subject only for an event about it. Without `item:`, only a
wait whose `subject` is the event's matches, on whichever item it is. A check names no single
subject and maps no `item:`; it meets only a wait whose `subject` is `null`.
`{ input: <name> }` reads an input of the run that left the met wait, which `wake.workflow` must
declare, and `{ item: answers }` every decision on the item. There is no `{ result }` mapping: a wake
start does not read the waiting run's returned value. `wake.checkout: waiting-run` starts the
stage in the checkout that run recorded when it completed, and takes no `isolation`; a run
records it only when its own pack declares such a binding on it for a wait it leaves. See
[start a stage when what an item waits for happens](/guides/workflow-triggers/#start-a-stage-when-what-an-item-waits-for-happens).

`checkout: pr-head` on an event binding starts its workflow in a read-only checkout of its own
at the head of the pull request the event is about, as the forge's `pr.head` reports it when
the start is prepared; the run records that head as its `prHead`. The binding takes no
`isolation`, and its `event` must match only pull requests, which the source plugin checks. See
[start on a pull request's head](/guides/workflow-triggers/#start-on-a-pull-requests-head).

A stage that needs both a clock and a hand-off declares two bindings with the
same `workflow` and `resource`; they share the resource's slots and overlap policy.
`capacity`, `overlap` and `isolation` mean what they mean in a
[binding](/guides/workflow-triggers/#choose-a-resource-capacity-and-overlap-policy). The
resource is written as `<pack>:<host>/<owner>/<name>:<resource>`, so bindings that declare the
same `resource` share its slots. With `resource_scope: host` it is
`<pack>:<host id>:<resource>`, for work that spans every repository on the host. When the
bound workflow declares a top-level `resource:`, its runs hold that resource instead, and the
binding's `capacity` applies to it. An omitted `capacity` means the workflow's declared
`resource.capacity`; when it declares none either, the slot keeps the capacity it recorded, 1
for a new slot.

The declaration is validated when the pack loads, and an invalid one fails every workflow of
the pack, naming the file and the binding. Beyond each binding's shape, a `{ binding: <id> }`
input must name a declared timer or fire-only binding, an `{ event: <field> }` input belongs to an
event binding, a `{ wait: true }` input to an event binding with `wake:` and at most once, an
`{ input: <name> }` input to a run-ended, asks-settled or wake binding, a `{ result: <pointer> }`
input to a run-ended or asks-settled binding, an `{ answers: true }` input to an asks-settled
binding, and an `{ item: answers }` input to an asks-settled or wake binding or a run-ended
binding without `linked`. Bindings sharing a resource need not agree on its capacity. An `event:` selector
and its fields are checked against the source plugin when a binding is generated, not at load.

`item:` names the [item](/reference/cli/#items) a start is on, from one field of its event and
an optional fixed `prefix`; see
[putting a start on its event's item](/guides/workflow-triggers/#put-a-start-on-the-item-its-event-names).
An event binding's `field` is a source plugin event field, checked when the binding is
generated; a fire-only binding's is a key of the fire's event inputs (`--inputs` or
`--input`). A timer binding with `item:` is refused at load, since a tick is about no
item, and so is a run-ended binding with `item:`, since its start is on the ended run's item.

`order:` lets an operator order an item through a fire-only binding by its forge URL, with
[`archon item order`](/reference/cli/#item-order), instead of naming the binding file, the item key
and the inputs to `trigger fire`. `kind` is the subject the binding takes, and each `field` or
`event` is `subject.kind`, `subject.number` or `subject.url`. The binding's own `item:` stays the
one rule for the start's item: `order.item` makes the key, and that key fills the input `item.field`
names, so `item:` is required and takes no `prefix`. `order.inputs` fill further inputs of the
start, and `accepts` names those an operator may add with `--input`; a name filled or accepted twice
is refused at load. All values are text, as `trigger fire --input` gives them.
`pack bindings --apply` registers the file of such a binding, and one repository has one: with two
registered, an order is refused and names both. An Archon from before this key refuses a pack that
declares it, so raise the `compatibility.archon` range in the pack's manifest with it.

### Pack forge needs

A pack whose workflows call the forge names the capabilities they call, once, in a top-level
`forge:` block of the same `<pack>/.pack/pack.yaml`:

```yaml
# .archon/workflows/review-kit/.pack/pack.yaml
forge:
  operations: [pr.view, pr.create, comment.upsert, resolve:subject]
  repository: { host: repo_host, path: repo_path }
```

Each entry is a capability a [forge plugin](/reference/forge/) advertises: an operation name,
or a finer token such as `resolve:subject`. The list must not be empty. `repository` is
optional and names two workflow inputs that carry the repository a run acts on, its host and
its path. Any other key under `forge:` is refused, and an invalid block fails every workflow
of the pack, naming the file.

Every fresh run of a workflow of the pack is checked when it starts, before a worktree, a
queue slot or any node: started by hand, from chat or the Web UI (a fresh run the resume menu
offers included), by a trigger binding (before admission, so a refused binding takes no slot),
or as a `workflow:` sub-run, which is checked against its own pack. An `include:`d block's own
pack is not checked. A resumed or approved
run is not checked again. The engine asks
[`archon forge check`](/reference/forge/#check-forge-access-before-a-run-spends), with the
run's GitHub credential, about the repository the run acts on:

- When the run's inputs, with its pack settings and input defaults merged in as the run
  starts with them, set both inputs `repository` names, the check judges that repository
  alone. The settings are [the ones the run starts with](#pack-settings). The run then starts
  with both inputs set to the values judged. The
  checkout's remotes are not read, so a capable mirror cannot start a run whose repository
  fails.
- When they set neither, or the pack declares no `repository`, the check asks for each remote
  of the project's checkout, and the run starts when one remote passes. A mirror no plugin
  claims, or one the credential cannot read, does not refuse a run its canonical remote serves.
  The check does not prove the run acts on a checked remote: a sub-run that gets its own worktree
  from a parent that runs in place reads its settings again there, and a repository they name is
  not checked.
- When they set only one, the run is refused with `no_forge_repository`.

A repository passes when its plugin advertises every listed capability, its credential
resolves, and the forge accepts that credential in one read: a `pr.view` by head, at most one
per remote checked and none that writes. That read lists the repository's pull requests, so the
credential needs pull-request read on the repository (on GitHub, the Pull requests read
permission); a credential without it is refused at start with `authorization`, even when the
listed operations would not need it. A plugin that does not advertise `pr.view` has no
read to serve, so its check stops after the credential resolves. Otherwise the run is refused with a typed reason per
repository or remote and the plugin's remedy. A refused trigger binding's receipt records them
as `forgeRefusal`, read with [`archon trigger list`](/reference/cli/#trigger) or
`archon trigger inspect`:

| Reason | Meaning |
| --- | --- |
| `no_plugin_for_host` | No installed or configured plugin claims the remote's host |
| `unsupported_op` | The plugin lacks a listed capability; the refusal names each one |
| `no_credential` | The plugin's credential is unset or empty |
| `authorization` | The forge rejected the credential, for example an expired token, or one without pull-request read on the repository |
| `not_found` | The credential cannot see the repository, or it does not exist |
| `no_forge_repository` | The run sets only one of the two inputs `repository` names |
| `no_forge_remote` | The checkout has no git remote, or the project is not a git repository |
| `no_forge_path` | The run executes in a container, or the host publishes no `ARCHON_CLI_COMMAND` |
| `check_failed` | The check could not answer, for example plugin discovery failed. A check that gave no answer names its exit code or signal and the command to rerun it by hand; its stderr is not kept, because it can carry the remote's URL or the credential |

The check proves that a plugin serves the repository, that it advertises the listed
capabilities, and that the forge accepts the credential for reading the repository's pull
requests. It does
not prove that the credential may write, or may use every listed operation; the run's own
forge calls prove that. A plugin that does not advertise `pr.view` gets no read, so for it the
check proves only that the credential resolves.

A pack that declares no `forge:` block is not checked.
[`archon validate workflows`](/reference/cli/#validate-workflows-name) warns about a listed
capability no installed plugin advertises.

### Pack deprecation

A pack that is on its way out says so in a top-level `deprecated:` message in the same
`<pack>/.pack/pack.yaml`:

```yaml
# .archon/workflows/review-kit/.pack/pack.yaml
deprecated: >-
  review-kit is deprecated and will be removed in a future release. Use acme/review instead:
  archon plugin add acme/review.
```

Every top-level run of a workflow of the pack starts as before and gives the message once: in
its startup message and as a [notice](/getting-started/operate/#notices-what-the-work-did)
labelled `kind: pack_deprecated` and `pack: <pack key>`. A resumed run does not give it again,
and a `workflow:` sub-run does not give it at all. [`archon workflow list`](/reference/cli/#workflow-list-name) prints it on a
`Deprecated:` line under each of the pack's workflows, and `--json` carries it as `deprecated`.
The message is one line of at most 300 characters, the limit of a notice; a longer or
multi-line message fails every workflow of the pack, naming the file. Archon 0.18.0 and earlier
refuse the key, so a pack that sets it fails to load on those versions.

## Launching a Separate Governed Run with `workflow:`

A `workflow:` node runs another workflow as a **child sub-run**: a genuinely separate
`workflow_runs` record with its own artifacts directory, its own pauses, its own
cost line, and its own audit trail. The child's terminal output threads back into the
parent as `$<nodeId>.output`, exactly like any other node.

### Choosing between `include:` and `workflow:`

Both run another workflow as authored. They differ in how many governance objects exist:

| | `include:` (composition) | `workflow:` (a separate launch) |
|---|---|---|
| **Run record** | One. The block's nodes flatten into this run at load time. | Two. The child gets its own run record, artifacts, cost line and audit trail. |
| **Pauses** | Answered on the run that composed the block. | Answered on the child by its own ref. The parent stays paused and resumes by itself when the child finishes. |
| **Command bodies** | Snapshotted at discovery, so a resumed run survives the file being edited or deleted. | Re-read when the child starts. |
| **Output** | `$includeId.output` (the block's `returns:` node, or its primary sink). | `$nodeId.output` (the child's result). |

Reach for `include:` when you want one run made of reusable parts, which is the common case. Reach for `workflow:` when one delegated unit must be answered, inspected or abandoned independently of its siblings and its caller, or when you want N runtime copies of one workflow (`fan_out:`).

Because a composed block has no run of its own, most launch-only options are load errors on
an `include:` node rather than silent no-ops: `isolation:`, `input:`, and
`mutates_checkout:` each fail with a message naming the option and pointing here. A merely
unread field (an AI option on an include node, say) still only warns. The one exception is
`fan_out:`, which an `include:` node accepts as the composed fan-out described in
[Fanning out a composed block](#fanning-out-a-composed-block-inside-the-run-include--fan_out).

```yaml
nodes:
  - id: plan
    prompt: "Plan the change described in $ARGUMENTS."
    context: fresh

  # `workflow:` names any discovered workflow (bundled / global / repo) to run as a
  # child sub-run; `qa-block` here is a placeholder for your own workflow file.
  # Its terminal output becomes $implement-qa.output.
  - id: implement-qa
    workflow: qa-block
    input: "$plan.output"
    depends_on: [plan]

  - id: summarize
    prompt: "Summarize the sub-run result:\n\n$implement-qa.output"
    depends_on: [implement-qa]
    context: fresh
```

A `workflow:` node has **one** input channel per invocation: either the untyped `input:` string
(delivered as the child's `$ARGUMENTS`) **or** the named `with:` map (delivered as the child's
`$INPUTS.<name>`. See [Workflow Signature](#workflow-signature-inputs-returns-and-inputs)).
Setting both on one node is a load error. Values follow the same rule as an include's `with:`:
JSON literals, except that `{ from, if_skipped }` is the binding directive, resolved before the
child starts (see
[Passing values into an included block](#passing-values-into-an-included-block)). A plain
`$node.output` value whose node did not run fails the node, and no child starts. `input:` is a
text template, where the whole output of a skipped node is empty text. Use `with:`
when the child declares named `inputs:` or when its `command:` bodies need named values:

```yaml
  - id: implement-qa
    workflow: qa-block
    with:
      plan: "$plan.output"
      mode: fast
    depends_on: [plan]
```

### Gates, failure, and cost

- **A child pause pauses the whole tree.** When the child pauses for an answer, the child run
  pauses **and** the parent pauses on a `children` wait for it. The parent has no decision of
  its own. Answer the **child** by its own ref: `archon workflow attention <childRunId>`
  prints it with the choices the child's pause accepts. Read the child's id from
  `archon workflow get <parentRunId> --json` at `.metadata.wait.childRunIds`; the parent's
  pause notice names it too. When the child completes, the parent **auto-resumes** in-process, re-runs the `workflow:` node,
  finds the child finished, and threads its output onward.
- **Failure & recovery.** A failed child fails the node and the parent run. Recovery is
  resume-through-parent: `archon workflow resume --run <parentRunId>` re-drives the failed child once.
  `retry:` is **not** allowed on a `workflow:` node (a retry would orphan the first child
  run). When the parent's process died while the child was running, the child is left
  `running`: resuming the parent pauses it blocked on that child and names
  `archon workflow resume --run <childRunId>`, which continues the child and then the parent.
- **Cancel cascade.** Cancelling or abandoning the parent ends every descendant except completed
  and cancelled runs, a descendant paused at a gate included. Detached processes are stopped
  first. When a server, or another process that must stay, executes one of the runs, abandoning
  the parent is refused and changes nothing
  ([`workflow abandon`](/reference/cli/#workflow-abandon)), and cancelling it asks
  every run to stop: each executor stops at the next status check, within
  ~10s, ends what its nodes left running and records itself `cancelled`. A running
  host `bash:` or `script:` node of a run that `archon serve` executes is ended as described
  under [Bash and script node timeouts](#bash-and-script-node-timeouts), and cancelling a
  detached run stops its live node groups and owner group (macOS and Linux) or Job Object
  (Windows). A run whose processes cannot be confirmed gone is held
  ([run holds](/reference/cli/#run-holds)) and keeps its slots and checkout until an operator
  withdraws the hold.
- **Cost roll-up.** The parent run total includes all child spend. A resumed `workflow:`
  node event carries only the increment not previously reported for that child.
  The `parent_run_id` on the child row makes the run tree visible
  in `archon workflow runs` and the console. A run records what it spent whatever its
  outcome, so a partly-failed fan-out reports the spend of every child, not just the ones
  that finished. How to read token and cost fields without double counting is described in
  [Reading tokens and cost](/reference/node-execution/#reading-tokens-and-cost).

### Choosing the child's checkout with `isolation:`

`isolation:` decides which working directory the child run executes in. It is valid **only**
on a `workflow:` node: on any other node type it is rejected at load time, since only a
sub-run has a checkout of its own to choose.

| Value | The child runs in |
|-------|-------------------|
| omitted (the default) | the parent's checkout, same files, same branch |
| `inherit` | identical to omitting it; write it when you want the sharing to be deliberate rather than incidental |
| `worktree` | its own git worktree, on its own branch |

**Archon never infers this.** Nothing about a node (what workflow it names, how many
children it spawns, whether they run concurrently) makes a worktree appear. A child gets
one when, and only when, you write `isolation: worktree`. Whether a step needs its own
checkout is a judgement about what that step *does*, and the author is the one who knows.

Most sub-runs don't need one. A review, a research pass, or a summarizer that writes only to
`$ARTIFACTS_DIR` is better off in the parent's checkout: it sees the parent's uncommitted
work, and there is nothing to create or clean up afterwards.

#### What `isolation: worktree` gives you, and what it costs

```yaml
  - id: refactor-module
    workflow: refactor-block
    input: "$plan.output"
    isolation: worktree        # its own checkout, its own branch
    depends_on: [plan]
```

The child gets a fresh worktree under `~/.archon/workspaces/<owner>/<repo>/worktrees/`, on a
new branch named `archon/task-<parentRunId8>-<nodeId>-<hash>-child-<n>`, for the node above,
`archon/task-3f9a1c2b-refactor-module-6fd3f873-child-0`. The node id is what keeps two
isolated sub-run nodes in one parent from landing in the same worktree; the hash covers node
ids too long to fit in a branch name. Four consequences are worth knowing before you reach
for it:

- **The branch starts from the repo's base branch, not the parent's.** The worktree is cut
  from `<remote>/<baseBranch>` **in the canonical checkout**, not from the parent's working
  tree. The base is levels 3–5 of the [base-branch precedence
  table](/reference/cli/#base-branch-precedence): `worktree.baseBranch` in
  `.archon/config.yaml`, else the codebase's stored default branch, else git
  auto-detection. A repository with no remote needs no fake one: each child is cut from
  that local branch, or from the canonical checkout's current branch when none is set,
  and nothing is fetched. Levels 1 and 2 are missing on purpose: **the per-dispatch `--base` / `--from`
  overrides and the parent item's landing branch do not change an isolated child's cut-from**, so
  `archon workflow run --workflow parent --project my-app --base release/2.0` still cuts every isolated child from the
  repo's configured base. Its `$BASE_BRANCH` reports that provisioning base. If the branch
  is reused without a surviving child run record, its original base is unavailable and
  `$BASE_BRANCH` stays unresolved. Fresh shared-checkout children (`inherit` or omitted) instead inherit the parent's
  resolved `$BASE_BRANCH`, including `--base`. Existing child runs retain their recorded
  base on resume. An isolated child therefore sees neither the parent's uncommitted edits
  **nor the commits the parent made on its own branch**.
  Everything the child needs has to arrive through `input:`, artifacts, or the repo's base
  branch.
- **Nothing merges it back.** The child's commits stay on the child's branch. Landing them
  is the workflow's job: the child pushes and opens a PR, or a later parent node does. What
  returns automatically is only the child's terminal output, as `$<nodeId>.output`.
- **It becomes a tracked environment with a lifecycle.** Each child worktree registers an
  isolation environment, so it appears in `archon isolation list` next to top-level run
  worktrees and is governed by the same `archon isolation cleanup [--merged]` and
  `archon isolation complete --branch <branch>`. It is **not** removed when the child finishes: the branch
  deliberately outlives the run so you can inspect or land it. Isolate many children and you
  accumulate many worktrees and branches to clean up.
- **Resume reuses it, and fails if it is gone.** As long as the child's run row exists, a
  resume reuses the path recorded on it rather than making a second worktree. If that path
  was cleaned up in between, the node fails with *"its working path no longer exists …
  start a fresh run"* rather than dying on a deep `ENOENT` mid-run. Don't run
  `isolation cleanup` while a sub-run tree is still resumable. (Only if the child's run row
  itself is gone does the node spawn fresh, and it lands on the same branch name, since
  the name is derived from the parent run and the node id.)

Nesting works: a grandchild `workflow:` node can request its own worktree too, up to the
sub-run depth cap.

#### When a worktree can't be created

Creating one needs a git repository and a surface that can make worktrees in it. When the run
has neither, the node **fails fast**: it never quietly falls back to the shared checkout,
because a silent fallback would produce exactly the concurrent-write collision the isolation
was asked for:

```text
isolation: 'worktree' on sub-run '<name>' requires an injected child-isolation resolver
(available for git-repo codebases run via the CLI or orchestrator). Remove the isolation
or use 'inherit' (shared checkout).
```

You get this when:

- the project is a **folder project**: a directory registered for in-place execution with no Archon-managed git machinery; it may itself be a git repository
  ([Multi-Repo Projects](/guides/multi-repo-projects/)). Archon does not manage worktrees
  for folder projects. Use `inherit`, or target a separately registered repo project.
- the run resolved no codebase at all (for example a background dispatch with no project
  bound, or a database lookup that failed at run start).

Whether the **parent** is isolated makes no difference. A parent started with
`--no-worktree`, running in your live checkout, can still hand an isolated child its own
worktree, which is a reasonable shape when the parent only reads and one step writes.

`archon validate workflows` **cannot** catch this. Whether a worktree can be created is a
property of the run, not of the file, so a workflow using `isolation: worktree` validates
cleanly everywhere and then fails at the node when it is run somewhere it can't be honored.
If a workflow only makes sense against a git repo, say so in its `description:`.

A worktree that fails for an ordinary git reason (no disk space, a permission problem, a
branch that has diverged from its remote) fails the node the same way, with a readable
message.

### Running sub-runs side by side

Two `workflow:` nodes in the same DAG layer start their children at the same time. What
happens next depends on whether those children share a checkout.

Children **in their own worktrees** (`isolation: worktree`) never interact: separate
directories, separate branches.

Children **sharing the parent's checkout** meet the checkout rule: one run holds a checkout
until it ends, and a run that would start in a held one is **cancelled before it runs**.
A run's own ancestors and descendants do not hold it out: a child never blocks against
its own parent. Children of the **same `fan_out` node** may share the checkout too.
Children of different `workflow:` nodes may not. When two such children in one layer
collide, the one admitted first keeps the checkout, the other is cancelled,
and the parent run fails.

> **Resume does not recover from this.** A parent's resume re-drives a *failed* child, but a
> *cancelled* one is threaded straight through as it stands, so a parent that failed this
> way fails again identically on every resume. The only way out is a fresh run. Avoid the
> collision; don't plan to recover from it.

The way to avoid it is to declare what the child does, on the child workflow itself:

```yaml
# review-block.yaml — reads the repo, writes only to $ARTIFACTS_DIR
name: review-block
description: Reviews the diff and writes findings. Composes into a parent; also runs on its own.
mutates_checkout: false      # skips the checkout rule: N of these coexist in one checkout
nodes:
  - id: review
    command: review-diff
```

`mutates_checkout: false` is a **workflow-level** field asserting that the run does not write
to its checkout, so the engine skips the checkout rule for it. It defaults to `true`: one run at a time
works in the checkout, from its admission until it ends, paused or not. A hand start onto a
held checkout queues until the holding run ends, or is refused with `--no-queue`;
[trigger admission](/guides/workflow-triggers/#choose-a-resource-capacity-and-overlap-policy)
queues or skips it according to `overlap`. It is author-declared on purpose: the author of a
review or research workflow is the one who knows it only reads. Children launched by
separate `workflow:` nodes still hold each other out of the checkout unless they declare it.
Children of the same `fan_out:` node and their nested sub-runs may share the checkout
without that declaration; see [fanning out over a list](#fanning-out-over-a-list-with-fan_out).

For concurrent 1:1 children launched by different nodes, choose according to the children:

| The children… | Do this |
|---------------|---------|
| only read the repo (review, research, summarize) | `mutates_checkout: false` on the **child workflow** |
| write to the repo | `isolation: worktree` on each **`workflow:` node** |
| must not overlap at all | sequence them with `depends_on` |

Each 1:1 child run presents its own pause independently, addressed by its own run
ID. Concurrent children can both pause for an answer; the parent stays blocked until its
children finish. Within a single run, pauses are presented one at a time, and deferred pauses
re-run when that run resumes.

### Fanning out over a list with `fan_out:`

`fan_out:` turns one `workflow:` node into **N child runs** (one per element of a list
produced at run time) and reduces their results back into a single node output. Each
child is a full governance object in its own right: its own run record, artifacts, cost
line and audit trail, exactly like a 1:1 sub-run.

```yaml
nodes:
  - id: pick-files
    bash: |
      git diff --name-only origin/main \
        | jq -R -s -c 'split("\n") | map(select(length > 0))'

  # review-one-file declares `mutates_checkout: false` — see "Isolation" below.
  - id: review-each
    workflow: review-one-file
    depends_on: [pick-files]
    fan_out:
      items: "$pick-files.output"    # must resolve to a JSON array
      max_parallel: 3
      # join defaults to all_done: one file failing to review still yields the rest

  - id: summarize
    prompt: "Summarize these per-file reviews:\n\n$review-each.output"
    depends_on: [review-each]
```

Each item becomes one child's `$ARGUMENTS`. `$review-each.output` is a JSON array of the
children's terminal outputs **in item order**, not completion order, so a downstream node
can line results up against the input list positionally.

#### The four fields

| Field | Default | What it does |
|-------|---------|--------------|
| `items` | required | A `$node.output` (or `$node.output.field`) reference that must resolve to a **JSON array** at run time. Anything else (an object, a bare string, malformed JSON, a dangling ref) fails the node before any child is created. It never fans out over the characters of a string, and never silently degrades to zero items. An empty array is legal: the node completes immediately with `[]`. |
| `as` | unset | Names the current item as `$INPUTS.<as>` in each child. It must not collide with a `with:` key. The item also reaches the child as `$ARGUMENTS`. |
| `max_parallel` | `5` | Positive integer limiting unfinished children, or `all` to open every resolved item together. `all` is supported on `workflow:` nodes only. |
| `join` | `all_done` | How N child outcomes reduce to one node outcome (below). |

Every node `items` reads [must be upstream](/reference/variables/#the-producer-must-be-upstream) of the
fan-out, so the array can never be read before it is written.

#### `max_parallel` bounds concurrency, not count

`max_parallel` is a sliding window, not a limit on how many children exist. On a `workflow:` node, `max_parallel: all` sets that window to the resolved item count. `items` is
**unbounded**: a 400-element array produces 400 child runs regardless of the window.
Consequences worth planning for:

- Cost scales with `items.length`, not with `max_parallel`. Bound the list in the producer
  node, not here.
- A child that pauses keeps its slot until it finishes, so unanswered children can hold
  the whole window and later items wait. Paused children use no process or provider, so
  a wider window starts more children before they pause and can run their post-answer work concurrently.
- Abandoning the parent stops and cancels every unfinished child, however many there are. A
  run-tree-wide budget ceiling is tracked in
  [#1961](https://github.com/coleam00/Archon/issues/1961).

#### Join semantics

| `join` | The node succeeds when… | `$<id>.output` |
|--------|------------------------|----------------|
| `all_done` (default) | every child reached a terminal state and at least one child run was created (or the item list was empty) | JSON array in item order: each element is the child's **result value** (a structured child's terminal payload lands as the object itself, single-encoded; a text child's output stays the raw string, even when it looks like JSON), with each failed/cancelled child represented as `{ archon_failed: true, error, status }` in its slot |
| `all_success` | every child completed | same array; any failed or cancelled child fails the node instead |
| `first_success` | never (load error) | Racing: **rejected**, not deferred. See below. Rejected at load rather than silently treated as another join |

Failure markers have `archon_failed: true`, a string `error`, and `status: "failed" | "cancelled"`.
Collectors check `archon_failed === true`; `error` and `status` alone may also appear in a
successful payload. The discriminator is reserved for failure markers: a completed child whose
structured output has `archon_failed: true` at its top level fails the fan-out node under
either join, naming the child, and the child keeps its own terminal state. A text child's
output is never checked, because it stays a string.
Paused children stay held until they finish and do not become aggregate slots.

**Every child runs to its own terminal state before the join reduces, under both joins.** A
child that fails does not stop its siblings, does not stop later items from being spawned,
and does not change any other child's outcome. `all_success` still fails the node if any
child failed: it just reaches that verdict after everyone has finished rather than by
ending the others early. The failure message names the child that failed.

A non-empty `workflow:` fan-out fails if **no child run row was created**, even with
`all_done`. The error names the node, the number of refused children, and the first
refusal reason. Resume re-dispatches this failed node. If at least one child run was
created, `all_done` still completes with the same failure markers for failed and refused
children, even if every child that started failed. An empty item list still completes
with `[]`.

Resume skips a completed fan-out and reports how many children were previously refused.
It does not repeat children that ran, including failed children in an `all_done` batch.
Resume uses the captured parent source, so correcting a binding in that source requires
a fresh launch. Project child workflows still resolve from the live authoring directory
when spawned; under a parent whose definitions came from the base branch that is the parent's
capture with its checkout's changes on top. Installed packs remain captured. A transient refusal may also clear before
resume.

##### A completed fan-out node is not completed child work

Under `all_done` the node completes when every child is terminal, not when every child
succeeded. Once every slot settles, the node records what became of each one as
`fan_out_outcome` on its `node_completed` or `node_failed` event: one slot per item, in item
order, plus a tally that always agrees with the slots. Each slot is one of:

| Outcome | Meaning |
|---------|---------|
| `completed` | the child run completed |
| `failed` | a child run exists and failed |
| `not_started` | no child run exists for this item; the slot's `error` is the refusal, its only record |
| `cancelled_by_engine` | the engine cancelled the child: a fan-out cancel or a failed start-time precondition |
| `cancelled_by_workflow` | the child's own workflow ended it: a `cancel:` node, or, on a run from before 0.20, a rejected approval gate |
| `cancelled_out_of_band` | an operator, or a conversation reset, cancelled the child |
| `cancelled_unattributed` | the child was cancelled before cancellation reasons were recorded, so who cancelled it cannot be told |

A `failed` slot carries the child's failure as `error`, and a cancelled slot carries the
reason its child recorded, such as the precondition that refused its start.

Each slot is read from the child's durable run, so the same child gets the same outcome
whatever `max_parallel` was and however many resumes it took. When a completed node has
unfinished slots, the engine logs `workflow.fan_out_completed_with_unfinished_children` and
sends one notice. The node and the run still complete. The all-refused failure above still
applies, and its `node_failed` event carries the `not_started` slots.

Read the record with `archon workflow get <run-id>` (see the [CLI reference](/reference/cli/#workflow-get)),
from `run.nodes[].fan_out_outcome` on `GET /api/workflows/runs/{runId}`, as `fan_out_outcome`
on the node's `node_complete` or `node_error` line in the run's JSONL transcript (only when the
outcome was settled, so not for an empty item list or a failure before every slot settled), or on the node's line in the console. It is not a `$node.*` reference: a downstream node that decides what the
results are worth reads the `archon_failed` markers in `$<id>.output`, as below.

##### Why `all_done` is the default

Fan-out children are independent jobs that happen to run together. One failing says nothing
about the others, and an all-or-nothing default would discard the good results after you had
paid for them. So the default treats failure as data: every terminal outcome reaches the
aggregate, failed ones as `{ archon_failed: true, error, status }` in their slot, and the node
succeeds. A later script or prompt node reads the aggregate and decides whether the results
are enough; check the reserved `archon_failed: true` key, not the presence of `error` or
`status`, because a child's own result may declare those fields. There is deliberately no
"succeed if K children completed" join: how many results are enough is a judgement about your
work, not a join rule.

Use `all_success` when the children are one job, so a gap makes the aggregate meaningless
rather than smaller.

##### Why there is no racing join

`join: first_success` fails at load. Racing works only by cancelling the losers, so one
child's outcome would decide its siblings'. For several different attempts with the best one
carried forward, write the attempts as separate nodes, each with its own prompt or model, and
add a collector node that depends on all of them and picks.

Plan for the cost: a fan-out whose first child fails still runs every remaining child.
`max_parallel` caps how many run at once, never how many run in total, so bound the list in
the producer node.

#### Sharing a checkout or choosing isolation

Fan-out changes nothing about [`isolation:`](#choosing-the-childs-checkout-with-isolation).
Without `isolation: worktree`, children share the parent's checkout and run up to
`max_parallel`, including children that write to it. Children of the
same `fan_out` node and their nested sub-runs do not hold each other out of it.
Agents own coordination of their edits; the engine adds no coordination mechanism between them.

Each child's `workflow.checkout_shared` events name its siblings on that checkout through
`sibling_run_id`, with `parent_run_id`, `parent_node_id`, and `working_path`. This records
checkout sharing, including children that use it at different times, rather than claiming
their execution overlapped. Unrelated runs and children of different nodes are still
held out.

Use `isolation: worktree` explicitly when every child should have its own checkout and
branch, or `max_parallel: 1` when children should run serially. Workflow-level
`mutates_checkout: false` still skips the checkout rule; node-level `mutates_checkout: false`
still enforces the checkout guard. Neither declaration is required to share a checkout
within one fan-out.

#### Children that pause

A fan-out child may pause like any run: at a `wait:` node. It stays paused as its own run and its own queue item, and nothing cancels it for
pausing. Its siblings keep running to their own terminal states.

- **The parent waits.** Once no more children can start, the parent pauses on a `children`
  wait that lists every unfinished child and how many items have not started yet; its notice
  names each as `item <index>: run <id>`. `archon workflow wait` on the parent wakes with the
  first child, in item order, that needs an answer.
- **Answer each child by its own ref.** Each child that needs someone is its own item in
  `archon workflow attention`, and `archon workflow attention <childRunId>` prints its ref with
  the choices its pause accepts. The parent has no decision of its own: answering it is refused
  with a pointer to that list, whose size does not grow with the fan-out. When the children it waits on finish, the parent
  continues on its own, starts any items that were waiting, and joins exactly as above.
  A child that failed before the pause is reported as failed, not run again.
- **A paused child keeps its `max_parallel` slot.** With `max_parallel: 1`, items after a
  paused child wait until it is answered and finishes, so children never overlap in a
  shared checkout.
- **Abandoning the parent** cascade-cancels its paused children with the rest of the tree.
- **Abandoning one child** leaves the parent paused. Resume the parent; it reads that
  child's outcome as cancelled, and the join treats it like any cancelled child.

Pauses around the node work as usual: a `wait: attention` node before the fan-out is an
ordinary parent pause, and one after it reads `$<id>.output` holding the full aggregate.

#### Several independent questions

Use one child run per question and `max_parallel: all` to expose the full list together.
A numeric window can leave later questions unstarted while earlier children are paused.
Each child applies its answer immediately; put that work inside the child after its wait.
The parent stays paused while questions remain and receives the aggregate, in original
item order, only after every child finishes.

Save these two workflows in `.archon/workflows/`. The producer can compute any
runtime-sized question list; this example supplies two:

```yaml
# questions.yaml
name: questions
description: Ask independent questions together
nodes:
  - id: list
    bash: >-
      printf '%s' '[{"key":"first","message":"Accept the first proposal? Recommended accept."},{"key":"second","message":"Accept the second proposal? Recommended defer."}]'
  - id: answers
    depends_on: [list]
    workflow: question
    fan_out:
      items: "$list.output"
      as: question
      max_parallel: all
```

```yaml
# question.yaml
name: question
description: Apply one independent answer
inputs:
  question: { required: true }
returns: apply
nodes:
  - id: question
    bash: printf '%s' "$INPUTS_QUESTION"
    output_format:
      type: object
      properties:
        key: { type: string }
        message: { type: string }
      required: [key, message]
  - id: ask
    depends_on: [question]
    wait:
      attention: "$question.output.message"
      form: select
      options: [{ id: accept }, { id: defer }]
  - id: apply
    depends_on: [ask]
    runtime: bun
    with:
      question: $question.output
      answer: $ask.output
    script: |
      const question = JSON.parse(process.env.INPUTS_QUESTION);
      const answer = JSON.parse(process.env.INPUTS_ANSWER);
      // Apply this question's decision here, before returning its result.
      console.log(JSON.stringify({ key: question.key, decision: answer.decision }));
    output_format:
      type: object
      properties:
        key: { type: string }
        decision: { type: string }
      required: [key, decision]
```

List all children through the [attention queue](/getting-started/operate/#several-items-from-one-workflow).
Read and answer each child's `runId` and `occurrence`; a parent read returns only its first
actionable descendant. Answering the second child first leaves the first question open.
Completed child results and unanswered occurrences survive restart and resume.

`all` opts into concurrency across the entire list, including work before the wait and
after each answer. Keep question children small, bound the producer's list when needed,
and coordinate shared-checkout writes or choose child isolation. The default remains 5;
composed `include:` fan-out accepts positive integers only. There is no new wait or
persisted run shape. Older runs with numeric windows keep their behavior. A binary that
predates `all` cannot load a captured workflow using it: finish those runs before
downgrading, or restore a supporting binary to resume them.

#### Resume, and what `child_index` keys

Children are keyed by their position in the item list (`metadata.child_index`), which is
what makes a parent resume cheap and predictable:

- Completed children are threaded from their existing rows, never re-run, never re-billed.
- When you resume a fan-out node that failed, failed children are re-driven in place, in
  the same row. Children Archon itself cancelled (for example an orphan whose item
  disappeared) are tagged and re-driven too. A child **you** cancelled out of band stays
  cancelled and is never resurrected.
- When the parent continues after its paused children finish, nothing that already
  settled is re-driven: a failed child stays failed in the aggregate.
- A child left `running` or `pending` by an interrupted process is **not** auto-cancelled:
  Archon can't tell a crash orphan from a live run elsewhere. The node fails with the child's
  run id and tells you to wait or abandon it.

Because the key is the index, the `items` list changing between attempts matters:

- **The list got shorter**: a child whose index no longer exists is logged and, if it has not
  ended, cancelled as an orphan. When a process may still be running it, the node fails instead
  and names the child: cancel that run, or abandon it when no process runs it, then resume the parent. It is never silently dropped.
- **An item at some index changed** (a non-deterministic producer): resume still re-keys by
  index and warns (`workflow.fan_out_item_content_changed`) that a child's item is not the
  one it was spawned with. In the normal case this can't happen: the producer's output is
  cached from the first attempt and replayed on resume. It shows up when the producer node
  is marked `always_run: true`, or when its output genuinely isn't stable.

If you want a fan-out whose item list is guaranteed identical across attempts, keep the
producer deterministic: write the list to `$ARTIFACTS_DIR` and read it back rather than
re-deriving it.

### Limits of `workflow:`

- **Choose one input form**: `input:` sends a single data string as `$ARGUMENTS`;
  `with:` supplies named `$INPUTS` values. The two forms are mutually exclusive.
- **No racing** (`join: first_success`): rejected outright, not deferred (see [Why there is no racing join](#why-there-is-no-racing-join)).
- **Not inside a `loop_group` body**: a `workflow:` node, fanned out or not, is rejected
  there at load time ([#2439](https://github.com/coleam00/Archon/issues/2439)).
- **Static target only.** `workflow:` requires an exact, case-sensitive workflow name, resolved
  when the node executes: no
  `workflow: $something`. Self-reference and ancestor cycles (`A` → `B` → `A`) are rejected
  at run time, and the sub-run tree is depth-capped.

### Fanning out a composed block inside the run (`include:` + `fan_out:`)

A `workflow:` node with `fan_out:` gives every item its own governed child run. When runtime
cardinality does not justify separate run identity: N review comments on N files that all
belong to *this* run's audit trail: put `fan_out:` on an **`include:`** node instead:
the statically named block is expanded once per item *inside this run*.

```yaml
nodes:
  - id: pick-files
    bash: |
      git diff --name-only origin/main \
        | jq -R -s -c 'split("\n") | map(select(length > 0))'

  # annotate-file is an ordinary composable block (a workflow file with its own
  # inputs:/returns: signature). It runs N times HERE — one parent run row, no children.
  - id: annotate-each
    include: annotate-file
    depends_on: [pick-files]
    with:
      style-guide: "${ARTIFACTS_DIR}/style.md"
    fan_out:
      items: "$pick-files.output"
      as: file            # each instance reads $INPUTS.file
      max_parallel: 3     # join defaults to all_done, like a workflow: fan-out

  - id: collect
    prompt: "Merge these per-file annotations:\n\n$annotate-each.output"
    depends_on: [annotate-each]
```

What you get, compared with the `workflow:` fan-out above:

- **One governance object.** No child `workflow_runs` rows, artifacts directories, cost
  lines or gate sets per item. Every instance's events are written under the parent run id,
  under engine-owned instance-qualified step names. Their exact storage form is not part of
  the workflow authoring contract.
- **The same package and signature semantics as a static `include:`.** Command/script bodies
  resolve from the exact packaged source captured for the run, `returns:` selects the
  aggregate value, and `$INPUTS` binding follows the block's declared `inputs:`. The item
  binding named by `fan_out.as` is required; there is no implicit `$ARGUMENTS` fallback.
- **Ordered aggregate.** `$<id>.output` is a JSON array of the instances' terminal outputs
  **in item order**, not completion order. Elements are built as on a `workflow:` fan-out:
  an instance's structured output lands as the value itself, and a text-only instance's
  output stays a string, even when it looks like JSON; under `join: all_done` a failed instance
  contributes the `{ archon_failed: true, error, status }` marker. An empty item list
  completes immediately with `[]`. Under `join: all_success` any failed instance fails the
  node.
- **Content-addressed resume.** Each instance is keyed by a hash of its item value (plus an
  ordinal for byte-identical duplicates). The first ordered snapshot is persisted before
  anything schedules and remains authoritative: a resume ignores and logs a producer list
  that is now shorter, longer, or reordered. Completed instances and their completed inner
  nodes are threaded from persisted events instead of re-running or being billed twice. If
  an instance has a durable start but no terminal event, Archon cannot prove whether its
  side effects finished and blocks automatic replay for operator recovery.

Two hard limits, both enforced at load time before any upstream node can spend:

- **No suspension inside the complete block closure.** The parent has no durable per-item
  pause cursor, so a block containing a `wait:` node or a nested workflow that can pause is rejected. Put the pause in
  the parent around the node, or invoke the block 1:1. When items may pause, use a
  `workflow:` node with `fan_out:` instead: each item is its own run and may pause and be
  answered on its own (see [Children that pause](#children-that-pause)).
- **No `isolation:`**: a composed block runs inside this run and has no checkout of its own
  to isolate. Instances share the parent's checkout and run concurrently up to
  `max_parallel`, as `workflow:` fan-out children do; instances that write must coordinate
  their edits. `fan_out.max_parallel: 1` runs them one at a time.

Cancellation stops the pool from claiming new items. An in-flight item may still reach its
own terminal event; under `all_done`, a cancelled slot is represented by the same reserved
`{ archon_failed: true, error, status: "cancelled" }` marker used by child-run fan-out.
Failed slots use `status: "failed"`; both statuses follow the
[reserved failure-marker contract](#join-semantics). An instance with ambiguous
non-terminal work blocks the join rather than becoming a failure-marker slot.
Instance and wrapper events are aggregate accounting rows, so their rolled-up usage is not
counted again during resume. Engine-managed artifact names also carry the enclosing
`loop_group` iteration path, preventing later iterations from overwriting earlier sidecars.

Choose by where the audit boundary belongs: one run row per item → `workflow:` +
`fan_out:`; everything attributable to this run → `include:` + `fan_out:`. Existing
`workflow:` fan-outs keep their exact behavior either way: nothing is migrated or
reinterpreted.

## Result contracts

A node's output is a **value**, and the node that produces it owns that value's shape.
`output_format` is the declaration, and it is the only one: there is no separate
workflow-level result schema to keep in sync with the node that actually produces the
result.

| Question | Answer |
|---|---|
| What is a workflow's result? | The output of the node named by [`returns:`](#workflow-signature-inputs-returns-and-inputs), or, with no `returns:`, the run's terminal output. |
| Who declares its shape? | That node, through its own `output_format`. |
| Which nodes can declare one? | Any node whose output is a value it computes: `prompt:`/`command:` AI nodes, `bash:`/`script:` nodes, and `loop:` nodes. |
| What does declaring one buy? | The value is validated before anything downstream can read it, its JSON type survives the handoff, and `$node.output.<field>` becomes strict: an undeclared name fails the consuming node instead of resolving to `''`. |
| Who repeats the declaration? | Nobody. A downstream node, an `include:` alias, and a `workflow:` caller all read the producer's contract. |

A malformed schema is a **load error**. `archon validate workflows` and every run compile
each declared `output_format` before a provider is called, so a contract can never silently
stop being enforced after the money is spent.

### Inspecting a terminal run

The engine records terminal facts even when failure skips your reporting node. Use
[`archon workflow get <run-id> --json`](/reference/cli/#workflow-get) to read
`terminal_record`, or read `run.terminal_record` from `GET /api/workflows/runs/:runId`.
The record preserves execution status, authored outcome, node states and skip causes,
the selected `returns:` value when available, and an artifact manifest. Execution
status and authored outcome remain independent; the engine does not infer a delivery
verdict from filenames or output prose. `outcome` is the boolean form; `completed_outcome`
is the outcome the run completed with, named outcomes included, and is absent from records
written before it existed. Runs created before this support may have no
record. Resumed active runs expose `null` until their next terminal transition. The same
response's `run.nodes` carries the engine's node states for every run: the record's when it
exists, otherwise the same fold over the events recorded so far. Active, resumed, and older
runs therefore show each node's current state.

The manifest contains file metadata, not content previews. Its `limitations` identify
incomplete observations. The scan skips `node_modules` and `.git` directories and stops at
10,000 entries; each bound is recorded in `limitations`. Cancellation can record pending or running nodes and files
that are still changing; terminalization does not make the filesystem snapshot atomic.
You do not need a new YAML field or collector node to obtain these facts.

#### Reporting on a failed run

A `returns:` node on the success path is skipped when an upstream node fails, leaving
`terminal_record.returns` unavailable with reason `node_not_completed`. Keep that success
composer and add a reporter as `returns:`. With `trigger_rule: all_done`, it runs after the
composer completes or is skipped; `{ from: "$result.output", if_skipped: null }` lets it
pass the composer's value through or author a not-done report when the binding is `null`.
`always_run: true` re-executes the reporter on resume, so a report that reads artifacts
reflects the current pass instead of replaying a cached completion.

```yaml
name: failure-report
description: Preserve an authored report after a node failure
returns: report
nodes:
  - id: fail
    bash: exit 1
  - id: result
    depends_on: [fail]
    bash: 'printf ''{"ok":true,"summary":"Done"}'''
  - id: report
    depends_on: [result]
    trigger_rule: all_done
    always_run: true
    with:
      result: { from: "$result.output", if_skipped: null }
    script: |
      const result = process.env.INPUTS_RESULT;
      console.log(result === 'null'
        ? JSON.stringify({ ok: false, summary: 'Not done: a node failed before the result.' })
        : result);
    runtime: bun
    output_format:
      type: object
      properties:
        ok: { type: boolean }
        summary: { type: string }
      required: [ok, summary]
```

The run's status stays `failed`, so it has no [outcome](#workflow-signature-inputs-returns-and-inputs);
the report (`ok: false` here) stays readable from the reporter's `node_completed` event.
The reporter owns the result schema and validates the value it passes through. Bind only
the composer: a [failed producer always fails a binding](#reading-across-a-skipped-branch),
so if the composer itself fails, this reporter fails too. Cancellation runs no further
nodes, and an executor crash can prevent reporting; this pattern covers ordinary node
failures that skip the composer, not every terminal path.

An `include:` caller waits on the block's sinks. When this reporter is its only sink and
completes, nodes depending on the block can run even after a node inside it failed. Gate
success-only work on the returned verdict, for example `when: "$block.output.ok == true"`.
The enclosing run still fails and its terminal record still names the failed node.

### A deterministic producer owns the same contract

Declare `output_format` on a `bash:` or `script:` node and that node certifies its own
stdout:

```yaml
nodes:
  - id: plan
    script: build-plan-result
    runtime: uv
    output_format:
      type: object
      properties:
        ready: { type: boolean }
        units: { type: array, items: { type: object } }
      required: [ready, units]
```

The node's stdout must parse as **one strict JSON document** and satisfy the schema. There
is no code-fence stripping, no repair pass and no reask: stdout that does not match its own
declaration is a bug in the script, so the node fails, naming the offending JSON path and
quoting the start of stdout. That failure is never retried: a `retry:` block re-runs
subprocess and transient failures, not a script whose stdout is deterministically wrong. On
success the canonical document becomes `$plan.output`, the logical value feeds bindings and
`fan_out.items`, and `$plan.output.units` is strict in exactly the same way as an AI node's
field access.

This is what makes a script and an agent interchangeable as the producer behind a `returns:`
node: the contract belongs to whichever node produces the result, not to its kind. A
`bash:`/`script:` node with **no** `output_format` is unchanged: stdout stays raw text, and
a `.field` reference falls back to parsing that text. See
[Script nodes → Declaring a result contract](/guides/script-nodes/#declaring-a-result-contract)
for the script-side detail.

### What `include:` and `workflow:` each guarantee

Both composition forms deliver the callee's contract to the caller. They differ only in
where the value comes from.

| | `include:` | `workflow:` |
|---|---|---|
| Where the producer runs | This run, after flattening | A governed child run |
| What `$node.output.field` is authorized by | The included block's `returns:` node: the alias is rewritten to it at load time, so there is no boundary left | The child's `returns:` node, whose declared field names travel back with the result |
| Caller-side `output_format` | Ignored with a load warning; there is nothing to assert against | A load error naming the child's `returns:` node; there is nothing to assert against |
| After a cold resume | Re-derived from the loaded block, exactly like any other node | Restored from the persisted result, so a parent that declares nothing keeps full field access |

A `workflow:` node cannot declare `output_format`. The loader rejects the file:

```text
Node 'sub' declares output_format on a workflow: node; the result contract belongs to the child's returns: node — declare it there
```

The child's contract is the only one. `$sub.output.field` is strict exactly when the child's
`returns:` node declares a schema, and a schemaless child (no `output_format` on its selected
node, or an older run) carries no field contract. The caller cannot add one.

A fan-out node is the one exception to "the producer declares it". `$fan.output` is an
engine-owned ordered array; the per-item contract belongs to each block or child, and field
access on the aggregate is an error. Consume the whole array.

### A small result that points at a large file

Most useful workflows produce something too big to be a node output, a plan, a report, a
diff. Write it under `$ARTIFACTS_DIR` and return a small result that **points** at it:

```yaml
nodes:
  - id: plan
    command: plan                    # writes $ARTIFACTS_DIR/plan.md
    output_format:
      type: object
      properties:
        ready: { type: boolean }
        plan:
          type: object
          properties:
            type: { const: archon_artifact }
            run_id: { type: string }
            path: { type: string }
          required: [type, run_id, path]
      required: [ready, plan]
```

```json
{ "ready": true, "plan": { "type": "archon_artifact", "run_id": "$WORKFLOW_ID", "path": "plan.md" } }
```

`type: "archon_artifact"` is reserved. Before the value is persisted, the **producing node**
proves each pointer names its own run (`run_id` is `$WORKFLOW_ID`) and addresses a regular
file that exists under that run's artifacts directory. An absolute path, a `..` segment, a
missing file, a directory, or any other run's id fails the producing node, naming the run,
the path, and the rule. The check runs once, at the producer: a `workflow:` parent and a
fan-out aggregate relay the child's value unchanged, because the child already certified it
against the only run it may name.

The value stays a run id plus a relative path everywhere: in events, in the API, and after a
resume. The engine never expands it into an absolute path and never loads the file, and there
is no in-workflow resolver: a pointer is for **machine readers**, and
`GET /api/artifacts/<run_id>/<path>` serves exactly that file. The read side owns
reachability and real-path checks by design. The route checks lexical containment,
resolves symlinks in both the artifacts directory and requested file, and refuses a
target outside the resolved artifacts directory before reading it. A prompt inside the
producing run keeps using the `$ARTIFACTS_DIR/<path>` string, which is the same file on
disk. See
[Artifact pointers](/reference/variables/#artifact-pointers-in-a-result) for the full rule
set.

### One contract, end to end

Everything above composes. A deterministic producer declares the contract; the block's
`returns:` publishes it; the caller reads a declared field as a real array and fans a
composed body out over it; each instance certifies its own per-item result:

```yaml
# plan-block.yaml — the callee. Its result IS the `build` node's declared value.
name: plan-block
returns: build
nodes:
  - id: build
    script: build-plan-result
    runtime: uv                      # writes $ARTIFACTS_DIR/plan.md, prints the JSON below
    output_format:
      type: object
      properties:
        units: { type: array, items: { type: object } }
        plan:
          type: object
          properties:
            type: { const: archon_artifact }
            run_id: { type: string }
            path: { type: string }
          required: [type, run_id, path]
      required: [units, plan]
```

```yaml
# the caller — no schema of its own anywhere
nodes:
  - id: plan
    include: plan-block              # $plan.output resolves to plan-block's `build` node

  # unit-block is an ordinary composable block declaring `inputs: { unit: … }`.
  # Its own `returns:` node declares the per-item contract, so $work.output is an
  # ordered array of validated objects rather than an array of prose.
  - id: work
    include: unit-block
    depends_on: [plan]
    fan_out:
      items: "$plan.output.units"    # a declared field, resolved as a real JSON array
      as: unit
      max_parallel: 2

  - id: report
    prompt: |
      Per-unit results: $work.output
      Full plan: $plan.output.plan
    depends_on: [work]
```

Swapping `include: plan-block` for `workflow: plan-block` changes the governance boundary
(a separate child run with its own artifacts, cost, and gates) and nothing else about the
contract: `$plan.output.units` and the pointer read exactly the same.

## Model Configuration

### Configuration Priority

A node's provider, model and options resolve in this order, first match wins:

1. The node's own value.
2. The workflow-level value in the YAML.
3. `assistants.*` in `.archon/config.yaml`.
4. The provider's built-in default (for Codex, including your own Codex `config.toml`).

```yaml
name: my-workflow
provider: claude     # any registered provider
model: medium        # tier, alias, or literal model id
```

### Portable Model References

`model:` accepts four shapes:

- `small`, `medium` or `large`: portable tiers resolved from `tiers:` in `~/.archon/config.yaml` and `.archon/config.yaml`, with built-in defaults for Claude and Codex only.
- `@name`: a custom alias from `aliases:`. A bare alias fails on an install that doesn't define it, so bundled and global workflows can't use one on its own.
- Any other string: a literal model id passed to the resolved provider's SDK.
- A preference list of `@name` aliases ending in a tier or literal model id, such as `['@reviewer', medium]`. The first alias the run's config defines wins; when none is defined, the final entry is used, so the list is portable. Validation checks the final entry too.

```yaml
nodes:
  - id: seams
    command: review-seams
    # The lens's own alias, then the reviewer concern, then the tier used today.
    model: ['@review-seams', '@reviewer', medium]
```

A list is how a bundled workflow names the concern each node serves without requiring you to configure it. Set the alias persistently with `archon ai alias set @reviewer codex gpt-6.1-sol`, or for one run with `archon workflow run --workflow <name> --project <project> --model @reviewer=codex/gpt-6.1-sol`. A run binding of an alias that no config defines must name its provider.

Tier and alias refs resolve to a provider, model and optional `effort`. If a workflow or node sets `provider:` and a model ref that resolves to a different provider, Archon warns and uses the provider from the resolved preset; `archon validate workflows` reports the same warning. A conflict set at workflow level is reported once for the workflow, not for each node that inherits it. Literal model strings keep the normal provider chain (`node.provider ?? workflow.provider ?? config.assistant`).

Archon keeps no allow-list of literal model ids. The provider's API decides at request time, and a rejected id fails the node with the SDK's error. Pair a provider-specific literal with an explicit `provider:` on the workflow or node, and use tiers for cross-provider defaults. Claude accepts family aliases such as `sonnet`, full model ids, context-window forms such as `opus[1m]`, and `inherit` to reuse the previous session's model. Pi model refs take the form `<backend>/<model-id>`, such as `google/gemini-2.5-pro`.

### Codex-Specific Options

`webSearchMode:` controls Codex's built-in web-search tool: `disabled` (the default), `cached` or `live`. It is not a network switch; Codex nodes always run with network access, so `disabled` stops Codex from searching, not from reaching the network. It is workflow level only, and on a node that resolves to another provider it warns and does nothing.

Workflow-level `modelReasoningEffort:` has been removed: a workflow that sets it fails to load with an error pointing at `effort:`. `assistants.codex.modelReasoningEffort` in `.archon/config.yaml` is a different setting and stays.

### Web Execution Mode

A workflow started from the Web UI runs in the background in a worker conversation, and its output appears in the run view. A run that pauses at a `wait: attention` node pauses durably however it was started. The console's [Needs you](/guides/workflow-triggers/#find-runs-needing-your-input) page lists readable runs, and the CLI answers them by run id. If stored run data is unreadable, the console shows a repair advisory instead of answer controls; browser and chat notices are not sent. Operator logs provide safe run IDs for repair, as described in the linked guide. The same holds for a CLI start (`archon workflow run`, with or without `--no-follow`) and a trigger start.

### Provider Validation

A provider that is not installed does not stop a workflow from loading, whether the workflow-level or node `provider:` names it directly or a tier or alias reaches it. `archon validate workflows` reports it as a warning on each AI node that would run on it, with the hint to install it or point the node at an installed provider. When any node would run on it, a run or dry run refuses before any node starts:

```
Unknown provider: 'claud'. Available: claude, codex, pi
```

The list shows the providers registered on your install. A `provider:` that no node runs on does not stop a run: a workflow-level one on a workflow with no AI node, or one a node's tier or alias resolves to another provider (that case is reported as a provider conflict). Tier and alias model refs are resolved during validation, so malformed `tiers:` or `aliases:` config, unknown aliases and missing tier presets fail before execution. Literal model strings are not checked by Archon; the provider's API accepts or rejects them at request time.

### Resource Validation (CLI)

`archon validate workflows <name>` also checks that every referenced command file, MCP config file and skill directory exists. Bundled and global workflows also reject a bare `@custom` model alias, because it isn't portable across projects; a preference list that ends in a tier or model id is. Use `--json` for machine-readable output.

### Unknown Keys Are Reported, Not Rejected

A key Archon does not recognise is dropped, and the workflow still loads and runs. Archon reports every dropped key as a warning naming the key, where it was found and, when it can tell, what to write instead:

```text
WARNING [parse_warning] Node 'plan': unknown key 'contxt' will be ignored.
```

A key that belongs to a different node type is a load error naming the node, the key and the node types that support it, because the node would silently not do what the key says. That covers `runtime:` and `deps:` off a `script:` node; `timeout:` off `bash:`, `script:`, `loop:` and `loop_group:`; `on_timeout:` off `bash:` and `script:`; `with:` off `command:`, `script:`, `include:` and `workflow:`; `input:` and `isolation:` off `workflow:`; and `fan_out:` off `workflow:` and `include:`. A loop setting such as `until_bash:` or `max_iterations:` at the top level of a node, instead of inside `loop:` or `loop_group:`, is a load error too.

`approval:` on a node, and `interactive:` on a node, a `loop:`, a `loop_group:` or the workflow, fail to load wherever they appear: the old approval gate and interactive loops were removed in 0.20. The error names the replacement, a `wait: { attention: <message>, form: approval }` node (at the end of a `loop_group` body for a loop), plus a `cancel:` node with `when: "$<id>.output.decision == 'reject'"` where a reject should end the run. See [The removed approval gate](/guides/approval-nodes/#the-removed-approval-gate).

An AI field on a node that runs no AI, such as `model:` on a `bash:` node, only warns.

The check covers the workflow root, every node, the nested config blocks (`wait:`, `retry:`, `loop:`, `loop_group:`, `pi:`, each `agents:` entry, `worktree:`, `container:`) and every node in a `loop_group` body. Three blocks are exempt: `output_format:` is free-form JSON Schema, `sandbox:` passes every key it does not list, including those inside `network:` and `filesystem:`, to Claude unchanged, and `hooks:` already rejects an unknown key as an error.

Dropped-key warnings appear in `archon validate workflows`, inline in `archon workflow list` (`parseWarnings` in `--json`), on stderr before `archon workflow dry-run` traces, in chat `/workflow list`, and as a marker in the console's workflow picker. Every run that starts also records them as a `workflow_parse_warnings` event, which `archon workflow get <run-id> --verbose` shows. Chat and the console post them to the conversation at run start on a best-effort basis.

A warning belongs to the file that declared the key. If workflow A includes workflow B and B has an unknown key, running A reports nothing; run `archon validate workflows <block-name>` on the included block.

## Deprecating a Workflow

A workflow that is being replaced stays runnable during a deprecation window and declares it:

```yaml
deprecated:
  message: Switch to acme/review instead.
```

The field never changes execution. Every run start announces, on each surface the run reports to and in the run's event trace, that the workflow will be removed in an upcoming release. The notice carries the message and both ways out: switch to the replacement, or copy the workflow file into your project `.archon/workflows/` or global `~/.archon/workflows/` to keep using it. A copy without the field has no notice.

## Variable Substitution

Prompts, command files, `bash:` bodies and `script:` bodies can use workflow variables such as `$ARGUMENTS` (the run's message), `$ARTIFACTS_DIR`, `$WORKFLOW_ID`, `$BASE_BRANCH` and `$STATE_DIR`, and node output references such as `$nodeId.output.field`. The [Variable Reference](/reference/variables/) lists every variable and the substitution order. An attention wait's answer is `$<wait-id>.output.text`, read as `$LOOP_PREV.<wait-id>.output.text` in the next loop iteration.

## Testing a workflow

Check a workflow before it spends anything:

- `archon validate workflows <name>` loads it the way a run would and checks its references.
- `archon workflow dry-run <name> --stubs <file>` walks the graph with outputs you supply, without creating a run or calling a provider. `--stubs-init <file>` writes a stub scaffold. See [`workflow dry-run`](/reference/cli/#workflow-dry-run-name).
- `archon workflow test <name>` replays the fixtures in the workflow's `fixtures/` folder and checks each declared outcome.

For multi-round routes, `fixture.iteration-stubs` supplies a nonempty sequence per node, indexed by local loop iteration with the last entry repeating. Ordinary array outputs remain literal. Only fixture `exec-code: true` (or `archon workflow dry-run --exec-code`) executes declared `until_bash` probes; false or omission preserves assumed first-iteration completion. See [Dry-run loop fixtures](/guides/loop-nodes/#dry-run-loop-fixtures) and the [fixture execution modes](/reference/cli/#workflow-test).

[Build your first workflow](/getting-started/first-workflow/) walks through all three. After a run, `archon workflow get <run-id>`, `archon workflow logs <run-id>` and `archon workflow artifacts <run-id>` show what each node did and wrote.

