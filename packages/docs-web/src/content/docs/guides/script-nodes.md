---
title: Script Nodes
description: Run TypeScript, JavaScript, or Python code as a DAG node without invoking an AI agent.
category: guides
area: workflows
audience: [user]
status: current
sidebar:
  order: 5
---

DAG workflow nodes support a `script` field that runs a TypeScript, JavaScript,
or Python snippet as part of the workflow. No AI agent is invoked — the script
runs via the `bun` or `uv` runtime, `stdout` is captured as the node's output,
and the result is available downstream as `$nodeId.output`.

Use script nodes for deterministic work that needs a real programming language:
parsing JSON, transforming data between upstream AI nodes, calling HTTP APIs
with typed clients, or computing values that a shell one-liner would mangle.
If a plain shell command is enough, use a [`bash:` node](/reference/workflow-language/#node-fields)
instead.

## Quick Start

### Inline TypeScript (bun)

```yaml
nodes:
  - id: parse
    script: |
      const data = { count: 42, label: "ok" };
      console.log(JSON.stringify(data));
    runtime: bun
```

### Inline Python (uv)

```yaml
nodes:
  - id: compute
    script: |
      import json, statistics
      values = [1, 2, 3, 4, 5]
      print(json.dumps({ "mean": statistics.mean(values) }))
    runtime: uv
```

### Named script from `.archon/scripts/`

```yaml
nodes:
  - id: fetch-pages
    script: fetch-github-pages   # resolves .archon/scripts/fetch-github-pages.ts
    runtime: bun
    timeout: 60000
```

The file `.archon/scripts/fetch-github-pages.ts` is loaded and executed with
`bun --no-env-file run <path>` (a compiled Archon runs it on its own Bun, with no `bun` on PATH).

On a compiled Archon, a bun step differs from one run by `bun` in these ways:

- `process.execPath` is the Archon executable, so `child_process.fork()` and
  `spawn(process.execPath, …)` start Archon, not Bun. Spawn `bun` by name if the
  script needs a Bun child process; that needs `bun` on PATH.
- The project's `bunfig.toml` is not loaded.
- `process.env.NODE_ENV` reads `"development"` when the variable is unset or empty, because
  Bun's compile writes that default into the direct read; a value that is set reads as set.
  `Bun.env.NODE_ENV` and child processes see the real environment, so read
  `Bun.env.NODE_ENV` when the script must tell unset from development.
- An inline script cannot use `module` or `exports`. `require` works, and a named
  CommonJS script is unaffected.
- Packages are not auto-installed; see [Dependencies](#dependencies-uv-only).

## How It Works

1. **Substitute variables.** Non-user-controlled [workflow variables](/reference/variables/)
   and upstream output references are substituted into the `script` text before
   execution. User-controlled workflow variables like `$ARGUMENTS` and
   `$USER_MESSAGE` are not substituted into a `script:` body: they arrive as
   environment variables instead (`process.env.ARGUMENTS`, `process.env.USER_MESSAGE`
   in bun; `os.environ['ARGUMENTS']`, `os.environ['USER_MESSAGE']` in uv/python), so
   these workflow-variable values stay out of script source — see
   [Environment and Isolation](#environment-and-isolation). Upstream output
   references are still substituted as raw text into script source and may
   contain user-influenced content.
2. **Detect inline vs named.** If the `script` value contains a newline or any
   shell metacharacter (see [Inline vs Named Scripts](#inline-vs-named-scripts)
   below), it's treated as inline code. Otherwise it's treated as a named-script
   reference.
3. **Dispatch.**
   - A compiled Archon runs both `bun` forms on its own Bun instead of spawning `bun`.
   - `runtime: bun` + inline → `bun --no-env-file --preload=<file> -` (code on stdin)
   - `runtime: bun` + named  → `bun --no-env-file run --preload=<file> <path>`
   - `runtime: uv` + inline  → `uv run --no-project --isolated --project <run dir> [--with dep ...] python -c '<code>'`
   - `runtime: uv` + named   → `uv run --no-project --isolated --project <run dir> [--with dep ...] <path>`

   The preload file provides the `archon:script` module. `<run dir>` is an empty
   directory Archon keeps in the run's artifact directory; see
   [Dependencies](#dependencies-uv-only) for why.
4. **Capture.** `stdout` (with the trailing newline stripped) becomes
   `$nodeId.output`. On a successful run, the last 2,000 characters of
   `stderr` are logged as a warning and posted to the conversation, but stderr
   does **not** fail the node. A non-zero exit
   code fails the node; on failure, tails of both streams are surfaced in the
   error message (`Script node 'X' failed [exit N] running 'bun': [stderr] ... [stdout] ...`,
   naming the executable the host ran),
   sharing a ~2 KB diagnostic budget — stderr keeps priority, stdout gets the
   remainder, and a label prefixes each stream only when both are populated.
   With stderr empty, the stdout tail becomes the diagnostic. The script body
   is never echoed back to users. A timeout also fails by default. Set
   `on_timeout: skip` when the result is optional and downstream nodes handle
   its absence with an `if_skipped` binding.
5. **Retain.** Regardless of outcome, capped and credential-redacted tails of
   both streams are written to the run transcript as an `exec_output` row — see
   [Retained subprocess evidence](/reference/workflow-language#retained-subprocess-evidence).
   That retention is evidence only; it never caps `$nodeId.output`.

## YAML Schema

```yaml
- id: node-name
  script: <inline code OR named identifier>   # required, non-empty
  runtime: bun | uv                            # required
  deps: ["httpx", "pydantic>=2"]               # optional, uv-only (see below)
  timeout: 60000                               # optional ms; no timeout when omitted
  on_timeout: skip                             # optional; default is to fail
  depends_on: [upstream]                       # optional
  when: "$upstream.output != '[]'"             # optional (upstream is a bash/script node;
                                               #  an AI producer needs output_format + a field)
  output_format:                               # optional JSON Schema; makes stdout a contract
    type: object
    properties:
      severity: { type: string }
    required: [severity]
  trigger_rule: all_success                    # optional (default)
  retry:                                       # optional; same shape as bash/AI nodes
    max_attempts: 3
    on_error: all                              # a script exit is retried only under `all`;
                                               #  `transient` retries only a timeout
```

### Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `script` | string | Yes | Inline code, or a named script in the owning workflow's `scripts/` directory or the pack's `.shared/scripts/` (packaged workflows) or shared script directories (legacy workflows) |
| `runtime` | `'bun'` \| `'uv'` | Yes | Which runtime executes the script. Must match the file extension for named scripts |
| `deps` | string[] | No | Python dependencies to install for this run. **uv only** — ignored with a warning for `bun` |
| `timeout` | number (ms) | No | Milliseconds before Archon sends `SIGTERM` to the node. Omitted: no timeout, the node runs until it exits |
| `on_timeout` | `'skip'` | No | Complete the node as skipped after a timeout. The default is failed. The persisted skip cause is `timeout`. See [Bash and script node timeouts](/reference/workflow-language/#bash-and-script-node-timeouts) for what a timeout ends |
| `output_format` | object | No | JSON Schema the node's stdout must satisfy. See [Declaring a result contract](#declaring-a-result-contract) |

Standard DAG fields (`id`, `depends_on`, `when`, `trigger_rule`, `retry`) all
work, and so does `output_format` — see
[Declaring a result contract](#declaring-a-result-contract). AI-specific fields
(`model`, `provider`, `context`, `allowed_tools`, `denied_tools`, `hooks`,
`mcp`, `skills`, `agents`, `effort`, `maxBudgetUsd`, `systemPrompt`,
`fallbackModel`, `betas`, `sandbox`) are accepted by the parser but emit a
loader warning and are ignored at runtime — no AI is invoked. `idle_timeout` is also accepted but ignored: script nodes
run as one-shot subprocesses, so use `timeout` instead.

## Inline vs Named Scripts

The executor decides mode from the `script` string itself. A value is treated
as **inline code** if it contains a newline or any shell metacharacter; otherwise
it's a **named script** lookup.

- **Metacharacters that trigger inline mode:** space, `;` `(` `)` `{` `}` `&`
  `|` `<` `>` `$` `` ` `` `"` `'`
- **Inline examples:** `"const x = 1; console.log(x)"`, multi-line blocks, any
  snippet with a space
- **Named examples:** `fetch-pages`, `analyze_metrics`, `triage-fmt` — bare
  identifiers with no whitespace or shell syntax

If you want an inline snippet that happens to be syntactically a single
identifier, add a trailing comment or newline to force inline mode.

### Named Script Resolution

Named scripts use one of two resolution modes:

- **Packaged workflow:** resolve from the owning workflow's `scripts/` directory, then from the pack's shared scripts in `<pack>/.shared/scripts/`. The workflow's own script wins. Bundled package scripts use the same rule and are embedded for binary distribution.
- **Legacy workflow:** resolve shared scripts from `<repoRoot>/.archon/scripts/`, then `~/.archon/scripts/`.

Workflow-local lookup is scoped to the workflow that declared the node, including through `include:` expansion. Authors still write only the bare name (`script: publish`); the ownership key is internal. A lookup never leaves the pack: a name in neither place fails the workflow at load time, and the error names both directories.

Packaged scripts can import modules from their pack's `.shared/` directory. Keep package dependencies out of that tree: packaged scripts must not depend on the target project's `package.json`, `node_modules`, or `tsconfig.json`. Python dependencies can still be declared with `deps:`. Imports across packs and npm dependencies are outside the packaged-module contract.

### Share code within a pack

Put reusable `.ts`, `.js`, or `.py` modules under `<pack>/.shared/`. Module subdirectories are supported. Use regular files; the binary generator rejects symlinks under `.shared`. `.shared` is reserved for modules, `.md` documents, the pack's [`metric-views.json`](/guides/metrics/#overview-cards-a-pack-declares) and [`item-metrics.json`](/guides/metrics/#item-metrics-a-pack-declares), and its [shared scripts](#share-a-script-between-workflows-of-a-pack): its files are not workflows, and only those under `.shared/scripts/` are named script targets. Documents ship with the pack in every build, beside the modules. Any node reads one through `$PACK_DIR`, the pack's directory in the run's source: a prompt or command file names `$PACK_DIR/.shared/policy/triage.md`, and a `bash:` or `script:` node also gets `PACK_DIR` in its environment. See [`$PACK_DIR`](/reference/variables/#pack_dir-the-workflows-own-pack). A packaged workflow that names an unavailable script, including a shared module, fails at load time.

```text
my-pack/
├── .shared/
│   ├── result.ts
│   └── result.py
├── release/
│   ├── release.yaml
│   └── scripts/
│       └── publish.ts
└── inspect/
    ├── inspect.yaml
    └── scripts/
        └── report.py
```

For Bun, import from the script's location:

```typescript
// release/scripts/publish.ts
import { summary } from '../../.shared/result.ts';
console.log(summary);
```

### Share a script between workflows of a pack

When several workflows of a pack run the same script, put one copy in `<pack>/.shared/scripts/`. A `script:` node of any workflow in the pack that names it finds it there, unless the workflow has a script of that name in its own `scripts/`, which wins. As in a workflow's `scripts/`, a script sits directly in the directory or one folder below it, and its name is the file name without the extension.

```text
my-pack/
├── .shared/
│   ├── result.ts
│   └── scripts/
│       └── preflight.ts        # script: preflight, from release and inspect
├── release/
│   └── release.yaml
└── inspect/
    ├── inspect.yaml
    └── scripts/
        └── preflight.ts        # inspect runs its own
```

A shared script imports the pack's modules from one level up (`import { summary } from '../result.ts';`).

Python scripts run as files, so package-relative syntax such as `from ...shared` does not apply. Add the pack's shared directory using Python's standard library:

```python
# inspect/scripts/report.py
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / ".shared"))
from result import summary

print(summary)
```

Archon preserves these relative paths in project and global source trees, bundled binaries, and frozen captures. A binary caches each pack's scripts and modules as one unit; changing a shared module creates a new unit. Authored scripts remain the only entry points, so workflow nodes still use names such as `script: publish`.

Keep output under the supplied `ARTIFACTS_DIR` or `STATE_DIR`, never beside a script. Archon stores a run's frozen source read-only, and runs with the same source share it, so a script that writes beside itself fails at that write with a permission error naming the path. Bun module loading does not add files beside these sources, and Archon disables Python bytecode caching in both workflow execution and executable fixtures. The read-only source does not stop a write when Archon runs as root on Linux or macOS, which ignores permission bits, or a new file on Windows; there Archon refuses any later run whose frozen source changed.

### The script API

A Bun script imports what it needs from the host by name:

```typescript
import { emit, forge, input, refuse, state } from 'archon:script';

const number = Number(input('pr-number'));
if (!Number.isInteger(number)) {
  refuse('pr-number is not a number');
} else {
  const ref = { repo: { host: 'github.com', path: 'owner/repository' }, number };
  const view = forge('pr.view', { selector: { kind: 'number', ref } });
  emit({ draft: view?.pr.is_draft ?? null });
}
```

Archon provides the `archon:script` module to every `runtime: bun` script: named scripts, inline bodies, the modules they import, and scripts executed by a dry run or a fixture with `exec-code`. A pack carries no file for it and needs no `node_modules`. The module is a thin wrapper over what every runtime already has (the `INPUTS_*` and engine environment variables, JSON on stdout, exit codes, and the CLI named by `ARCHON_CLI_COMMAND`), so a Python script, or a Bun script that prefers to, uses those directly. A script that does not import the module runs as it always has. A process your script starts is not given the module.

| Export | What it does |
| --- | --- |
| `input(name)` | A `with:` binding or workflow input by its declared name, as text, whole even when it is too large for the environment. Empty when nothing bound it |
| `runId()`, `artifactsDir()`, `packDir()` | The run's id, its artifact directory, and the directory of the pack the workflow belongs to. Each throws when the engine did not set it, as `packDir()` does outside a pack |
| `emit(value)` | Writes the node's result: one JSON document on stdout |
| `refuse(reason)` | Fails the node: the reason on stderr and exit code 1. Return after calling it |
| `forge(op, request)` | Runs one [forge operation](/reference/forge/) and returns its typed result |
| `state.get`, `put`, `patch`, `delete`, `list`, `listValues`, `claim` | Reads and writes the project's [state documents](/reference/cli/#state) as this run and node |
| `outcomes()` | The engine's listing of what each node of the run has recorded (`$NODE_OUTCOMES_FILE`) |
| `trigger.fire({ rule }, inputs, options)` | Fires a rule of this node's pack by name (`archon trigger fire`) and returns the admission its request got |
| `notice(text, labels)` | Tells whoever watches attention with `--notices` what the run did (`archon workflow notice`). The run does not pause |
| `item()` | The [item](/reference/cli/#items) the run belongs to (`archon workflow runs --item-of`): its runs, open questions, and answers with rulings, oldest first, and its links; `null` when the run is on no item. Each run's `pack` names its pack's `key` and its workflow's `name:` within the pack; `pack.workflow` is the same whether the pack is in the project or installed. See [Reading the item a run belongs to](/reference/workflow-language/#reading-the-item-a-run-belongs-to) |
| `repository()` | The repository the run acts on, the one its `forge(...)` calls are for: `{ host, path }` as the forge plugin names it, or `null` when the project has no forge. See [The run's repository](#the-runs-repository) |
| `items(query?)` | The items of the run's project with a run started in a window (`archon workflow items`), each read as `item()` reads one but for what it spent, a page at a time: `{ window, items, next }`; pass `next` as `after` for the following page. See [Reading a project's items over a window](/reference/workflow-language/#reading-a-projects-items-over-a-window) |
| `runResult(id)` | Another run of the run's project by its full id (`archon workflow result`): its `status`, `outcome`, `cancelledByNode` (the `cancel:` node that ended it and why, or `null`), and `result`, the value its `returns:` node gave or why it has none. See [Reading another run's result](/reference/workflow-language/#reading-another-runs-result) |
| `linkItem({ kind, to })`, `linkItem({ kind, from })` | Records a link (`archon link record`) from the run's own item to `to`, or to it from `from` |
| `recordMerge({ change, at, commit? })` | Records that the run's own item's change merged (`archon item merge-record`) |
| `recordLanding(branch)` | Records the branch the run's own item's change lands on (`archon landing record`) |
| `recordChange(change)` | Records the change proposed for the run's own item, such as its pull request URL (`archon item change-record`); a run's end on the item then records its merge however it was merged |
| `recordTitle(title)` | Sets what the run's own item is called (`archon item title-set`); setting it again replaces it |

Write `input('<name>')` with a string literal. Archon checks at load that every input a script reads is provided, and it reads `input('pr-number')` in the node's own script the way it reads `process.env.INPUTS_PR_NUMBER`. A computed name, or a read inside an imported module, is not checked.

`input()` reads the file the engine lists for the value in `ARCHON_ENV_FILES`, so it gets every value whole at every size. The `INPUTS_*` environment variable carries the value only while it fits: a value over 128 KiB is too large for a process environment on Linux and is left out, and `process.env.INPUTS_<NAME>` written in the script then fails the node before it starts. See [`ARCHON_ENV_FILES`](/reference/workflow-language/#binding-values-into-command-and-script-nodes).

Do not call `process.exit()`. Bun exits without draining stdout, so a large result written to a pipe arrives cut short and reads as a complete one. `refuse` sets the exit code instead; let the script end.

**Forge errors.** `forge` throws `ForgeError` when the host answers with a failure. `kind` is the typed reason, and `mutation` is set for a write: `mutation.outcome` says whether it was refused, applied but unverified, or left with an unknown outcome. Never retry a write past an unknown outcome. `retryAt` is when a `rate_limited` limit ends, when the forge reported it. The message ends with the operator's next step when the host gives one, as it does for a missing credential.

**Forge rate limits.** In a script or bash node, the host waits out a call the forge refused as `rate_limited` without applying anything (a read, or a write whose outcome is `refused`) and sends it once more, so `forge()` and `archon forge` can block for up to 65 minutes. A node `timeout` shorter than that ends the wait with the node. On POSIX, `archon forge` then records the refusal as the call's answer, without sending it again, and the run's notice says so; on Windows the node's process tree is force-stopped, and the run keeps only the refused attempt and the wait notice. A `ForgeError` with kind `rate_limited` means the limit outlasted that wait, the resend was refused too, or a signal ended the wait. While it waits, the run's latest [notice](/reference/cli/#workflow-notice) says so and until when. See [Temporary failures and read retries](/reference/forge/#temporary-failures-and-read-retries).

```typescript
import { ForgeError, forge } from 'archon:script';

try {
  forge('pr.ready', { ref });
} catch (error) {
  if (error instanceof ForgeError && error.mutation?.outcome === 'outcome_unknown') {
    console.error(error.message); // report it, do not retry it
  }
  throw error;
}
```

Every function that calls the host throws `HostCommandError` when the CLI gives no answer at all; after a write, treat it as possibly applied. The host validates each forge request and result against the forge contract, so the module does not validate them again. To refuse early when a host has no plugin, lacks an operation or has no credential, call `forge('check', { host, operations })` in the workflow's first node; see [Check forge access before a run spends](/reference/forge/#check-forge-access-before-a-run-spends).

**State writes.** `state.put`, `patch` and `delete` return `{ ok: true, revision }`, or `{ ok: false, conflict }` when the store refused the write: `revision_moved`, `lease_held` or `lease_not_held`. Their options are `ifRevision`, `lease: 'take' | 'release'` and `held`, which are the CLI's `--if-revision`, `--lease`, `--release-lease` and `--held`. `state.claim(candidates)` returns `{ claimed, skipped }`; `claimed` is null when nothing could be taken.

**Firing a rule.** `trigger.fire({ rule: 'follow-up' }, inputs, { deliveryId, item, priority })` runs [`archon trigger fire`](/reference/cli/#trigger) with the same refusals. The rule is a binding id in the pack's own `.pack/pack.yaml`, so the script needs no file name:

```ts
import { trigger } from 'archon:script';

trigger.fire({ rule: 'follow-up' }, { number: 42 }, { deliveryId: 'follow-up-42' });
```

It means the rule of the pack this node's workflow is in, registered for this run's project; an included block's node means its own pack. An installed pack's script uses the same short name. `{ rule: '<pack>/<rule>' }` names a rule of another pack. The rule must be [registered](/guides/workflow-triggers/#fire-a-packs-rule-by-name); when none matches, or several do, the call throws and the message names the files found. For a binding file no pack wrote, pass its path instead: `trigger.fire('/srv/archon/refresh.json')`.

`priority: true` gives the item of the start priority (`--priority`), and is refused when the start is on no item. `item: '<key>'` puts the started run on that [item](/reference/cli/#items) in the run's own project (`--item`); `item: null` starts it on no item (`--no-item`). Leave `item` out and a fire from a run on an item inherits that item, which is refused when the binding starts its run in another project; the call then throws `HostCommandError` with the CLI's message.

**Notices.** `notice('Merged pull request 7', { kind: 'merged', pr: '7' })` records one line about what the run did; a reader of `archon workflow attention --watch --notices` sees it, and `--notices --since 24h` lists it later. Call it when something real happened, not on a pass that found nothing to do. The text is one line of at most 300 characters and a run may emit 50; past a bound the call throws `HostCommandError`, so catch it where a refused notice must not fail the node. See [Notices](/getting-started/operate/#notices-what-the-work-did).

**Recording on the item.** `linkItem`, `recordMerge`, `recordLanding`, `recordChange` and `recordTitle` read the item with `item()` and run [`archon link record`](/reference/cli/#link), [`item merge-record`](/reference/cli/#item-merge-record), [`landing record`](/reference/cli/#landing), [`item change-record`](/reference/cli/#item-change-record) and [`item title-set`](/reference/cli/#item) with that item's project key and key. So they write only on the item `item()` returns: the run's own item, or its root run's for a `workflow:` child, in that item's project whatever directory the script is in. A link goes from that item (`to:`) or to it (`from:`) and the other end is an item of the same project; a script cannot name another item to write on. They return what the command's `--json` form prints: `ItemLink & { created }`, `ItemMergeRecorded` (`{ merge, recorded }`), `ItemLanding` (the output's `landing`), `ItemChange` and, for `recordTitle`, the item (`{ id, projectKey, key, title }`). Recording a merge on an item that already carries one keeps the first and returns `recorded: false`; recording a landing or a change again replaces it. A refusal throws `ItemWriteError`, a `HostCommandError` whose `reason` is the operation's refusal code, such as `self_link`, `input_invalid` or `not_permitted`; on a run that is on no item it is `no_item`, and nothing is written.

**Types in an editor.** `archon script types --out archon-script.d.ts` writes the module's declaration: every export above, and the request and result type of every forge operation. Include that file in the `tsconfig.json` that covers your scripts, and a wrong operation name, request field or result field is a compile error. The file describes the Archon that wrote it, so write it again after an upgrade; `--check` exits 1 when it is stale.

**Outside a run.** Plain `bun` cannot resolve `archon:script`; only a run provides it. `archon script preload --out test/archon-script.preload.ts` writes the file a run uses, and then `bun --preload ./test/archon-script.preload.ts scripts/triage.ts` runs the script, and `bun test --preload ./test/archon-script.preload.ts` (or `preload` under `[test]` in `bunfig.toml`) lets a pack's tests import its scripts in-process.

The preload only makes the module resolve. A script still reads its inputs from the environment and reaches the host through the CLI named by `ARCHON_CLI_COMMAND`, so a test sets those itself, and a stand-in CLI it names there keeps working. The file belongs to the Archon that wrote it: write it again after an upgrade, and `--check` exits 1 when it is stale.

**Where it sits.** The script API is the author-facing entry of Archon's SDK family: what code running inside a workflow calls. It has no dependencies and speaks only the CLI wire. The host-facing entry, for a program that embeds the engine to define, run, govern and query workflows, is separate and is not part of this module. Every export of `archon:script` is public contract; the declaration `archon script types` writes is the complete list.

**Container runs.** A script in a [container execution](/guides/container-isolation/) imports the module the same way, and `input`, `emit`, `refuse`, `outcomes` and the accessors work. A container run does not receive `ARCHON_CLI_COMMAND`, so `forge`, `state`, `trigger.fire`, `notice`, `item`, `linkItem`, `recordMerge`, `recordLanding` and `recordChange` throw `HostCommandError` there, and so does `repository`, which a container run is not given.

#### The run's repository

`repository()` answers from the run, never from the checkout's git remotes. When the pack declares [`forge.repository`](/reference/workflow-language/#pack-forge-needs) and the run sets both of those inputs, it is the repository they name. Otherwise it is the project's registered repository URL, resolved through `forge('resolve')`, and `null` when the project has none or no forge plugin claims it. It answers on a run with no item too. Pass the result unchanged as a later forge request's `repo`. A container run cannot call it; it throws `HostCommandError`, as `item()` does. A script in another language reads the `ARCHON_RUN_REPOSITORY` environment variable, a JSON `RunRepositorySource`: `{"repo":{"host":…,"path":…}}`, `{"remote":"<url>"}` or `null`, and empty in a container run. A `remote` is the registered URL without any credentials it was registered with; `archon forge resolve` turns it into a repository.

### Frozen source integrity

When a run uses captured source, Archon rechecks the full capture against the run's pinned digest and source-resolution settings before each named-script attempt, including retries, and before lookup or subprocess dispatch. Any change to the capture refuses the node before it starts. Inline scripts are already held in the workflow definition and do not read the capture at execution time.

This is checkpoint detection, not sealing or sandboxing. A process running as the Archon user can change source after the check, and a parallel node that already started is not cancelled.

Each shared scripts directory is walked one subfolder deep (e.g. `.archon/scripts/triage/foo.ts`
resolves as `foo`). Deeper nesting is ignored. On a same-name collision the
repo-local entry wins silently — see [Global Workflows](/guides/global-workflows/)
for the shared precedence rules.

### Extension ↔ Runtime Mapping

Named scripts derive their runtime from the file extension:

| Extension | Runtime |
|-----------|---------|
| `.ts`, `.js` | `bun` |
| `.py` | `uv` |

The `runtime:` declared on the node **must match the file's extension**. A
workflow with `runtime: uv` pointing at a `.ts` file, or the reverse, fails to
load, and `archon validate` reports the same error, naming the node, the file and
both runtimes. A `script:` name that comes from a substitution, such as
`$pick.output`, cannot be checked at load: it is only known when the node runs,
so that node fails with the same error then, and a dry run fails it too, even when
the node is stubbed. An agent tool declares no runtime; its file's extension decides
how it runs. For
inline scripts, you can use any language that the chosen runtime supports.

## Offer a script to an agent as a tool

A `script:` node runs at a fixed point in the graph. When the agent should decide whether and when to run a script, declare the script as a tool on the agent's node instead:

```yaml
nodes:
  - id: inspect
    prompt: Look up the checks of pull request $ARGUMENTS and say whether they are green.
    tools:
      lookup_checks:
        description: Get the check status of a pull request
        script: lookup-checks
        input_schema: { type: object, properties: { pr: { type: integer } }, required: [pr] }
        output_schema: { type: object, properties: { green: { type: boolean } }, required: [green] }
```

The script reads the call's arguments as JSON from stdin and prints its result as JSON:

```ts
// .archon/scripts/lookup-checks.ts
const { pr } = JSON.parse(await Bun.stdin.text());
const checks = await Bun.$`gh pr checks ${pr} --json state`.json();
console.log(JSON.stringify({ green: checks.every(check => check.state === 'SUCCESS') }));
```

Write a tool so it is safe to rerun: a retried attempt starts the node over and the agent calls it again. Tools that write are not supported yet. [Script tools](/reference/workflow-language/#script-tools) has the fields, what the agent sees when a call fails, and the event each call records.

## Dependencies (uv only)

`deps` is a pass-through to `uv run --with <dep>`, which installs packages into
a per-run ephemeral environment:

```yaml
- id: scrape
  script: |
    import httpx
    r = httpx.get("https://api.github.com/repos/anthropics/anthropic-cookbook")
    print(r.text)
  runtime: uv
  deps: ["httpx>=0.27"]
```

- **Version pinning** — any PEP 508 specifier works (`pkg==1.2.3`, `pkg>=2,<3`).
- **Bun ignores `deps`** — on a source or container run, Bun auto-installs
  imported packages on first run, so the validator emits a warning if you set
  `deps` with `runtime: bun`. Remove the field, or switch to `uv` if you need
  explicit dependency management. A compiled Archon runs bun steps on its own
  Bun, which cannot auto-install: a package a script imports must be installed
  in the project's `node_modules`.
- **No persistent environment** — each run is isolated; there is no `requirements.txt`
  or lockfile to maintain.
- **The target repository's uv project does not apply** — a uv node runs outside
  any `pyproject.toml` in the checkout. It writes no `.venv` or `uv.lock` into the
  checkout, and ignores the repository's project dependencies, its `[tool.uv]` or
  `uv.toml` settings, its `.python-version`, and packages installed in an existing
  `.venv`. On a host run, your own uv config (for example `~/.config/uv/uv.toml`)
  still applies. A [container run](/guides/container-isolation/) does not see the
  host's uv config or environment, so an index or setting its `deps` need must
  come from the image. The script still runs with the checkout as its working
  directory.

## Output and Data Flow

`stdout` (trimmed of its trailing newline) becomes `$nodeId.output`. Print JSON
if you want downstream nodes to access structured fields with
`$nodeId.output.field` — the workflow engine tries to parse the output as JSON
for field access in `when:` conditions and prompt substitution.

Declare `output_format` when you want that JSON to be a contract rather than a
convention — see [Declaring a result contract](#declaring-a-result-contract).

```yaml
- id: classify
  script: |
    const input = process.argv.slice(2).join(' ');
    const severity = input.includes('crash') ? 'high' : 'low';
    console.log(JSON.stringify({ severity, length: input.length }));
  runtime: bun

- id: investigate
  command: investigate-bug
  depends_on: [classify]
  when: "$classify.output.severity == 'high'"
```

### Declaring a result contract

Without `output_format`, `$classify.output.severity` above works by convention:
the engine parses the text and hopes the key is there. Declare `output_format`
and the same result becomes a contract the node owns.

```yaml
- id: classify
  script: |
    const input = process.env.ARGUMENTS ?? '';
    console.log(JSON.stringify({
      severity: input.includes('crash') ? 'high' : 'low',
      units: [],
    }));
  runtime: bun
  output_format:
    type: object
    properties:
      severity: { type: string, enum: [low, high] }
      units: { type: array, items: { type: object } }
    required: [severity, units]
```

With a schema declared, the node:

- parses stdout as **one strict JSON document** — no code fences, no prose
  preamble, no repair pass, and no second attempt;
- validates it against the schema, and **fails the node** when it does not
  match, naming the offending JSON path and quoting the start of stdout;
- publishes the canonical JSON document as `$classify.output`, the logical
  value to downstream bindings and `fan_out.items`, and the declared property
  names to `$classify.output.<field>`;
- makes a reference to an **undeclared** field fail the consuming node instead
  of silently resolving to `''`.

That is the same contract an AI node's `output_format` carries, so a script and
an agent are interchangeable as the producer behind a `returns:` node. What that
buys a caller — through an `include:` alias, a `workflow:` sub-run, a fan-out, or
an artifact pointer — is described once in
[Workflow language → Result contracts](/reference/workflow-language/#result-contracts).

A schemaless script is unchanged: stdout stays raw text, trimmed only of its trailing
newline as before.

### Variable Substitution in Scripts

Variables are substituted into the `script` text **as raw strings, without
shell quoting**. In `bash:` nodes, small string `$nodeId.output` values are
single-quoted inline, while spilled values use an unquoted command substitution
that splits words and expands globs when used as a bare argument. For Bash,
[assign the reference, then quote the shell variable](/reference/variables/#shell-quoting-in-bash-vs-script).
In script bodies, treat substituted values as untrusted input and parse them with
language features, not by interpolating into shell syntax.

:::caution[Avoid String.raw with `$nodeId.output`]
The pattern `` String.raw`$nodeId.output` `` looks safe but fails silently when
the substituted value contains a backtick — common in AI-generated markdown,
`output_format` payloads, or any output with inline code spans. The backtick
terminates the template literal early, producing a cryptic `Expected ";"` parse
error at runtime.

**Use direct assignment instead.** JSON is a strict subset of JavaScript
expression syntax, so the substituted value is always a valid JS literal:

```typescript
// Safe — works for any valid JSON, including content with backticks
const data = $fetch-issue.output;

// Fragile — breaks if output contains a backtick
const data = JSON.parse(String.raw`$fetch-issue.output`);  // DON'T
```
:::

For **named scripts**, read workflow variables from the environment
(`process.env.USER_MESSAGE`, `os.environ['USER_MESSAGE']`) and `with:` bindings
from `INPUTS_<UPPER_SNAKE>` environment variables. For a value that can grow past 128 KiB,
read the file `ARCHON_ENV_FILES` lists under its key instead, which works at every size: in
Python, `open(json.loads(os.environ['ARCHON_ENV_FILES'])['INPUTS_PLAN']).read()`. Named scripts receive no stdin
payload. For **inline scripts**, substituted variables are
literally embedded into the code string at execution time.

## Environment and Isolation

:::note[Shell injection prevention]
User-controlled workflow variables like `$USER_MESSAGE` and `$ARGUMENTS` are passed to `bash:` nodes as environment variables (not inline-substituted into the shell command) to prevent shell injection — read an environment-delivered value with `"$ARGUMENTS"`. `script:` nodes receive these values the same way (`process.env.USER_MESSAGE`, `process.env.ARGUMENTS` in bun; `os.environ['USER_MESSAGE']`, `os.environ['ARGUMENTS']` in uv/python). 
:::

Script subprocesses receive `process.env` merged with any codebase-scoped env
vars you've configured by opening **Environment variables** from the project row
in the console project rail, or through the `env:` block in
`.archon/config.yaml`. This is the same injection surface used by Claude, Codex,
and bash nodes.

**Target repo `.env` isolation:** the Bun subprocess is invoked with
`--no-env-file`, so variables in the target repo's `.env` do **not** leak into
the script. Archon-managed env (from `~/.archon/.env` and `<repo>/.archon/.env`)
passes through normally. `uv`-launched Python subprocesses do not auto-load
`.env` at all, and a uv node does not join the target repository's uv project
(see [Dependencies](#dependencies-uv-only)). See [Security Model](/reference/security/#target-repo-env-isolation)
for the full story.

A `.env` or `.env.*` file inside a workflow, command or script directory, or an
installed pack, is never copied into a run's frozen source. Archon logs the path
of each one it leaves out (`workflow.source_capture_env_file_skipped`), never its
contents. A script gets its environment from Archon, not from a file beside it.

## Validation

`archon validate workflows <name>` checks script nodes for:

- **Script file exists** — for named scripts, the basename must exist in the
  owning workflow's `scripts/` directory, the pack's `.shared/scripts/`, or the
  legacy shared search path, with a matching extension for the declared runtime.
  Missing files fail validation, naming the directories that were searched.
- **Runtime available on PATH** — `bun` or `uv` must be found on the PATH a run on
  this host gets: the project's `env:` over Archon's own environment, with a
  relative entry resolved against the run's directory. A compiled Archon (the release
  binary) runs `bun` scripts on its own Bun and needs no `bun` on the PATH; a container
  run uses the image's `bun`. Missing runtimes emit a warning with the official install
  command:
  - `curl -fsSL https://bun.sh/install | bash`
  - `curl -LsSf https://astral.sh/uv/install.sh | sh`
- **`deps` with `runtime: bun`** — warns that `deps` is a no-op under Bun.

The check is the lookup the run makes before it spawns the runtime, so validation
and the run agree. `archon doctor` reports the same thing once per runtime, for
every workflow it discovers.

## Patterns

### Transform AI output before the next node

Use a script node as a deterministic adapter between two AI nodes. The script
parses the upstream classifier's JSON, filters, and forwards a clean payload:

```yaml
- id: classify
  prompt: "Classify: $ARGUMENTS"
  allowed_tools: []
  output_format:
    type: object
    properties:
      items:
        type: array
        items: { type: object }
    required: [items]

- id: filter
  script: |
    const upstream = $classify.output;
    const high = upstream.items.filter(i => i.severity === 'high');
    console.log(JSON.stringify(high));
  runtime: bun
  depends_on: [classify]

- id: triage
  command: triage-high-severity
  depends_on: [filter]
  when: "$filter.output != '[]'"
```

`$classify.output` is substituted as a JSON literal, so the script reads it by
[direct assignment](#variable-substitution-in-scripts).

### Reusable helper in `~/.archon/scripts/`

A helper you want available in every repo — say, a triage summary formatter —
lives at `~/.archon/scripts/triage-fmt.ts`:

```typescript
// ~/.archon/scripts/triage-fmt.ts
const raw = process.argv.slice(2).join(' ') || '{}';
const data = JSON.parse(raw);
const lines = data.issues?.map((i: { id: string; title: string }) =>
  `- [${i.id}] ${i.title}`
).join('\n') ?? '';
console.log(lines || 'no issues');
```

Then reference it by name from any repo's workflow:

```yaml
- id: format
  script: triage-fmt
  runtime: bun
  depends_on: [gather]
```

### Python with scientific dependencies

```yaml
- id: analyze
  script: |
    import json, sys
    import pandas as pd
    data = json.loads(sys.argv[1]) if len(sys.argv) > 1 else []
    df = pd.DataFrame(data)
    print(df.describe().to_json())
  runtime: uv
  deps: ["pandas>=2.0"]
  depends_on: [collect]
```

## What Does NOT Work

- **AI-only features** — `hooks`, `mcp`, `skills`, `allowed_tools`,
  `denied_tools`, `agents`, `model`, `provider`, `effort`,
  `maxBudgetUsd`, `systemPrompt`, `fallbackModel`, `betas`, and `sandbox` are
  all ignored at runtime. The loader emits a warning listing the ignored fields.
  (`output_format` is **not** in that set — a script owns it, see
  [Declaring a result contract](#declaring-a-result-contract).)
- **JSON repair and reasks** — a certified script's stdout must be exactly right
  the first time. There is no fence stripping and no second attempt: stdout that
  does not match the declared schema is a bug in the script.
- **Interactive prompts** — the script runs headlessly and receives no user input.
  A `stdin` read may block rather than immediately see EOF.
- **Runtimes other than `bun` and `uv`** — rejected at parse time.
- **Cancelling mid-execution** — there is no cooperative cancellation signal.
  Cancelling the run ends a running script's process tree instead; see
  [Bash and script node timeouts](/reference/workflow-language/#bash-and-script-node-timeouts)
  for what it reaches. Without a `timeout`, a script that hangs runs until it is
  cancelled.

## See Also

- [Workflow language](/reference/workflow-language/): the full workflow reference
- [Global Workflows, Commands, and Scripts](/guides/global-workflows/) — home-scoped `~/.archon/scripts/`
- [Security Model](/reference/security/#target-repo-env-isolation) — env isolation details
- [Variables Reference](/reference/variables/) — substitution rules
