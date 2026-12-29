# Node Reference

Mechanical reference: every node type, its fields, how nodes wire together, and
how to prove wiring with fixtures. For design judgment (gates, primitives,
prompting) read `authoring-workflows.md` in this folder first.

## Workflow-level fields

```yaml
name: my-workflow            # unique; user workflows may shadow bundled names
description: |
  What this does and when to use it. Shown by `archon workflow list`.
model: large                 # tier keyword (small|medium|large) or @alias, never a literal model id
inputs:                      # declared signature; callers pass via --input name=value
  work:
    default: ""
    description: Optional work override; prompts read $ARGUMENTS explicitly for fallback
returns: { node: implement, outcome: green }  # result node; `outcome` names a required boolean or string enum
worktree:
  enabled: true              # pin worktree isolation. Bounds git files ONLY,
                             # not ~/.archon, env vars, database, or sessions
mutates_checkout: false      # declare when the workflow never touches the working tree
```

An input default does not fall back to the invocation message automatically.
When both are valid sources, give the model both values and state the precedence:

```yaml
- id: implement
  prompt: |
    Optional work override: $INPUTS.work
    Original invocation: $ARGUMENTS
    Use the work override when it is non-empty; otherwise use the original invocation.
```

## The eleven node types

Exactly one of these appears per node: `command`, `prompt`, `bash`, `script`,
`loop`, `loop_group`, `approval`, `cancel`, `wait`, `workflow`, `include`.
`approval` is deprecated; new pauses use `wait: { attention: ..., form: ... }`.

### command / prompt: AI nodes

```yaml
- id: plan
  command: plan              # loads <workflow-folder>/commands/plan.md; prefer files over inline prose
  depends_on: [investigate]
```
```yaml
- id: classify
  prompt: "Classify $ARGUMENTS. Set type to BUG or FEATURE."
  allowed_tools: []          # no tools needed for pure judgment
  output_format:             # declare ONLY when a machine consumes a field (gate/until_field/script)
    type: object
    properties:
      type: { type: string, enum: [BUG, FEATURE] }
    required: [type]
```

Key fields on AI nodes: `model`/`provider` (tiers), `output_format` (+ `output_type`
for typed artifact sidecars), `allowed_tools`/`denied_tools`, `effort` (`thinking:` no longer loads),
`retry` (default 2 retries on transient errors; `bash:` and `script:` never retry
without a `retry:` block), `persist_session` (continues across runs only on a
provider that supports session forks; others start fresh each run), `idle_timeout`.

Session context is explicit when it matters:

- Omitted context inherits the prior compatible provider session in a sequential
  layer and starts fresh in a parallel layer.
- `context: fresh` always starts clean. Use it for independent verification.
- `context: shared` explicitly inherits the ambient session in a sequential
  layer. It is invalid where parallel structure makes that ancestry ambiguous.
- `context: same` continues the session the node itself last had: its previous
  round in a `loop_group`, else the newest one it left on the run's item in an earlier
  run (forked), else fresh. One node can build in round one and fix in round two, and a
  stage run again on the item picks up where it left off. Parallel layers and
  `fresh_context` do not reset it. A session from another provider or model is not
  continued, and the run says so. Not combinable with `persist_session`.
- `context: { resume: plan }` forks the named completed upstream node's session.
  Use it when one exact ancestry matters; the provider must support session forks.
  Inside a `loop_group` body the source can be an enclosing node, whose session the
  body continues across iterations, or an upstream node in the same body, whose
  session of that iteration the consumer forks. The same-body form suits a follow-up that asks the agent to
  finish a step it skipped.

### bash: deterministic shell, no AI

```yaml
- id: test-gate
  bash: bun run test
  timeout: 300000            # ms; stdout captured as $test-gate.output
```
Exit code decides pass/fail. On `timeout`, Archon signals a host node's process tree,
so work behind `bun run` or another wrapper stops too. A process that leaves the node's
process group (`setsid`) escapes. In a container node, a timeout ends only the local
`docker exec` client, and the command inside the container may keep running. In a detached run on macOS or Linux, a timeout whose
cleanup cannot be confirmed fails the node, even with `on_timeout: skip`.

The same node shape verifies non-code work:
`bash: python3 scripts/reconcile.py --period 2026-08` (totals must balance),
or a script that checks every imported row has an owner. One-or-two-line glue
only; anything with branching is a script node.

### script: TypeScript (bun) or Python (uv), no AI

```yaml
- id: verify-report
  script: verify-report      # loads <workflow-folder>/scripts/verify-report.py
  runtime: uv
  depends_on: [implement, review]
  with:                      # typed value transport into INPUTS_<UPPER_SNAKE> env vars
    green: "$implement.output.green"
    prior: {from: "$review.output", if_skipped: "none"}
```

Prefer named script files over inline bodies. Python (`runtime: uv`) preferred,
TypeScript (`runtime: bun`) fine. `deps:` adds uv dependencies.

A Bun script imports Archon's own functions from the `archon:script` module, which
Archon provides to every Bun `script:` node; `forge(op, request)` there calls a forge
operation, typed per operation. `archon script types --out <file>` writes the module's
TypeScript declaration for an editor or `tsc`, and `--check` exits 1 when that file is
missing or stale.

A script that works a shared state document claims it first. In a run,
`archon state claim` reads `[{name, ifRevision}, ...]` on stdin and takes the lease of
the first document still at that revision and not leased by a live run; it exits 2
when none is. `archon state put`, `patch` and `delete` accept `--held`, which refuses
the write unless the run holds the live lease.

A workflow that another run should start, such as a follow-up round, gets a binding
file with no `schedule`. Nothing starts it on a clock; a node, a script or an operator
starts it with `archon trigger fire --binding <file>`, through the same admission,
capacity and overlap rules as a scheduled start.

A node that did something worth knowing says so with a notice:
`archon workflow notice "Merged pull request 7" --label kind=merged` from a `bash:` or
`script:` node, or `notice(text, labels)` from `archon:script`. It never pauses the run
and cannot be answered; a reader of `archon workflow attention --watch --notices` sees
it, and `--notices --since 24h` lists it afterwards. Emit one when something real
happened, not on a pass that found nothing. One line of at most 300 characters, at most
50 per run; an emit past a bound exits 1.

Notices exist so whoever watches can answer three questions with one command each:

- What merged today, or what did the factory do since 08:00?
  `archon workflow attention --notices --since 2026-11-11T08:00:00Z --all`, or
  `--since 8h` for the last eight hours (add `--label kind=merged`).
- What is building right now? `archon workflow status --all`: each live run shows the
  latest notice it emitted, so a run should say what it is about when it starts the work.
- What is waiting for me? `archon workflow attention --all`.

### Result contracts: the producer owns the schema

Use the producing node's `output_format` for a JSON result. `returns:` selects
that node; it does not declare another schema. No value-shape declaration belongs
on `inputs:` or `returns:`.

```yaml
name: certified-result
description: Certify a deterministic result and bind its field downstream
returns: build
nodes:
  - id: build
    bash: printf '%s' '{"ready":true}'
    output_format:
      type: object
      properties:
        ready: {type: boolean}
      required: [ready]
  - id: consume
    depends_on: [build]
    with:
      ready: "$build.output.ready"
    runtime: uv
    script: |
      import os
      print(os.environ["INPUTS_READY"])
```

A `bash:` or `script:` node with `output_format` must print one strict JSON
document satisfying that schema. Send diagnostics to stderr. There is no JSON
repair or reask; a contract violation fails the node and is not retried, even
with `retry:`. A schema that cannot compile is a load error. Without
`output_format`, exec stdout remains raw text. Named scripts use the same rule;
the small bash example above keeps the handoff visible.

An `include:` alias exposes the selected producer's contract through flattening.
A `workflow:` caller receives the child's selected result and declared field
names, persisted for cold resume. Do not repeat the schema on the caller:
`output_format` on a `workflow:` node is a load error; on `include:` it is ignored
with a warning. A schemaless child stays schemaless. Fan-out returns an ordered
array of item values; consume the whole aggregate, not a field on the array.

For field-access and file-pointer rules, read `variables.md` → Node Output Details and
Artifact pointers. The docs' `reference/workflow-language.md` → Result contracts
gives the full composition examples.

### loop: iterate ONE AI job

```yaml
- id: implement
  loop:
    command: implement
    until_field: done        # boolean in this node's output_format
    max_iterations: 5
  depends_on: [plan]
  output_format:
    type: object
    properties:
      done: {type: boolean}
    required: [done]
```

Completion channels: declare at least one, pick by tier:

- `until_bash: "<exit-0 check>"`: completion externally checkable (deterministic)
- `until_field: <bool>`: completion is the model's judgment, via `output_format`
- `until: TOKEN`: deprecated prose sentinel; use one of the channels above

Also: `fresh_context: true` (each iteration starts clean) and `$LOOP_PREV_OUTPUT`
for previous-iteration state.
Reaching `max_iterations` unmet fails the loop by default, rather than blessing a bad
last attempt. Set `on_exhausted: complete` (on `loop:` or `loop_group:`) when running out is a normal ending: the
node then completes with the last iteration's output, and downstream tells exhaustion
apart by the loop's own completion field.

### loop_group: repeat a sub-DAG

```yaml
- id: fix-cycle
  depends_on: [review-findings]
  loop_group:
    nodes:
      - id: fix
        prompt: "Address findings: $review-findings.output"
      - id: recheck
        prompt: "Verify each finding is fixed with evidence."
        depends_on: [fix]
        context: fresh
        output_format: {type: object, properties: {ready: {type: boolean}}, required: [ready]}
    until_bash: 'ready=$recheck.output.ready; test "$ready" = "true"'
    max_iterations: 5
```

Body is sealed (no external `depends_on`); outer outputs reach bodies via
`$nodeId.output` when the group depends on that node. In a `loop_group` body,
`$LOOP_PREV.<body-id>.output` reads the previous iteration: prompts text-substitute it, while `when:` conditions resolve it
as a typed condition reference. A failed body node fails the group immediately.

### approval: removed

`approval:`, and `interactive:` on a loop, a loop_group or the workflow, were removed in
0.20: a workflow that declares one fails to load, naming the replacement. Replace:

- `approval: { message }` → `wait: { attention: <message>, form: approval }`. The old
  reject cancelled the run; the attention form continues with `{decision: 'reject'}`, so
  add a `cancel:` node with `when: "$<id>.output.decision == 'reject'"` where rejecting
  should end the run.
- `approval.decisions` → `wait: { attention, form: select, options }` with the same ids
  and labels; same `{decision, text}` output.
- `capture_response` → read the answer's `$<id>.output.text`; every form records text.
- `loop.interactive` / `gate_message` / `$LOOP_USER_INPUT` → a `loop_group` whose body
  ends in the wait; the next iteration reads `$LOOP_PREV.<id>.output.text`.
- `on_reject` / `$REJECTION_REASON` → a rework node with
  `when: "$<id>.output.decision == 'reject'"` that reads `$<id>.output.text`, inside a
  `loop_group` if it should repeat.

### cancel: terminate deliberately

```yaml
- id: refuse
  depends_on: [classify]
  cancel: "This workflow handles bugs only."
  when: "$classify.output.type != 'BUG'"
```

### workflow / include: reuse another workflow

Use `workflow:` to start a governed child run with its own artifacts, gates, cost,
and audit trail. Use `include:` to flatten a reusable workflow block into the
current run at load time.

```yaml
- id: review-child
  workflow: my-review
  with:
    scope: "$INPUTS.branch"
  isolation: worktree

- id: review-inline
  include: my-review
  with:
    scope: "$INPUTS.branch"
```

The `workflow:` target name is static YAML but resolves when the node executes,
so a prior node may author the child workflow. `workflow:` also accepts `input:`
instead of `with:` and can declare `fan_out:`. A plain `include:` resolves and
expands fully at load time; the directive carries only structural graph fields
plus `with:` and has no execution surface of its own. The include's `when:` gates the
whole block. Inside a `loop_group` it reads `$LOOP_PREV` from the loop that contains
the include.

On a `workflow:` node, `fan_out.max_parallel` limits unfinished children (default
`5`). `max_parallel: all` starts every item at once: use it when each child asks an
independent attention question, because a paused child keeps its slot and a numeric
window leaves later questions unstarted. Under `join: all_done` the node completes once
every child is terminal, even when some failed, never started or were cancelled; the run
records each slot's outcome for operators (`workflow get`), but a downstream node that
judges the results reads the `archon_failed` markers in `$<id>.output`.

Put `fan_out:` on `include:` when runtime data determines how many copies of a
static block should run inside the parent run:

```yaml
- id: list-scopes
  bash: printf '["packages/cli","packages/workflows"]'

- id: review-each
  include: my-review
  depends_on: [list-scopes]
  fan_out:
    items: "$list-scopes.output"
    as: scope               # required; each instance receives $INPUTS.scope
    max_parallel: 1         # serial escape when the included block may write
    join: all_done
```

This form creates no child runs. It returns an item-ordered JSON array under
`$review-each.output`. With `join: all_done`, a failed instance contributes an
`archon_failed` marker; `all_success` fails the node. To run instances
concurrently, the complete included block must declare `mutates_checkout: false`.
Durable waits and other suspension paths are not supported
inside composed fan-out; put them before or after the fan-out.

### wait: suspend durably

```yaml
- id: pause-for-ci
  wait:
    duration_ms: 300000
```

A wait declares exactly one condition: `duration_ms`, an ISO timestamp under
`until`, `event` plus `deadline_ms`, or `attention`. Archon persists the suspension and
releases the worker slot. A time or event wait's fixed structured output includes
`status` (`satisfied` or `expired`) and `waited_ms`; event waits may also return `event`
and `payload`.

`attention` asks a question that pauses the run until someone answers it in its `form`:

```yaml
- id: ask
  depends_on: [plan]
  wait:
    attention: "$plan.output.question"
    form: select              # message (default) | approval | select | multi_select
    options:                  # select and multi_select only; or one whole "$plan.output.options"
      - { id: use-main, label: "Base on main", does: "Rebases onto main.", value: { base: main } }
      - { id: use-dev }
    recommendation: { option: use-main, why: "Main has the fix.", confidence: high }  # select and approval
    deadline_ms: 14400000     # select and approval; unanswered by then, the decision is `expired`
    labels:                   # optional; plain strings, runtime refs resolved at pause
      about: "$plan.output.topic"
```

The next node reads the answer: `{text}` for `message`, `{decision, text}` for `approval`,
`{decision, text, value?}` for `select` (the chosen option's `value`, read whole), and
`{decisions, text}` for `multi_select`. `does` and the recommendation are shown to whoever
answers; `value` is not shown but is returned in JSON output, so keep secrets out of it. In the `approval` form `reject` is
an answer and never cancels the run; branch on `$ask.output.decision` with `when:`:

```yaml
- id: review
  depends_on: [plan]
  wait:
    attention: "Approve this plan? $plan.output"
    form: approval
- id: stop
  depends_on: [review]
  when: "$review.output.decision == 'reject'"
  cancel: "Plan rejected."
- id: implement
  depends_on: [review]
  when: "$review.output.decision == 'approve'"
  command: implement
```

On a `select` wait, `other: true` adds one option with the reserved id `other` after
the declared ones, for "none of these; here is what to do instead". An answer that
chooses it must carry text, and the next node reads `{ decision: "other", text }` with
no `value`.

With `deadline_ms`, the engine answers `{ decision: "expired", text: "" }` when nobody has
in time. Route it with `when:` to a reminder, a second question or a fallback; do not start
a second run that sleeps beside this one. A later `when:` may read the second question only
where the first expired (`$first.output.decision == 'expired' && $second.output.decision ...`):
reading a node that did not run fails the run. The id `expired` is reserved on such a wait. A
deadline passes only while `archon serve` or `archon workflow wake` runs, and an expiry
allows no `loop_group` round past `max_iterations`.

Pause only for an interactive session or a super load-bearing action. The run pauses
in the attention queue until answered or past its deadline, however it was started. To ask after each pass
of a repeated body, end a `loop_group` body in the wait (it must be the body's sole
terminal sink) and read the answer next iteration as `$LOOP_PREV.<wait-id>.output.text`.

`labels` mean nothing to the engine; they let the user's handler workflows pick the
pause out of `archon workflow attention --label k=v`.

## Wiring nodes together

**`depends_on`** creates edges; independent nodes in one topological layer run
concurrently.

**Data flow**: declared values carry scalars, artifacts carry documents:

- `$nodeId.output`: whole text of an upstream node; in text, a skipped producer → `''`.
  A node that is not upstream (in `depends_on`, directly or through others) is a load error
- `$nodeId.output.field`: strict JSON access: missing key **fails the consumer**
  (never silent-empty); declared-optional field resolves to `''`
- `with:` bindings: prompt/command files read bound values as
  `$INPUTS.<name>`; bash/script processes receive `INPUTS_<UPPER_SNAKE>` env vars.
  A value that is exactly one `$nodeId.output[.field]` fails the node when that producer
  was skipped; `{from, if_skipped}` supplies a value for that case. A failed
  producer always fails the binding. On a script node, `{outputs: <output_type>}` binds the
  JSON array of every output of that type the run recorded (`{node, loop, at, value}`,
  oldest first), across loop iterations and includes; every producer must be upstream,
  the type must be declared by some node, and an unreadable record fails the node unless
  the binding adds `if_unreadable: <value>`
- `$INPUTS.<name>`: declared workflow inputs, also delivered as
  `INPUTS_<UPPER_SNAKE>` to bash/script
- `$ARTIFACTS_DIR`: pre-created directory for reports/evidence humans read.
  Throwaway checkouts and dependency installs only the running node needs go in
  `$NODE_SCRATCH_DIR`, which Archon removes when that node ends. Scratch several nodes
  share goes under `$ARTIFACTS_DIR/.archon/scratch/` (create it with `mkdir -p`), which
  Archon deletes once the run ends and its nodes have stopped (a container run's when
  its container is removed); the rest of `$ARTIFACTS_DIR` is kept
- In `bash:` and `script:` sources, user-controlled variables (`$ARGUMENTS`,
  `$USER_MESSAGE`, `$LOOP_PREV_OUTPUT`, `$CONTEXT`) are **not** spliced as raw text (injection guard); they arrive as
  environment variables (`ARGUMENTS`, `USER_MESSAGE`,
  `LOOP_PREV_OUTPUT`, `CONTEXT`, `EXTERNAL_CONTEXT`,
  `ISSUE_CONTEXT`). Read an environment-delivered value in `bash:` as `"$ARGUMENTS"`.
  In `script:` read it via `process.env.ARGUMENTS` (bun) or `os.environ['ARGUMENTS']`
  (uv/python).
  
  `$nodeId.output` refs ARE substituted; give prose producers an `output_format`
  before assigning their output directly in a script.

**`when:` conditions** skip a node when false (skipped propagates to dependants):

```yaml
when: "$classify.output.type == 'BUG'"
when: "$score.output.confidence >= '0.9' && $gate.output.proceed == true"
```

Operators: `==`, `!=`, `<`, `>`, `<=`, `>=` (numbers auto-parse, fail-closed on
non-numeric), compound with `&&`/`||` (`&&` binds tighter, no parentheses).
Malformed or unsupported syntax is a load error, also reported by `archon validate
workflows`. A reference that cannot resolve at run time fails the node loudly. Guard
optional paths with `when:` or `trigger_rule`.

**`trigger_rule`**: join semantics over dependencies:

| Value | Behavior |
|-------|----------|
| `all_success` | all deps succeeded (default) |
| `one_success` | at least one dep succeeded |
| `none_failed_min_one_success` | ≥1 succeeded and none failed or was skipped by an upstream failure (condition skips OK) |
| `all_done` | all deps terminal (completed, failed, OR skipped) |

## Fixtures: prove wiring without AI spend

Every authored workflow ships dry-run fixtures in
`<workflow-folder>/fixtures/<name>.stubs.yaml`:

```yaml
# Declared expectations + node stubs. Every non-reserved key is a node output.
fixture:
  expect: completed          # or failed / paused / cancelled
  fail-node: assert-changed  # required when expect: failed; must match exactly
  inputs:
    branch: task-42
implement:
  done: true
  green: true
  summary: "stub summary"
exec-code: false             # true executes unstubbed bodies and loop probes (requires a git checkout)
```

Run them:

```bash
archon workflow test                    # everything discovered
archon workflow test my-workflow        # one workflow's fixtures
```

A reachable attention wait pauses the simulation unless the fixture stubs it; the stub
stands in for the answer and must match the form's output, e.g.
`review: { decision: approve, text: "" }`. On a wait with `deadline_ms`,
`{ decision: expired, text: "" }` takes the route of a question nobody answered.

For a multi-round route, put sequences in fixture metadata, never reinterpret an ordinary array output:

```yaml
fixture:
  expect: completed
  iteration-stubs:
    verdict:
      - { done: false }
      - { done: true }
exec-code: true
```

Each entry is selected by the innermost loop's iteration, with the final entry repeating. A skipped round does not shift later values; nested loops restart at entry 1 on each invocation. Entries must satisfy the reached node's `output_format`, and a node cannot have both a static stub and a sequence. Plain `--stubs` files and scaffolds remain static.

Only `exec-code: true` executes `loop:` and `loop_group:` completion probes. False or omission preserves assumed first-iteration completion. An authored body stub suppresses the body, not an enabled probe. Field/signal completion short-circuits the probe; numeric nonzero continues until `max_iterations`. Default exhaustion fails; `on_exhausted: complete` keeps the last output. Executed dry-run probes default to 300000 ms (five minutes) when the node omits `timeout`; set it explicitly for longer checks. Probe provisioning, reference, timeout and signal failures fail immediately. Generated placeholders cannot invent probe success. Probes with authored or executed outputs receive fresh typed-artifact and node-outcome observations, and require current output references to resolve, including composed inputs. Generated previous text and observation paths are withheld from the subprocess environment; direct references to generated data fail.

Expected-red fixtures are the important ones: a guard that has never been seen
failing proves nothing. Prove reds red before trusting them. `workflow test`
mirrors what a real run does with its two directories: named scripts and command
files come from one frozen capture of your working tree taken per invocation
(uncommitted edits included, so authoring works as normal), while exec-code nodes
execute against a scratch worktree of HEAD. So a script that reaches outside
`.archon/` with a `__file__`-relative path fails the fixture exactly as it would
fail the run. Ordinary checkout-relative writes stay in the scratch tree, but this is
not a security sandbox: trusted host code can affect external paths and services. Exec-code
fixtures require a git checkout and fail explicitly outside one. Validate
load-time errors with `archon validate workflows <name>`.
