---
title: Variable Reference
description: Complete reference for all variable substitutions available in Archon commands and workflows.
category: reference
area: workflows
audience: [user]
sidebar:
  order: 5
---

Archon substitutes variables in command files, inline prompts, bash scripts, and `script:` node bodies before execution — except the user-controlled variables, which reach `bash:` and `script:` nodes as environment variables instead. There are two categories of variables: workflow variables (substituted by the workflow engine) and node output references (DAG workflows only).

## Workflow Variables

These variables are substituted by the workflow executor in all node types (`command:`, `prompt:`, `bash:`, `script:`, `loop:`, `loop_group:`, and a `workflow:` node's `input:` field — which behaves like a `prompt:` body, not a bash-escaped one) — except the user-controlled ones in `bash:` and `script:` nodes, which arrive as environment variables instead (see [Shell quoting in `bash:` vs `script:`](#shell-quoting-in-bash-vs-script)).

They are also substituted in a node's **AI-configuration text** — `systemPrompt:` and each entry's `agents.<id>.prompt` / `agents.<id>.description`. These go straight to the provider, so they resolve exactly as a `prompt:` does: workflow variables and `$nodeId.output` refs. A `$nodeId.output` in any of the three that names an unknown node, or one that is [not upstream](#the-producer-must-be-upstream), is a load error, exactly as it is in a prompt.

| Variable | Resolves to | Notes |
|----------|-------------|-------|
| `$ARGUMENTS` | The user's input message that triggered the workflow | Primary way to pass user input to commands |
| `$USER_MESSAGE` | Same as `$ARGUMENTS` | Alias |
| `$WORKFLOW_ID` | Unique ID for the current workflow run | Useful for artifact naming and log correlation |
| `$ARTIFACTS_DIR` | Pre-created external artifacts directory (`~/.archon/workspaces/<owner>/<repo>/artifacts/runs/<id>/`) | Always exists before node execution; stored outside the repo to avoid polluting the working tree. **Container runs (`--container`):** this host directory is bind-mounted read-write at the same absolute path inside the container, so a node writes to `$ARTIFACTS_DIR` the same way on either side of the boundary. **Scratch work** (a checkout to bisect or spike against, a dependency install) has two homes. Scratch only the running node needs goes in `$NODE_SCRATCH_DIR` (next row), which Archon removes when that node ends. Scratch several nodes share goes under `$ARTIFACTS_DIR/.archon/scratch/`; create it with `mkdir -p`. Archon deletes that directory, node scratch inside it included, once the run is completed, failed or cancelled and its nodes have stopped (for a container run, when its container is removed), so a resumed run starts without it. A run whose nodes Archon cannot confirm stopped (its owner ran on another host, or its owner process is still alive) keeps it, and so does a CLI run stopped by a signal until it is abandoned or its conversation is reset; write evidence a later node or the operator reads anywhere else in `$ARTIFACTS_DIR`. At the same release point, Archon also removes [validly tagged cache directories](/reference/archon-directories/#user-level-archon) anywhere beneath `$ARTIFACTS_DIR`: a regular `CACHEDIR.TAG` beginning with `Signature: 8a477f597d28d172789f06886806bc55` makes its entire directory disposable. The artifacts root and untagged evidence outside those subtrees are kept; symlinks are never followed. Removed cache paths and estimated reclaimed bytes are logged per run. Before deleting scratch, Archon removes every git worktree of the run's repository that a node added under it (`git worktree add "$ARTIFACTS_DIR/.archon/scratch/<name>"`), uncommitted changes included, so no registration stays behind; no other worktree is touched. A worktree Git refuses to remove is logged and its files are still deleted, which leaves a registration `git worktree prune` drops. A worktree of another repository keeps its registration until `git worktree prune` there; one added inside a container run goes with the container. |
| `$NODE_SCRATCH_DIR` | Pre-created scratch directory of the running node invocation (`$ARTIFACTS_DIR/.archon/scratch/nodes/<invocation-id>/`) | Exists before the node runs. For a checkout, worktree or dependency install only this node uses (`git worktree add "$NODE_SCRATCH_DIR/wt"`). One directory per invocation: every retry attempt of the node and every iteration of a `loop:` node share it, and each `loop_group` iteration's body nodes get a fresh one. Archon removes it when the invocation completes, fails or is skipped, before dependents and the next `loop_group` iteration start. Before deleting it, Archon removes every git worktree of the run's repository registered under it, by path, uncommitted changes included; no other worktree is touched and `git worktree prune` is not run. A node suspended at a wait or paused `loop_group` keeps its directory, and the resumed invocation receives the same path; when the resumed run instead skips that node (its `when:` or trigger rule now turns it away; a skipped `loop_group` takes its suspended body nodes' directories with it) or replays it as completed, its directory is removed at that point, before its dependents run. A `loop_group` resumed at its body's terminal wait does not run that iteration again: once the settled wait lets it move on, that node's directory is removed before the group's next iteration or its completion. A `loop_group` that ends also removes any body directory a prior pass left in an iteration this pass did not reach. Only invocation directories are removed this way; other entries a workflow puts under `$ARTIFACTS_DIR/.archon/scratch/` stay until the run ends. If a directory on the path to it is a link, the node fails before it runs and Archon removes nothing through the link. A `workflow dry-run --exec-code` simulation removes each node's directory the same way when the node ends. A node interrupted by a cancel or a stopping run keeps it until the run's scratch is released. In a container run the node registered its worktrees in the container's git, so they are removed through that git, by the same paths, before the files are deleted. A failed removal is logged (`node_scratch.remove_failed`) and does not fail the node; run-end release removes what is left. Do not hand the path to a later node; use run-wide scratch for that. Also delivered to `bash:`/`script:` as the `NODE_SCRATCH_DIR` environment variable. |
| `$TYPED_ARTIFACTS_FILE` | Absolute path to the current typed-artifact listing (JSON, inside `$ARTIFACTS_DIR`) | A read-only observation grouped by exact case-sensitive `output_type`. Each agent attempt and each `loop` iteration attempt receives a fresh listing before it starts, including transient retries. Structured-output reasks reuse their attempt's listing. `bash:` and `script:` nodes receive one before execution. Each `until_bash` check receives a separate listing after the plain loop's agent work or the loop group's body. Also delivered to `bash:`/`script:` as the `TYPED_ARTIFACTS_FILE` environment variable. Referencing it in a context with no listing throws rather than substituting an empty string, except in dry-run preview/body contexts without listings, which substitute an empty string. Executed dry-run `until_bash` probes receive fresh disposable listing files when their outputs are authored or executed; generated data makes observation paths unavailable (see [fixture execution](/reference/cli/#workflow-test)). See [Typed Artifacts](/reference/workflow-language/#typed-artifacts-output_type). |
| `$NODE_OUTCOMES_FILE` | Absolute path to the current node-outcome listing (JSON, inside `$ARTIFACTS_DIR`) | A read-only observation of every node invocation the run has recorded: its state (`pending`, `running`, `completed`, `failed`, `skipped`), a failed node's error, a skipped node's reason and cause, and a completed node's structured output. One entry per `loop_group` iteration. Written at the same moment as `$TYPED_ARTIFACTS_FILE`, to the same invocation contexts, and delivered to `bash:`/`script:` as the `NODE_OUTCOMES_FILE` environment variable. Referencing it in a context with no listing throws, except in dry-run preview/body contexts without listings, which substitute an empty string. Executed dry-run `until_bash` probes receive fresh disposable listing files when their outputs are authored or executed; generated data makes observation paths unavailable (see [fixture execution](/reference/cli/#workflow-test)). See [Reading what other nodes did](/reference/workflow-language/#reading-what-other-nodes-did-node_outcomes_file). |
| `$STATE_DIR` | Pre-created external cross-run state directory (`~/.archon/workspaces/<project>/state/`) | Scoped per **project** — shared across every workflow, every conversation, and every invocation surface, so cooperating workflows can share memory. Namespace inside it yourself (`$STATE_DIR/<name>/`) if you want isolation. Survives worktree teardown, and never appears in `git status`. Throws if referenced but unresolved, exactly like `$BASE_BRANCH`. **Container runs (`--container`):** unlike `$ARTIFACTS_DIR`, this host path is not mounted into the container, so a node writing there from inside the container writes to the container's ephemeral layer. |
| `$PACK_DIR` | The directory of the pack the node's workflow file was loaded from, in the run's source (`.archon/workflows/<pack>/`, or an installed or bundled pack's folder) | Read-only by contract. Inside an `include:`d block it is the included workflow's pack, and a `workflow:` child reads its own. Also delivered to `bash:`/`script:` as the `PACK_DIR` environment variable, which project env cannot override. A workflow outside a pack (a flat or grouped `.yaml` under `.archon/workflows/`) that references it fails to load. See [`$PACK_DIR`](#pack_dir-the-workflows-own-pack) |
| `$BASE_BRANCH` | Base branch for git operations | For top-level runs, resolved in order: the `--base <branch>` flag on `archon workflow run` (per dispatch), then `worktree.baseBranch` in `.archon/config.yaml`, then the registered codebase's stored default branch, then git auto-detection. Fresh shared-checkout children (`inherit` or omitted) inherit the parent's resolved value, including `--base`. New isolated branches use `worktree.baseBranch`, then the codebase default, then detection, independently of parent flags. If an isolated branch is reused without a surviving child run record, its original base is unavailable; config is not used to guess it. A continuation -- `workflow resume`, an answered attention wait, or the automatic resume of a parent whose sub-run finished -- reports the value recorded when the run was first dispatched instead of consulting config, the codebase default, or git again. Continuations refuse `--base`. `--base` sets the worktree cut-from too, so for a newly created top-level branch this variable names the branch the worktree was cut from -- unless `--from` was also passed, which overrides only the cut-from. See [Base branch precedence](/reference/cli/#base-branch-precedence). Throws an error if referenced in a prompt but cannot be resolved |
| `$DOCS_DIR` | Documentation directory path | Configured via `docs.path` in `.archon/config.yaml` for live runs. Defaults to `docs/` when not set. Dry runs currently use `docs/` regardless of `docs.path`; executable fixture probes and bodies resolve it under their scratch checkout. Never throws |
| `$CONTEXT` | GitHub issue or PR context, if available | Populated when the workflow is triggered from a GitHub issue/PR. Replaced with empty string when unavailable |
| `$EXTERNAL_CONTEXT` | Same as `$CONTEXT` | Alias |
| `$ISSUE_CONTEXT` | Same as `$CONTEXT` | Alias |
| `$LOOP_PREV_OUTPUT` | Cleaned output of the previous loop iteration (loop nodes only) | Empty string on the first iteration. Useful for `fresh_context: true` loops that need to reference the prior pass without carrying the full session history |
| `$LOOP_PREV.<nodeId>.output` | A body node's output from the previous iteration (loop_group body nodes only) | Empty string on iteration 1. `$LOOP_PREV.<nodeId>.output.<field>` accesses structured-output fields with the same strict semantics as `$nodeId.output.field`. In a body `when:`, it is a typed condition reference rather than text substitution. For an `include:` body node, it reads the node the included workflow returns. An id that is not a node of an enclosing body is refused at load. See [Cross-Node Loops](/guides/loop-nodes/#cross-node-loops-with-loop_group) |

### Variables in a wait's question

The question of an [attention wait](/reference/workflow-language/#attention-waits), and its label values, fill `$WORKFLOW_ID`, `$ARTIFACTS_DIR` and `$STATE_DIR`, beside `$nodeId.output`, `$LOOP_PREV` and `$INPUTS`. Every run has these three and a resume keeps them, so the question stays the same while it waits. The other variables in the table stay as written, and [`archon validate workflows`](/reference/cli/#validate-workflows-name) warns about each one. To show another value, print it in an earlier step and use `$<node>.output`. An `event:` name fills none of them.

### Context Variable Behavior

The three context aliases (`$CONTEXT`, `$EXTERNAL_CONTEXT`, `$ISSUE_CONTEXT`) all resolve to the same value. When no issue context is available, they are replaced with an empty string to avoid sending the literal `$CONTEXT` text to the AI.

If issue context is present but no context variable appears in the prompt, the context is **appended** to the end of the prompt automatically. This prevents duplicate context when a command explicitly uses `$CONTEXT`.

### `$BASE_BRANCH` Fail-Fast

Referencing `$BASE_BRANCH` in a prompt, `bash:`, or `script:` body **fails the node** when the run has no resolved base. This can happen when no explicit base, configured base, or codebase default is available and git detection fails, or when a folder project has no git base. A shared-checkout child can inherit an unresolved base from its parent.

It also happens when an isolated child reuses an existing branch without its original child run record. The historical base is unknown even if current defaults are configured. Changing config or passing parent `--base` or `--from` cannot recover it. Start a new parent run so the child creates a new isolated branch with a known base.

For a new top-level git run, pass `--base`, configure `worktree.baseBranch`, set the codebase default, or repair git detection. A resumed run keeps its recorded base, including an unresolved value, and cannot be retargeted: `--base` is refused when continuing a run. To run with a different base, start a new run. Folder workflows that do not have a base should avoid referencing the variable.

If the variable is not referenced, no error occurs even if the base branch cannot be determined.

### `$STATE_DIR` — durable cross-run state

`$STATE_DIR` is the external home for state a workflow needs to remember **between**
runs: a dedup ledger, a "last processed" cursor, a nudge log. It is created before the
first node runs and lives at `~/.archon/workspaces/<project>/state/`, a sibling of
`artifacts/` and `logs/`.

Two properties matter:

- **It is per project, not per workflow.** Two cooperating workflows in one project see
  the same directory, which is what lets a pair of related workflows share one ledger.
  If you want isolation, namespace it yourself: `$STATE_DIR/my-workflow/`.
- **It is outside the repository and outside the worktree.** State written here survives
  worktree teardown and can never be staged into git — which is exactly what the older
  `.archon/state/` convention could not promise (inside an isolated run that path *is*
  the worktree, so it was deleted at cleanup).

Like `$BASE_BRANCH`, referencing `$STATE_DIR` where no state directory could be resolved
**throws** rather than substituting an empty string.

Archon no longer checks or warns about legacy `<repo>/.archon/state/` directories,
and does not read or move their contents. Follow the [manual state migration
steps](/reference/archon-directories/#legacy-archonstate), including the checks for
hidden entries and destination conflicts, then update workflows to use `$STATE_DIR`.

**Concurrency.** The engine does no locking on `$STATE_DIR`. See
[Workflow language](/reference/workflow-language/#cross-run-state-with-state_dir) for
the read-modify-write hazard. Use [durable state documents](/reference/workflow-language/#durable-state-documents) for concurrent, audited JSON updates.

**Name collisions.** The project segment is the project's key, chosen when it is registered and
kept by a rename. Distinct projects can start from the same one — two no-remote local repos both called `api`, or two folder
projects whose display names slugify identically. Registration keeps them apart: a new project
whose segment is taken registers under the first free suffixed name, such as `_local/api-2` or
`my-app-2`. A second clone of an already-registered remote is refused; use worktrees for
parallel checkouts. A run started for the existing project works in its registered checkout
or a worktree cut from it, whatever directory you start it from:

```bash
archon workflow run --workflow archon-investigate --project owner/repo
```

Find the registered name or ID with `archon project list`. `--no-worktree` runs in the
registered checkout, not in a separate clone. See [workflow run](/reference/cli/#workflow-run).

Inspect the run with `archon workflow get <full-run-id>`, or run `archon workflow runs`
from the registered checkout. From the separate clone, `workflow runs` falls back to
an install-wide list limited to 20 rows by default.

Unregistered working directories use `@cwd/<basename>-<digest>`, where the digest is
SHA-256 of the resolved absolute directory path. Distinct directory paths have separate
`$STATE_DIR` roots, even when their folder names match. Moving a directory changes its root.

Legacy `_cwd/<basename>` trees remain untouched. When legacy output exists, a run logs
its location and the new root. Inspect the legacy `state/` directory and manually move
only state belonging to this directory into the new `$STATE_DIR`; legacy state may have
been shared by unrelated directories. New runs do not read or copy legacy state.
Runs with an already recorded output root keep using it when resumed.

### Disposable Docker verification images

Label a disposable image with the current run's identity, and record the build in the run's `verification-images` directory:

```bash
mkdir -p "$ARTIFACTS_DIR/verification-images"
docker build --label "archon.run_id=$WORKFLOW_ID" \
  --iidfile "$ARTIFACTS_DIR/verification-images/check" -t "verify-$WORKFLOW_ID:check" .
```

The label marks which run owns an image. The record tells Archon the run built one: Archon asks Docker about a run's images only when `$ARTIFACTS_DIR/verification-images/` holds a file, in host and container runs alike. A run without a record is never inventoried, so with Docker stopped it prints nothing about images. Give each build its own `--iidfile` name.

`docker buildx build --load` takes the same `--label` and `--iidfile`. Give each run unique tags, one tag per image, and use the same Docker context as the Archon host. A child run uses its own `$WORKFLOW_ID`. Remove verification containers when the check finishes, including stopped containers.

**When images are removed.** For a run that recorded a build, Archon attempts cleanup when a completed run, or a cancelled run that cannot resume, stops writing. Nothing watches for containers removed later. These keep their images:

- Failed runs, including ones interrupted by SIGINT or SIGTERM, because they can resume under the same run ID. Abandon the run, or recover by hand as below, to release them.
- Fan-out children cancelled in a way that can resume. Abandoning does not release their images; recover by hand.
- Images a container uses, and images whose owning run is live or cannot be established.
- Unlabelled images and other runs' images. Shared build cache also stays: Docker cannot filter it by this label.

Docker errors are reported, and the run's terminal status is unchanged.

**When cleanup cannot list images.** If the first listing of a host run's recorded verification images fails, Archon keeps the run's own exit code and reports a warning that names the run, with manual recovery guidance, whatever caused the failure. Cleanup is then inconclusive and images may remain: restore access to the intended Docker context and recover by hand. A failure after the listing (inspection, container-use checks or removal) fails an otherwise successful foreground command, as does a container run's cleanup failure.

**Recover by hand.** Cleanup deletes immutable image IDs without force or parent pruning, and Docker refuses an ID with several repository references, so an image with several tags needs manual cleanup under exclusive control of its tags. After removing late test containers and confirming the run cannot resume or write:

```bash
docker image ls --all --no-trunc --filter "label=archon.run_id=<run-id>"
docker image inspect <full-id>
docker container ls --all --filter ancestor=<full-id>
docker image rm --no-prune <full-id>    # only for a confirmed owned, unused image
```

If several tags prevent removal, verify and remove those references by hand, only while no other build or operator can reassign them. Never force removal or prune shared images or cache.

### `$PACK_DIR`: the workflow's own pack

A pack can ship documents for its nodes to read, such as a default policy under
`<pack>/.shared/`. `$PACK_DIR` names the pack's directory, so no node has to work out
the path:

```markdown
<!-- my-pack/triage/commands/triage.md -->
Read the pack's default policy at `$PACK_DIR/.shared/policy/triage.md`, then the
project's `.archon/sdlc/policy/triage.md` when it exists.
```

```yaml
- id: check
  bash: test -f "$PACK_DIR/.shared/policy/triage.md"
```

The path is in the run's frozen source, not the live checkout, so a binary install and
a source checkout read the same files, a resumed run reads what it started with, and an
edit to the live pack after the run started changes nothing it reads. A container run
sees the same absolute path, mounted read-only.

Each node reads the pack of the workflow file that authored it. A node inside an
`include:`d block reads the block's pack, even when the includer is in another pack, and
a block that is not in a pack has no `$PACK_DIR`. Referencing it from a workflow outside
a pack is a load error for the workflow's own YAML; a command file that references it in
such a workflow fails the node instead of reading an empty path. In a `bash:` or
`script:` node of such a workflow, the `PACK_DIR` environment variable is empty. A pack
the run's source does not hold fails the node with its own error.

An `include:` node cannot pass `$PACK_DIR` through `with:`: the block resolves its text
in its own pack, so the value would name the block's pack instead of the includer's. The
load fails naming the include; reference `$PACK_DIR` inside the block instead.

## Positional Arguments (not supported)

Archon does **not** support positional arguments (`$1`, `$2`, `$3`, … `$9`).
Command files and workflow prompts receive the user's whole trigger message via
`$ARGUMENTS` / `$USER_MESSAGE` only — there is no whitespace-splitting into
numbered slots, in either direct command invocation or workflow nodes. If you
need structured inputs, parse them out of `$ARGUMENTS` inside the command or
prompt body.

## Node Output References

In DAG workflows, nodes can reference the output of any upstream node. They resolve in the same pass as workflow variables (see [Substitution Order](#substitution-order)).

| Pattern | Resolves to | Notes |
|---------|-------------|-------|
| `$nodeId.output` | Full output string of the referenced node | The node must be [upstream](#the-producer-must-be-upstream) |
| `$nodeId.output.field` / `$nodeId.output.a.b` | A specific JSON field from the node's output | Works on any JSON-object output; `output_format` adds stricter validation — see notes below |

### The producer must be upstream

A reference makes nothing wait. A node may read `$nodeId.output` only when that node is
upstream of it: named in its `depends_on`, or reached through the `depends_on` of the nodes
in between. A workflow with any other reference does not load, and the error names the
dependency to add:

```yaml
nodes:
  - id: plan
    bash: ./make-plan.sh
  - id: review
    prompt: "Review this plan: $plan.output"   # refused: add depends_on: [plan]
```

```text
Node 'review' field 'prompt' references '$plan.output', which is not an upstream dependency — add 'plan' to 'review'.depends_on so its output is produced first
```

The rule covers every place a reference is read: `when:`, prompts, `systemPrompt`, `agents`
text, `bash:`, `script:`, `until_bash`, `cancel:`, `wait:` fields, `input:`, `with:` values
and their `from`, `fan_out.items`, and the bodies of command files. A node inside a
`loop_group` may read a node outside it when the group is downstream of that node, so the
dependency goes on the group. The group's own `until_bash` may also read its body nodes. A
value in an `include:` node's `with:` needs its producer upstream of the include.

`archon validate workflows`, `archon workflow dry-run`, a start and the workflow list all
apply it. These texts are outside the check:

- A substituted value (a message, an input, an output) is never scanned again, so it adds
  no references.
- A command file that is missing or cannot be read has no text to check. Validation and the
  node report the file itself.
- A run that started before Archon had this rule continues. There, a whole `$nodeId.output`
  of a node that has not run still reads as empty text.

An upstream node that was skipped or printed nothing is not affected by this rule.

### Field paths

Dot paths read nested object fields: `$review.output.proposal.action` resolves the
`action` inside `proposal`. The same paths work in templates, scalar `when:`
comparisons, whole-value `with:` bindings, and `$LOOP_PREV.review.output.proposal.action`.
A whole-value binding preserves the logical value, including objects and arrays;
`when:` requires a scalar. Paths cannot index or traverse arrays, use wildcards, or
compute expressions. Shorthand conditions (`$node.field`) remain single-field only.

With `output_format`, each segment must be an explicit `properties` entry. A reference
to an undeclared segment, at any depth, fails validation when the producer's schema is
known locally; otherwise it fails the consuming node at runtime, naming the reference
and segment. Properties declared in any `allOf`, `anyOf`, or `oneOf` branch count,
including nested compositions and schemas without root `properties`. Declarations are
a union across branches: a branch-only field is authorized even when another branch
matches the payload. Composition-only schemas are strict too: a field declared nowhere
fails at load. `additionalProperties`, array `items`, and `$ref` do not supply
declarations. An object with nullable type can declare child properties.
Authorization checks the entire path before reading values, so a typo fails even under
an absent optional parent. A declared missing or null field or parent resolves to `''`.
The root output must still be a JSON object. For schemaless `bash:`/`script:` producers,
every nested key must exist and intermediate values must be objects; a missing key or
non-object intermediate fails the consuming node.

For example, `$review.output.proposal.action` is declared by this node even though
the schema has no root `properties`:

```yaml
- id: review
  bash: |
    echo '{"proposal":{"action":"add"}}'
  output_format:
    allOf:
      - properties:
          proposal:
            type: object
            properties:
              action: { type: string }
```

A `wait:` node's contract is fixed by the engine. A time or event wait declares
`status`, `waited_ms`, `event` and `payload`. An [attention wait](/reference/workflow-language/#attention-waits)
declares its answer by form: `message` declares `text`; `approval` and `select` declare
`decision` and `text`; `multi_select` declares `decisions` (an array of option ids) and
`text`. So `$ask.output.decision` is checked at load time, and in a `loop_group` whose body
ends in the wait, the next iteration reads the answer as `$LOOP_PREV.ask.output.text`.
A wait's `options` may be one whole `$node.output.<field>` reference; it is read as a
logical value when the wait pauses, not substituted as text.

For `workflow:` results, the selected child producer owns the contract. Its declared
paths travel with the result and survive resume; the parent cannot declare an
`output_format` on the `workflow:` node. A child result recorded before nested paths
carries only its top-level fields, so a nested read from it fails as undeclared until
the producer reruns.

During the current run, downstream interpolation and `when:` conditions see the full returned node output. Successful `bash:` and `script:` events store at most a 32 KiB UTF-8 preview. When the output is larger, Archon also writes the full output to `$ARTIFACTS_DIR/.archon/node-output-spills/persisted/<write-id>.nodeoutput`, and a resumed run restores `$nodeId.output` from the file named by the durable event. Each write gets a unique path, so a later execution cannot replace an earlier event's output, even if it writes before its own completion event commits. Ordinary output restoration falls back to the preview, which ends in a `[truncated; original output was N bytes]` marker, when the file was never written, cannot be read (for example, after an operator [removed the run's artifacts](/reference/archon-directories/#user-level-archon)), or its byte length no longer matches the length recorded with the event. Each fallback logs a warning (`db.workflow_dag_node_output_spill_read_failed` or `db.workflow_dag_node_output_spill_stale`); a failed write is logged as `dag.spill_file_write_failed` when the node runs. For an `until_bash` completion check after a terminally paused `loop_group` is answered, the preceding iteration must have complete history and full output bytes. Missing, unreadable, or stale spills fail restoration before the predicate runs; see [loop-group resume](/guides/loop-nodes/#resume). Historical events that used a shared `<node>.nodeoutput` path remain readable. Their length check detects a replacement of a different length, but cannot detect an equal-length replacement that already happened; unique paths do not retroactively recover those bytes.

### Shell Quoting in `bash:` vs `script:`

`$nodeId.output` and `$LOOP_PREV.nodeId.output` references, including their field forms, use two substitution regimes in `bash:` and `until_bash:`. Small string outputs are single-quoted inline. For outputs exceeding 32,768 UTF-16 code units (JavaScript `string.length`), Archon writes an engine-owned `$ARTIFACTS_DIR/.archon/node-output-spills/<write-id>.<node>[.<field>].nodeoutput` file and substitutes `$(cat '<path>')` instead; like any command substitution, it drops trailing newlines. Each substitution gets a unique write ID, so current and previous iteration values always have separate files, even when their contents match. A bare argument works with the inline form, but the unquoted command substitution splits words and expands globs. **Assign, then quote the variable** to handle both regimes safely. These files follow the [run-artifact retention lifecycle](/reference/archon-directories/#user-level-archon). They are **not** shell-quoted when substituted into `script:` bodies — the raw value is embedded as-is. For script nodes, treat substituted values as untrusted input and parse them with language features (e.g. `JSON.parse`), not by interpolating into shell syntax.

Resolved `bash:` bodies and plain-loop and loop-group `until_bash:` completion checks are delivered as UTF-8 through stdin to a fixed `bash -c` evaluator, including executable Bash dry runs. Their aggregate inline size is no longer constrained by the OS argument limit. The 32,768-code-unit cutoff above remains a **per-reference** spill rule; memory, environment, and output limits still apply. `$0` and `BASH_SOURCE` retain their `bash -c` behavior. Authored Bash code sees stdin at EOF after delivery, and `BASH_EXECUTION_STRING` contains the evaluator rather than the authored body.

User-controlled variables (`$ARGUMENTS`, `$USER_MESSAGE`, `$LOOP_PREV_OUTPUT`, `$CONTEXT` and its aliases) are delivered to `bash:` and `script:` nodes as subprocess **environment variables** (`ARGUMENTS`, `USER_MESSAGE`, `LOOP_PREV_OUTPUT`, `CONTEXT`/`EXTERNAL_CONTEXT`/`ISSUE_CONTEXT`), never spliced as raw text into executable code — so attacker-influenced input can't inject. In `bash:` read an environment-delivered value with `"$ARGUMENTS"`. In `script:` read it via `process.env.ARGUMENTS` (bun) or `os.environ['ARGUMENTS']` (uv/python). A literal `$ARGUMENTS`/`$USER_MESSAGE`/`$CONTEXT` left in a `script:` body is not substituted: the text stays in the source.

At load time, Archon scans inline and named exec sources for static environment reads. The supported forms are `os.environ["NAME"]` and `os.environ.get("NAME", ...)` in Python, `process.env.NAME` and `process.env["NAME"]` in JavaScript/TypeScript, and `$INPUTS_NAME` or `${INPUTS_NAME}` in bash; single quotes work in bracket and call forms too. Within a declared `inputs:` contract, an `INPUTS_*` read is a load error unless it matches a script `with:` binding, a declared workflow input, or an environment name configured in Archon or the project's `.archon/.env`. A workflow with no `inputs:` block keeps the open caller-input contract, so caller-provided names cannot be rejected while loading that workflow in isolation. Other static Python/JavaScript env reads that Archon does not provide produce a parse warning, since project and credential variables may still come from the execution environment. Diagnostics identify the inline `bash`/`script` line or the named script path and line, plus the available binding and input names.

This is a deliberately lexical check, not a language parser. Computed keys, aliases, destructuring, `os.getenv`, and ordinary non-`INPUTS_*` bash variables are outside the supported detection boundary. An exact supported accessor spelling inside a comment or string literal can still be reported.

Keep the reference as the whole, unquoted assignment value, then quote the shell variable wherever you use it:

```bash
value=$emit.output
printf '%s' "$value"

status=$emit.output.status
[ "$status" = "ok" ] && echo pass
```

Assignments suppress word splitting and glob expansion in both regimes. `export value=$emit.output` and `local value=$emit.output` are also safe. Wrapping the reference in double quotes breaks small string values: `status="$emit.output.status"` becomes `status="'ok'"`, preserving the single quotes as data. Single quotes around a reference also produce the wrong value. Numeric and boolean fields are injected raw, but use the same assign-then-quote idiom so a change to a string value remains safe.

`archon validate workflows` warns about quoted references and bare references outside complete assignments in `bash:` and `until_bash:`. Heredoc bodies remain outside this check.

### Example

```yaml
nodes:
  - id: classify
    command: classify-issue
    output_format:
      type: object
      properties:
        type: { type: string, enum: [BUG, FEATURE] }
      required: [type]

  - id: fix
    prompt: |
      The issue was classified as: $classify.output.type
      Full classification: $classify.output
      User's original request: $USER_MESSAGE
    depends_on: [classify]
```

### Node-local `with:` bindings on `command:` and `script:` nodes

A command file and a named script live in their own files, outside the workflow YAML. A
command body gets the same variable substitution as an inline `prompt:`; a named script body
is never rewritten. `with:` on a `command:` or `script:` node binds upstream values **by
name** through the channels those bodies already read: `$INPUTS.<name>` in a command file,
`INPUTS_<UPPER_SNAKE>` env vars in a script.

```yaml
nodes:
  - id: validate
    prompt: Run validation and report the verdict.
    output_format:
      type: object
      properties:
        green: { type: boolean }
      required: [green]

  - id: record
    script: record-verdict          # named script — reads process.env.INPUTS_GREEN
    runtime: bun
    depends_on: [validate]
    with:
      green: $validate.output.green
```

Three value forms, resolved per binding:

| Value | Resolves to |
|-------|-------------|
| A non-string literal (`true`, `42`, `[a, b]`) | The value itself, with its logical type |
| A string that is **exactly one** whole `$node.output`, `$node.output.field`, or `$INPUTS.<name>` reference | The **logical value** — a boolean field arrives as a boolean, an object as an object (env delivery uses its canonical text: strings raw, everything else JSON). A `$node.output[.field]` reference to a node that did not run fails the node |
| Any other string | A text template, substituted like `input:` (workflow vars and `$node.output` refs). The whole output of a skipped node is empty text here |

An object value is reserved for the **binding directive** `{ from, if_skipped }`: `from` is
one whole `$node.output[.field]` reference, and when that producer was **skipped** (a
`when:`-false branch reached through `trigger_rule: all_done`) the binding takes `if_skipped`
instead. A skipped producer with no `if_skipped` fails the node with the fix named, and so
does the plain form `x: $node.output`, which has no place to declare one: a
binding never silently resolves to an empty string. A producer that ran and printed nothing
does give an empty string. `if_skipped` is literal data, so
reference-looking text there is neither substituted nor validated as an output reference.

```yaml
  - id: join
    script: read-ready
    runtime: bun
    depends_on: [initial-ready, iteration-ready]
    trigger_rule: all_done
    with:
      initial:   { from: $initial-ready.output.ready,   if_skipped: false }
      iteration: { from: $iteration-ready.output.ready, if_skipped: false }
```

On a `script:` node an object value may instead be `{ outputs: <output_type> }`: the JSON
array of every output of that type the run has recorded, oldest first, each
`{ node, loop, at, value }`. A record the engine cannot read fails the node unless the
binding declares `if_unreadable:` as `null` or an array, which it then takes. See
[Binding every output of a type](/reference/workflow-language/#binding-every-output-of-a-type).

Every referenced producer [must be upstream](#the-producer-must-be-upstream). Node-local bindings are
the **nearest** input layer: they win over a composed block's inputs, which win over the
run's own `$INPUTS`.

The load-time environment-read check accepts these binding names, declared workflow inputs,
and environment names configured in Archon or the project's `.archon/.env`. Within a declared
`inputs:` contract, an unconfigured `process.env.INPUTS_GREEN` read requires
`with: { green: ... }` on that script node or a declared `green` workflow input.
Engine-owned names such as `ARTIFACTS_DIR`,
`BASE_BRANCH`, `ARGUMENTS`, and `WORKFLOW_ID` are always accepted.

`with:` on other node types: `include:` and `workflow:` nodes keep their existing caller-input
meaning (values may be any JSON value); on `bash:`, `prompt:`, and loop nodes the field is
ignored with a load warning — inline bodies already reference `$node.output` directly.

### Artifact pointers in a result

A node output is a value, not a file. When a node produces something large, write it under
`$ARTIFACTS_DIR` and return a **pointer** to it inside the result:

```json
{ "type": "archon_artifact", "run_id": "01JD…", "path": "review/report.md" }
```

`type: "archon_artifact"` is reserved by the engine. Any object carrying it, at any depth in
a node's logical value, must be a valid pointer: `run_id` and `path` are required non-empty
strings. `path` is relative to the run's own artifacts directory. For how a pointer fits
into a workflow's declared result, see
[Workflow language → Result contracts](/reference/workflow-language/#result-contracts).

Every pointer is checked once, **at the producing node and against its own run**, before the
value is persisted — so a bad one fails the node that produced it rather than surfacing
later as a broken link:

| Rule | Rejected |
|------|----------|
| Own run | A `run_id` other than the producing run's own (`$WORKFLOW_ID`). A result may only point at its own run's artifacts today. |
| Addressable run | A run whose output location was never recorded, or one recorded outside the Archon home directory. |
| Relative path | An absolute path, a `..` segment, or a NUL byte. |
| Containment | A path that resolves lexically outside the run's artifacts directory. |
| Real file | A missing target, or a directory. |

A `workflow:` parent and a fan-out aggregate relay a child's value unchanged: the child
already proved its pointers against the only run it may name. Reachability and real-path
checks belong to the read side by design — whether a reader may see that run, and whether
the path still resolves inside its artifacts directory once symlinks are followed.
`GET /api/artifacts/<run_id>/<path>` checks lexical containment, resolves symlinks in
both the artifacts directory and requested file, and refuses a target outside the
resolved artifacts directory before reading it.

The value stays a run id plus a relative path in node outputs, events, sub-run results,
fan-out aggregates, and resumed runs. Archon never rewrites it into an absolute path and
never loads the file's contents into a prompt. There is no in-workflow resolver: a pointer
is for machine readers, and a prompt inside the producing run keeps the
`$ARTIFACTS_DIR/<path>` string, which is the same file on disk.

## Substitution Order

A template is substituted in one left-to-right pass. Each reference the template itself
contains resolves once, from its own source, and the value is inserted exactly as it is.
A substituted value is never scanned again: a trigger message, issue context, previous output, or input value that contains `$nodeId.output`,
`$INPUTS.<name>`, a variable name, or `$&` reaches the node as written.

Where two grammars could match at the same `$`, the earlier group in this list wins:

1. **Loop references** (inside a `loop_group` body) -- `$LOOP_PREV.<nodeId>.output`
2. **Workflow variables** -- `$WORKFLOW_ID`, `$ARTIFACTS_DIR`, `$STATE_DIR`, `$PACK_DIR`, `$NODE_SCRATCH_DIR`, `$ADOPTED_RUN_DIR`, `$TYPED_ARTIFACTS_FILE`, `$NODE_OUTCOMES_FILE`, `$BASE_BRANCH`, `$DOCS_DIR`, `$USER_MESSAGE`, `$ARGUMENTS`, `$LOOP_PREV_OUTPUT`, `$INPUTS.<name>`, then the context variables `$CONTEXT`, `$EXTERNAL_CONTEXT`, `$ISSUE_CONTEXT`
3. **Node output references** -- `$nodeId.output`, `$nodeId.output.field`

Issue context that is appended because the template names no context variable is added after
substitution, so it is never scanned either.

Positional arguments (`$1` through `$9`) are **not** supported in any context — `$ARGUMENTS` / `$USER_MESSAGE` deliver the whole trigger message instead.

## Variable Availability by Context

| Variable | Workflow nodes | Direct command invocation | `when:` conditions |
|----------|---------------|--------------------------|-------------------|
| `$ARGUMENTS` / `$USER_MESSAGE` | Yes | Yes (both aliases) | No |
| `$WORKFLOW_ID` | Yes | No | No |
| `$ARTIFACTS_DIR` | Yes | No | No |
| `$TYPED_ARTIFACTS_FILE` | Yes (exec and AI nodes) | No | No |
| `$NODE_OUTCOMES_FILE` | Yes (exec and AI nodes) | No | No |
| `$STATE_DIR` | Yes | No | No |
| `$PACK_DIR` | Yes (packaged workflows) | No | No |
| `$NODE_SCRATCH_DIR` | Yes | No | No |
| `$BASE_BRANCH` | Yes | No | No |
| `$DOCS_DIR` | Yes | No | No |
| `$CONTEXT` / aliases | Yes | No | No |
| `$LOOP_PREV_OUTPUT` | Yes (loop nodes) | No | No |
| `$LOOP_PREV.<nodeId>.output` | Yes (loop_group body nodes) | No | Yes (loop_group body nodes) |
| `$nodeId.output` | Yes (DAG nodes) | No | Yes |

Workflow variables and `$nodeId.output` refs both resolve in `systemPrompt:` and `agents.*.prompt` / `agents.*.description` on any AI node.

## Authentication Environment Variables

These are standard environment variables read from `process.env` at clone time. They are **not** workflow-substituted variables. Set them before Archon starts in your shell environment, `~/.archon/.env` for user-wide credentials, or `<cwd>/.archon/.env` for project overrides. The CLI strips keys named in a target repository's `<cwd>/.env`. See [environment file locations and load order](/reference/configuration/#env-file-locations) for precedence and entry-point differences.

| Variable | Description |
|----------|-------------|
| `GH_TOKEN` | GitHub personal access token for authenticated clones from `github.com` or the `GITHUB_URL` host |
| `GITLAB_TOKEN` | GitLab personal or project access token (`glpat-*`) for authenticated clones from `gitlab.com` or the `GITLAB_URL` host |
| `GITEA_TOKEN` | Gitea API token for authenticated clones from `gitea.com` or the `GITEA_URL` or `FORGEJO_URL` host |
| `GITHUB_URL` | Base URL of a GitHub Enterprise Server (e.g. `https://github.example.com`). Clones with this exact scheme, host and port use `GH_TOKEN`, then `GITHUB_TOKEN` |
| `GITLAB_URL` | Base URL of a self-hosted GitLab (e.g. `https://gitlab.example.com`). Clones with this exact scheme, host and port use `GITLAB_TOKEN` |
| `GITEA_URL` | Base URL of a self-hosted Gitea. Clones with this exact scheme, host and port use `GITEA_TOKEN` |
| `FORGEJO_URL` | Base URL of a self-hosted Forgejo. Clones with this exact scheme, host and port use `GITEA_TOKEN` |

A forge token is sent only to the host it is configured for, and only over the scheme it is configured for: HTTPS for `github.com`, `gitlab.com` and `gitea.com`, and the `*_URL`'s own scheme for a self-hosted instance. An `http://` clone of an HTTPS forge gets no token. A hostname that merely contains `github`, `gitlab`, `gitea` or `forgejo` gets no token; set the matching `*_URL` for a self-hosted instance.
