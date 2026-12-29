---
name: archon-cli-authoring
description: Design and write an Archon workflow: outcome-first decomposition, gate design, node types, loop channels, packaging, fixtures. Read when creating or editing workflow YAML.
---

# Authoring Workflows

Design and write an Archon workflow for code work, business operations, or any
governed process. The method is outcome-first; the mechanics follow from it.
Exemplar: the bundled SDLC reference pack
(https://github.com/coleam00/Archon/tree/dev/.archon/workflows/sdlc-reference). Read its
README and one stage before writing your own.
Archon is not code-only: triage an inbox of tickets, reconcile accounts,
screen applicants, keep CRM records honest: the same node types, gates, and
discipline apply. What changes per domain is where the gates come from (below).

## The design sequence

Work through these questions in order, with the user where marked:

1. **Desired outcome.** What artifact or world-state exists when this succeeds?
   One sentence. If it cannot be stated as an outcome, it is not ready to build.
2. **Specificity (with the user).** Is this workflow written against ONE project
   or outcome, or meant to be generally reusable? This changes everything
   downstream: a project-specific workflow may hardcode that repo's real gates,
   real commands, real rules, and speak in its vocabulary, which makes it far
   more powerful than any generic equivalent. Ask before designing.
3. **Reuse check.** Which of the USER'S OWN workflows already do part of this?
   (`archon workflow list`, then read their YAML.) Compose those via `include:`.

   **The bundled sdlc-reference pack is NOT a component library.** Its workflows exist to
   teach how good workflows are written. Read them as worked examples of gate
   placement, prompt contracts, and fixture discipline, never `include:` them
   into a user workflow by default. Their prompts and gates are deliberately
   general so they fit any project; a user workflow composed out of them inherits
   that generality and loses the specificity that made it valuable. If the user
   asks for "something like the reference pack but for my repo", write a new workflow in
   their project's terms, using the pack only as the craft reference.
4. **Primitives.** Thinking in primitives is right: name the small jobs that
   compose into the outcome: investigate, decide, implement, verify, publish;
   or intake, enrich, judge, route, notify for an ops queue.
   Package each coherent reusable primitive as a workflow folder with declared
   `inputs:` and `returns:`. It can then run alone or compose into a parent with
   `include:` and `with:`. Nodes implement a primitive's internals and the small
   one-off glue in a parent: use an AI node for judgment and code for a checkable
   fact. The primitive set comes from THIS outcome, not from copying another
   workflow's node list.
5. **Gate placement (with the user).** Where must the run stop before
   continuing, and what decides? Three gate kinds, all first-class:

   - **Deterministic gates**: a `bash:`/`script:` node owning an exit code or a
     `when:` on a declared field. Use wherever a checkable fact settles it:
     in code work tests pass, file exists; in ops: totals reconcile, every
     row has an owner, the export count matches the source. Cheapest and least
     arguable.
   - **Prompt command gates**: an independent verifier judging another agent's
     output against an evidence bar. Start the verifier with `context: fresh`,
     have it read the diff/artifact/entry, check claims and criteria, and return a
     structured boolean that drives the loop or branch. When gate design is
     unknown, START HERE: an agent checking agents is the most powerful
     general-purpose gate and catches what no fixed check anticipated. Keep the
     verdict structured (`output_format` boolean) so a machine consumes it; keep
     the judgment prose in the prompt. Grounded on an **authored sidecar**, a
     versioned rubric/directions file in the repo, an agent judgment gate stands
     in for a typical human reviewer: same criteria, same questions, recorded
     answers, every run.
   - **Attention pauses** (`wait: { attention: ..., form: approval }`): only
     two cases justify them: an **interactive** workflow where someone is present
     at the console and reads each iteration, or a **super load-bearing** action: irreversible,
     public-facing, or expensive beyond easy rollback (deploy, post publicly,
     delete data, send customer-facing communication). Everything else should be
     decidable by code or by another agent. The pause holds the run durably in the
     attention queue, whether it was started by hand, followed or not, or from a
     trigger. Container-isolated workflows cannot hold one: Archon refuses a
     workflow with any `wait:` node under container isolation before creating the
     run. Reject is an answer, not a cancel: add a `cancel:` node behind
     `when: "$<id>.output.decision == 'reject'"` where rejecting should end the run.
          The older `approval:` node was removed in 0.20 and fails to load.

   On a project-specific workflow the user often already knows some of these,
   "never push before I see the diff", "stop if the migration touches billing",
   "no applicant advances without both scorecards agreeing". Collect them
   verbatim; they become attention pauses, cancel nodes, or `when:` conditions.
   Everything else defaults to a prompt command gate until a real run proves
   which part can be made deterministic.

   **Gates are latent in every domain.** Any process humans govern already
   invented its controls: double-entry, reconciliation, four-eyes review,
   checklists, read-backs. Elicitation is the authoring work: have a strong
   model propose candidate gates from domain knowledge, then have the user (the
   domain expert) validate which ones actually bind. A proposed gate earns trust
   only after it has demonstrably refused a planted bad outcome. Prove gates red
   the way you prove fixtures red.
6. **Data flow.** What does each node hand the next? Declared values
   (`$node.output`, `output_format` fields, workflow `inputs:`/`returns:`) carry
   JSON values; artifacts (`$ARTIFACTS_DIR`) carry files. The producing node owns
   the schema, including for script results and composed workflows. Read
   `node-reference.md` → Result contracts before declaring a result, and
   `variables.md` → Artifact pointers when returning a file reference.
7. **Prompting** per node → see `prompting-mistakes.md` in this folder before writing prose.
8. **Wiring** into YAML (below), then **fixtures**: every authored workflow ships
   a dry-run fixture under `<pack>/<workflow>/fixtures/*.stubs.yaml` declaring its
   expected outcome. Prove red paths red before trusting them. Fixtures prove the
   paths that dry-run can execute. A reachable `workflow:` child uses an authored
   stub instead of launching a run. For `workflow:` + `fan_out:`, supply an array
   with one result per item, in item order; a count mismatch fails. Empty items
   complete with `[]` without a stub. Composed `include:` + `fan_out:` remains
   unsupported even with a stub, so prove that path with a small real acceptance run. See
   [`workflow dry-run`](https://archon.diy/reference/cli/#workflow-dry-run-name)
   for stub formats and limits.
9. **Validate** before any real run. None of these steps spends on a model:

   ```bash
   archon validate workflows <name>                    # schema, references, command files
   archon workflow dry-run <name> --stubs-init stubs.yaml   # scratch stub scaffold
   archon workflow dry-run <name> --stubs stubs.yaml
   archon workflow test <name>                         # every declared fixture
   ```

   `--stubs-init` writes a block-style YAML stub scaffold to fill in. It omits
   `workflow:` children: add their stubs manually using the expanded node ids
   described in the reference above; `--default-stubs` cannot supply them. Keep it outside
   `fixtures/`: a dry-run stub file is not a fixture. A fixture file declares a `fixture:` block, and
   `--stubs` refuses it ("this is a fixture file; run it with 'workflow test'"). Copy
   the stub values you need into a fixture and run it with `workflow test`. A dry run
   walks the graph with stubbed node outputs and prints each node's resolved provider
   and model; add `--exec-code` only for trusted `bash:` and `script:` nodes. Then make a planted
   bad case fail: a fixture that never went red proves nothing. Finish with one real
   run on a genuine task.

## Agent-first: who decides what

Archon's rule is **YAML coordinates. Code computes. Agents judge.** Give each kind
of work to the one that does it well:

- **Agents judge.** Reading a comment, a diff, a ticket or a CI log and deciding what
  it means is a prompt node that returns a small typed result (`output_format`).
  A script that tries the same judgment freezes one guess into code.
- **Scripts give facts and act at boundaries.** A script reads the forge, git, files
  or the CLI and hands the agent facts, or performs the write the agent decided.
  It never re-judges what the agent already judged. Compute in a `bash:` or
  `script:` node only when the rule is genuinely fixed (parsing JSON, counting,
  comparing heads) or a typed invariant must hold before an irreversible action.
- **YAML coordinates.** It holds topology, gates on typed fields, joins, sessions and
  waits. Do not grow `when:` into logic; compute the decision in a node and gate on
  its field.
- **Natural language is not a wire format.** Never regex or keyword-match prose,
  whether a user's message, an agent's output or a vendor's error text, to decide
  what happens next. Let an agent read it and return a typed value.

Bad: a script classifies a review comment with a pattern, and the pattern is the
decision.

```yaml
- id: classify
  bash: |
    if printf '%s' "$COMMENT" | grep -qiE 'lgtm|approve|ship it'; then echo ready; else echo changes; fi
- id: merge
  depends_on: [classify]
  when: "$classify.output == 'ready'"
  script: merge
  runtime: bun
```

Good: an agent reads the comment and returns a typed verdict, and the script only
acts on it.

```yaml
- id: verdict
  prompt: |
    Read the review comment in $ARTIFACTS_DIR/comment.md. Decide whether the
    reviewer approves merging this change as it stands.
  output_format:
    type: object
    properties:
      ready: { type: boolean }
      reason: { type: string }
    required: [ready, reason]
- id: merge
  depends_on: [verdict]
  when: "$verdict.output.ready == true"
  script: merge
  runtime: bun
```

Test at the same seams. A script gets a test at its tool boundary: it writes an issue
once, reads back a pushed head, merges only what was approved. Agent judgment is
checked by outcome, through dry-run fixtures (`archon workflow test`) and real runs,
never by a test that pins a prompt's wording, the YAML's shape or the route a run
takes. Do not retest what the engine owns (`when:`, includes, loops, output
validation).

## Start simple, then adapt to what runs teach

The first version is deliberately under-engineered:

- Use few nodes, short prompts, and key gates. Do not add determinism without evidence;
  before a real run, it is only a guess about where things fail.
- Dogfood it immediately on something real: a genuine task in the actual repo,
  not a demo. The run itself is the test.
- Adapt from evidence, not anticipation: a failure shows which gate was missing;
  a wasted review shows which check earned its place. Add machinery only where a
  logged occurrence demands it.
- Iterate in place: edit the folder, rerun the same kind of task, compare the
  artifacts. The workflow converges on the project instead of being designed
  up front.

All mechanical detail lives in `node-reference.md` (every node type and field,
when:/trigger_rule wiring, fixtures) with the full substitution semantics in
`variables.md`. Read both when writing YAML.

## File layout: one folder per workflow

Keep each workflow in its own folder. If its scripts use pack-level shared
modules, copy the pack when moving it between repos. To start a workflow:

```bash
mkdir -p .archon/workflows/my-pack/my-workflow/{commands,scripts,fixtures}
```

```text
.archon/workflows/<pack>/<workflow>/
├── <workflow>.yaml      # name, description, inputs:, returns:, nodes:
├── commands/*.md        # prompt files referenced by command: nodes
├── scripts/*.py|.ts     # deterministic logic (Python/uv preferred, TS/bun fine)
└── fixtures/*.stubs.yaml
```

Substantive prompts live in command files, not inline. Inline `bash:` only for
one-or-two-line glue; anything with branching is a script file. Never shell as a
script language for logic. Ask the user their script-language preference if they
will maintain it. Declare Python dependencies inline (`deps:` for `uv`); keep
`node_modules` and virtual environments out of the packaged script tree.

Put shared `.ts`, `.js`, or `.py` modules and `.md` documents in
`<pack>/.shared/` (subfolders are supported). This reserved directory never holds
workflow definitions. Three of its folders are lookups: a `command:` missing from
the workflow's own `commands/` resolves from `.shared/commands/`, a named `script:`
missing from its own `scripts/` resolves from `.shared/scripts/`, and a named
`output_format` schema comes from `.shared/schemas/<name>.yaml`. No lookup
reaches another pack. Documents ship beside the modules in every build. Any node reads one through `$PACK_DIR`, the
pack's directory in the run's source: a prompt or command file names
`$PACK_DIR/.shared/policy/triage.md`, and `bash:`/`script:` nodes also get `PACK_DIR` in
their environment. No helper script or `with:` hop is needed; an `include:` cannot pass
`$PACK_DIR` through `with:`, because the block would resolve it in its own pack. Missing packaged script targets fail at load time. From `<workflow>/scripts/publish.ts`, Bun can import
`../../.shared/result.ts`. Python files can add
`str(Path(__file__).resolve().parents[2] / ".shared")` to `sys.path` using
`pathlib.Path`, then import normally; Archon does not inject `PYTHONPATH`.
Adjust the relative depth for grouped scripts.

The same paths work in project/global source, bundled binaries, and frozen
captures. Keep imports inside the pack and require no npm packages or target
project configuration. Use regular module files: the binary generator rejects
symlinks under `.shared`. Write outputs to `ARTIFACTS_DIR` or `STATE_DIR`, never
beside a script; Python bytecode caching is disabled in runs and executable fixtures.

## Node types: one per node

`command` (prompt file) · `prompt` (inline) · `bash` (shell, no AI) · `script`
(py/ts, no AI) · `loop` (iterate one AI node) · `loop_group` (repeat a sub-DAG) ·
`approval` (deprecated; use `wait: attention`) · `cancel` (terminate with reason, usually behind `when:`) ·
`wait` (durable suspension, or an `attention:` question answered in a form) · `workflow` (governed child run) · `include`
(plain load-time composition or runtime-width in-run composition with `fan_out:`).

Selection rules of thumb:

- A machine-verifiable check → `bash:`/`script:` node, never an AI asked to "check".
- Model judgment that gates downstream spend → AI node with `output_format` boolean
  + a downstream gate or loop channel reading that field.
- Repeated act→verify cycle → `loop_group` with the verify node's structured
  boolean driving completion.

## Loop completion channels: pick by tier

- Completion externally checkable → `until_bash: "<exit-0 check>"`.
- Completion is the model's judgment → `output_format` + `until_field: <bool-field>`.
- Prose sentinel (`until: TOKEN`) is deprecated; prefer the channels above.
  Declare at least one channel per loop.

## Structured output: only where a machine decides

Declare `output_format` when a `when:`, `until_field`, or script consumes the
field. Otherwise let output stay whole-string prose; schemas are a reliability
tax on non-enforcing providers. Provider-agnostic YAML always: tiers
(`small|medium|large`) never literal model ids, no `provider:` keys in bundled work.

## Isolation and interactivity

- At workflow level, `worktree.enabled: true` pins worktree isolation. Omission
  leaves the choice to the caller. On a `workflow:` child node,
  `isolation: worktree` explicitly gives the child its own worktree. A worktree
  bounds git files; it does NOT isolate `~/.archon`, env, database, or sessions.
- A `wait: attention` node pauses the run in the attention queue until it is answered,
  or until its `deadline_ms` passes. It
  needs no workflow-level declaration and does not stop an unfollowed or triggered launch.
- Composition (`include:`) runs inside the parent's single run/isolation/audit
  trail. Use `workflow:` sub-runs only when a separately governed launch is the
  actual requirement.

## Common mistakes

Read before writing YAML:

- **Prose between nodes as a wire format.** Emitting a token so the next node can
  grep it. Fix: structured output + typed reads, or a script exit code.
- **AI doing what code should.** "Check if tests pass" as a prompt. Fix: bash/script
  node owning the exit code.
- **Parsing model prose to decide.** Regex over `$node.output`. Same fix.
- **Hardcoding the project's toolchain** (`tsc`, `pytest`) in default-workflow
  gates. Deterministic checks verify only what Archon owns (git state, artifacts,
  exit codes of agent-discovered commands).
- **Silent fallbacks.** An optional input that degrades quietly instead of failing.
  Fail loud with the missing thing named.
- **Trusting exit codes / run status as verdicts.** A declined task exits 0;
  gate on artifacts existing and validating, and on declared outcome fields.
- **Skipping fixtures.** Unfalsified wiring is unknown wiring. Expected-red paths
  especially: seen red, or they prove nothing.
- **Inline everything.** Long prompts inline in YAML, logic inline in bash.
  Files age better, diff better, and are reusable across nodes.
