---
title: Node execution records
description: Execution facts, measured usage, cache decisions, and durable resume projections.
category: reference
area: workflows
audience: [developer]
status: current
---

Archon captures a node's execution facts in `nodeExecutionRecordSchema`. The shared public facts use `nodeExecutionMetadataSchema`; cache decisions use `nodeCacheRecordSchema`. Their source is [`packages/workflows/src/schemas/node-execution.ts`](https://github.com/coleam00/Archon/blob/dev/packages/workflows/src/schemas/node-execution.ts). The generated tables below come from these schemas and the separate persisted projection, `serializedNodeDataSchema` in [`node-record-serialization.ts`](https://github.com/coleam00/Archon/blob/dev/packages/workflows/src/node-record-serialization.ts).

## Identity and execution context

The node descriptor identifies the authored node and its kind. A node that came in through an include also carries `composed`: its id as written, the workflow that declared it, and the include ids that brought it in, outermost first. Node emitter events carry the same `composed` next to `nodeName`. `path` identifies the node's location in the run, including composed structure. An invocation identifies the logical execution, while an attempt identifies one execution attempt within it. Retrying can create another attempt without creating another invocation. `invocation.loopPath` identifies enclosing loop groups and iterations, and `invocation.fanOutPath` the enclosing composed fan-out instances (each scope and instance identity), outermost first.

The invocation's checkout observation captures the checkout at its first attempt. Later attempts and resumed continuations retain it; each attempt can also have its own checkout observation. An observation describes Git content, a positively established non-Git directory, or an unavailable observation. It is evidence, not a policy against dirty starts.

The binding records the provider, requested model, provider-resolved model, tier, effort, session preview, and session origin when available. Requested and resolved models are distinct: Archon does not substitute the requested model for an unreported resolved model. A session preview is for display, not a resume token. The full `sessionId` is excluded by `executionMetadata`; the durable `session_id` is not a public session-resume token surface.

Timing describes the attempt's start and observed duration. Lifecycle describes start, completion, failure, skip, or suspension. Output can carry runtime text, structured output, declared output paths, and persisted preview/truncation/spill provenance. Diagnostics carry additional execution observations; they are excluded from shared execution metadata along with output and the full session ID.

## Measurements and accounting

A measurement is either a reported value (`source: provider`) or explicitly unavailable. A genuine reported zero is a value; absence never becomes zero. `startNodeExecution` initializes availability from provider capabilities: `unsupported` means the provider declares no support, `not_reported` means support is declared but no value arrived, `unknown` means support is undeclared, and `not_applicable` means no provider call happened: the node has no provider, or the attempt failed before calling it. `finishNodeExecution` retains availability for omitted observations and marks rejected token observations, a non-finite turn count, and a negative or non-finite cost `invalid`. An explicit provider `tokensUnknown` signal marks token accounting `incomplete`: at least one paid interval cannot be counted, so retries, resumed loops, and run or fan-out totals stay unavailable while cost continues to accumulate. Ordinary omitted measurements do not invalidate a token total.

The [provider capability matrix](/reference/provider-capabilities/) is the per-provider reporting reference. Support does not guarantee a value on every result or complete nested-agent usage. Archon does not estimate cost or infer turns from event counts.

`nodeCostScope` maps `accounting: node` to `own` and other accounting kinds to `total`. Historical rows fall back to `aggregate: true` for `total`, otherwise `own`. This scope is a projection rule, not an execution-record field. A total restates spend that other rows may carry, so summing every event double-counts it.

The engine's resume fold treats composed-instance terminal usage as authoritative for the segment preceding that terminal: its inner observability rows can be missing after a crash. Inner spend after the last terminal remains counted until a later terminal closes that segment. Other aggregate rows restate leaf usage. Use engine-produced run totals rather than constructing an independent client aggregation rule.

### Reading tokens and cost

Workflow JSONL `node_complete.tokens` and persisted `node_completed.data.tokens` use `input`, `output`, and optional `cacheRead` / `cacheWrite` fields. `input` is gross prompt input, including cache reads and cache writes. When both cache fields are present, uncached input is `input - cacheRead - cacheWrite`. An absent cache field means the provider did not report it; `0` means the provider reported zero. Which rows carry the field at all depends on the sink: the transcript carries it only on a row that reports its own spend, while newly emitted persisted rows carry it on every `node_completed` row except a `loop_group` roll-up and a row whose token count is incomplete (see below). So a sum over `node_completed.data.tokens` counts a composed fan-out's scope once per level, and `data.accounting` names each row's role. Run metadata exposes the same totals as `total_tokens_in`, `total_tokens_out`, `total_cache_read_tokens`, and `total_cache_write_tokens`. A cache total sums every contributing node that reported that axis; when at least one node did not, the total is a **floor** and the aggregate carries `cachePartial: true` (run metadata: `total_cache_partial`). So `input - cacheRead - cacheWrite` is exact when `cachePartial` is absent and an upper bound on full-price input when it is set. An axis no node reported stays absent, and cache usage in records created before this contract cannot be recovered.

Read cost from `cost_usd`, not from the token counts. Because `input` is gross, pricing a node by hand means getting four axes and the cache rates right; `cost_usd` is the number the provider itself reported. A row reports it as its own only when the row's `accounting` is `node`. Summing those rows reproduces the run's own cost except for retried loop configuration failures. Such a failure reports carried gate usage on its `node_error` row, and a later continuation of the same invocation replaces that measurement with its cumulative usage. Summing both rows double counts the carried part. Use engine-produced run totals to avoid double counting across those continuations. A run cost total is a floor when a contributing loop reports `spend.costUsd.partial: true`; run metadata does not carry that flag, so check the node rows. Count genuine spent error rows: a retried attempt that already spent reports its own usage on its `node_error` row. A row that restates spend its scope already reports elsewhere in the same run (a `loop_group` roll-up over its body rows, a composed fan-out wrapper over its instances, an instance terminal over its own leaves) omits both usage fields from its transcript row and names itself in `execution.accounting` instead. The persisted `node_completed` row keeps `cost_usd` on every row and marks a restatement with `data.aggregate: true`; a resume skips a marked row because its scope's own rows already carry that spend, except a composed-instance terminal, which the resume keeps as the authoritative source for the preceding inner segment (#3508). Later inner spend remains counted until the next terminal closes its segment. JSONL `workflow_complete` carries the successful run's totals as `cost_usd` and `tokens`; a DAG-owned terminal `workflow_error` carries the same aggregate when work reported usage before failure. These match run metadata `total_cost_usd` and `total_tokens_*`, except that an incomplete token count leaves `tokens` off both rows (see below). On a row that reports its own spend, an absent `cost_usd` means the provider reported no cost (Codex reports none), while `0` means it reported zero. On a restatement row an absent `cost_usd` means the scope's spend is on the rows that row names.

Claude reports a session's running total, so Archon subtracts the source session's total from its native session transcript when a node resumes or forks, including across Archon processes. If that persisted state is missing or invalid, the earlier total is unknown and the first result's cost is absent rather than over-counted. Later results can report incremental cost from the newly known baseline, so the node's `cost_usd` can be a partial cost that excludes the first interval. Claude tokens cover the main agent, forked skills, and subagents included in that cost: input (including cache reads and writes), output, cache read, and cache write. Fresh sessions report the full totals; resumes and forks subtract the persisted baseline on all four axes. If the token baseline is missing or incomplete (including older transcripts that stored only output tokens or positive cost with no model totals), or totals are inconsistent, token usage is absent and Archon logs `claude.query_tokens_unknown`. Tokens remain unknown for the rest of that query, even if later results supply usable totals. The node's tokens also remain absent across structured-output reasks and later loop iterations after an unknown interval; cost subtraction continues independently.

Codex reports each thread's usage on that thread, so a Codex node's tokens are its own thread's turn plus each subagent the turn started through Codex's v1 or v2 multi-agent tools, counted from the first usage that subagent's thread reports, even when that arrives before the parent reports the spawn. A subagent from an earlier turn that this turn only messages is not counted. When subagents are still running as the parent turn completes, the node's result arrives then, and a second result carries the usage they report afterwards; the node's tokens sum both. A v2 subagent runs until Codex reports it completed, even when its start reaches Archon before the spawn that names its parent. Codex reports no such end for a v1 subagent, so one runs until a turn on its thread has completed, and again while a later turn runs. A later turn that a v1 `send_input` starts on an idle subagent is not counted when that turn's start reaches Archon after observation has ended, that is once the parent turn has completed and no other subagent holds the node open; while another subagent still runs, it is counted. Codex reports the `sendInput` item completed before it reports whether the input was submitted, so Archon has no signal that the input was delivered and cannot hold the node open for it without guessing that the subagent is live.

A node record can also carry request-level evidence in `tokens.calls` (persisted as `data.tokens.calls` and `data.spend.tokens.value.calls`): one entry per model request, with its own `input`, `output`, `cacheRead`, `cacheWrite` and, when the provider exposes them, `provider`, `model` and `responseId`. Price context-tier rates from these entries, not from the node totals. Only Pi reports requests today. An absent `calls` means no request breakdown is available; it is never reconstructed from the totals. `callsPartial: true` means some usage in the totals has no entry in `calls`, so the entries do not add up to the totals; it can appear without `calls`. Pi sets it when a prompt made side calls to warm the cache or compact the context, because those stay in the totals without an identifiable request. A merged total such as a loop's sets it when any contribution lacked a breakdown, and a reader sets it when a persisted `calls` list cannot be read; the reader keeps the totals and logs `workflow.node_record_calls_invalid_ignored`. Run metadata, telemetry and a parent node's `diagnostics.childUsage` (`child_usage`) carry counters only. To price a child run's requests, read the child run's own node records, found by `childRunId`.

Newly emitted incomplete counts are recorded, not dropped: the node's `execution.spend.tokens` (persisted as `data.spend.tokens`) is `{ "source": "unavailable", "reason": "incomplete" }` and the row carries no `tokens`. Every total containing that node, through retries, loops, fan-outs, composed instances, child runs, and resume, is incomplete too: the containing rows omit `tokens`, and run metadata sets `total_tokens_unknown: true` with `total_tokens_in`, `total_tokens_out`, `total_cache_read_tokens`, `total_cache_write_tokens`, and `total_cache_partial` set to `null`. Cost totals keep summing every reported cost. Do not sum `tokens` across rows as a run total when any row is incomplete.

Historical records are not rewritten when read. On resume, a counted event with malformed required `tokens.input` or `tokens.output` makes the run total unknown even if that event still has a `tokens` object and no explicit `incomplete` spend marker. Aggregate restatements excluded from accounting do not make the total unknown. Child-run metadata re-entry also treats missing or malformed required counters as unknown when either counter is present. A present `total_tokens_unknown` marker other than `false`, including `null` or a string, keeps child tokens unknown even when both counters are numeric. The containing run records `total_tokens_unknown: true` and null token counters; cost and lifecycle are preserved.

A plain loop records `spend.costUsd.partial: true` on its reported cost when any attempt or result omitted cost or reported a negative or non-finite value. The numeric `cost_usd` remains a floor; reported zero remains a known value. Containing loop groups retain that partial marker, including through nested groups. A group with unpriced work and no numeric floor records unavailable cost rather than known zero. A configuration failure before the next provider call reports the carried floor, but a continuation of the same invocation replaces that restatement in accounting rather than charging it again.

A run that spent nothing on AI, such as a bash-only workflow, carries no `cost_usd` rather than `0`. Governance nodes do not yet have complete terminal transcript-row coverage, so read usage from the rows that exist rather than treating an absent row as zero spend.

## Cache decisions and skips

Cache decisions carry no new attempt, provider binding, timing, or newly consumed spend. `serializeNodeStateRecord` projects them as follows. The workflows conformance test checks these action-to-event names against the serializer:

- Replayed: `node_skipped_prior_success`, with the reusable output under the normal output keys.
- Reset: `node_always_run_reset`, with prior output and its truncation/spill provenance under `prior_*` keys.
- Invalidated: `node_prior_cache_invalidated`, with prior output, prior structured output when present, `reason: stale_dependency`, and `invalidating_deps`.

A skipped execution instead carries a lifecycle reason and typed `cause`. The cause identifies condition evaluation, a condition parse error, timeout, or an upstream failure/skip with its origin. Cache records and skip lifecycle records are separate contracts.

## Where the facts are exposed

| Surface | Payload |
| --- | --- |
| `archon workflow get <run-id> --json` | Run and terminal information; no full execution record |
| `archon workflow get <run-id> --json --verbose` | Node summaries with execution metadata reconstructed from durable events when present |
| `archon workflow get <run-id> --json --verbose --events` | Durable event envelopes and serialized `data` |
| `GET /api/workflows/runs/{runId}` | Serialized events, with event-level `cost_scope` when `data.cost_usd` is numeric; separate run terminal/node summaries |
| Live emitter and JSONL transcript | Shared `executionMetadata`, excluding output, diagnostics, and the full session ID; a fan-out node's JSONL `node_complete` or `node_error` row also carries `fan_out_outcome` when the fan-out's outcome was settled; an empty item list completes without one, and a failure before the outcome was settled has none |

The terminal record's `nodes` are lifecycle summaries from `foldNodeEvents` and `runNodeStateSchema`, not embedded full execution metadata. A failed node's summary carries `failure_kind`, the kind its `node_failed` event recorded. A `workflow:` fan-out node's summary also carries `fan_out_outcome`, the per-slot record its `node_completed` or `node_failed` event persisted as `data.fan_out_outcome` (`diagnostics.fanOutOutcome` on the execution record). Historical rows may lack execution metadata. See the [API reference](/reference/api/#runs) for the detail endpoint and the [CLI reference](/reference/cli/) for command options.

## Persisted data and resume compatibility

`recordNodeState` serializes a captured record into durable events and derived transcript/emitter facts. The durable projection keeps both nested execution facts and existing flat wire keys. Event envelopes supply run identity, node path, and event type; the persisted-data table below describes `data`, not the envelope or a full in-memory execution record.

[`getDagResumeSnapshot`](https://github.com/coleam00/Archon/blob/dev/packages/core/src/db/workflow-events.ts) reads ordered persisted events through [`readNodeRecordEvent`](https://github.com/coleam00/Archon/blob/dev/packages/workflows/src/node-record-reader.ts). It restores unfinished invocation metadata and completion metadata, reusable completion output, truncation and spill provenance, structured output, declared output paths, and accounting/usage. Legacy `declared_fields` are converted to root output paths when `declared_output_paths` is absent. Failed rows can contribute usage without becoming reusable success. Cache replay inherits reusable completion facts and contributes no new spend; reset and invalidation remove reusable output.

The reader reconstructs lifecycle from the event type and the corresponding error, retryability, typed failure, skip reason/cause, or suspension point. If modern execution metadata is present, its required groups must be complete and its lifecycle valid. The persisted projection also carries diagnostics; being readable does not mean every diagnostic drives resume.

`fan_out_instances` is a separate durable event: its `data.instances` restores the first valid instance snapshot for the fan-out wrapper. It is outside the node-record data schema and the tables below.

Persisted keys and event/envelope identities are compatibility contracts. Older rows must remain readable, and older binaries may open the same database. The optional additive `child_usage` key records cumulative usage by child run ID. Older rows retain their node-level spend and reusable output. Resume can recover child baselines from one unambiguous durable child ID; historical multi-child or unidentified increments remain at node scope without invented per-child allocation. When such rows carry nonzero or unknown usage, re-executing their workflow node fails before child dispatch because earlier spend cannot be subtracted safely. Completed output remains reusable. New `child_usage` records provide that attribution, and absent measurements do not erase earlier measured baselines. Malformed present `child_usage` is a read error. See the [database reference](/reference/database/) for persistence context.

## Schema field tables

<!-- BEGIN GENERATED NODE EXECUTION TABLES -->

Generated from the owning Zod schemas with `z.toJSONSchema` (input mode). Regenerate with `bun run generate:node-execution-reference`; verify with `bun run check:node-execution-reference`. The workflows conformance test enforces this block in the repository test suite.

Presence is relative to the containing object: a required child of an optional parent exists only when that parent exists. Array items use `[]`; union rows state their alternative. `unknown` is unconstrained data. These tables describe fields and alternatives, not every validation constraint.

### Execution record

#### runId

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `runId` | `string` | required | — |

#### path

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `path` | `string` | required | — |

#### node

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `node` | `object` | required | `node.kind = "agent"` |
| `node.id` | `string` | required | `node.kind = "agent"` |
| `node.kind` | `"agent"` | required | `node.kind = "agent"` |
| `node.composed` | `object` | optional | `node.kind = "agent"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "agent"` |
| `node.composed.workflow` | `string` | required | `node.kind = "agent"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "agent"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "agent"` |
| `node.source` | `object` | required | `node.kind = "agent"; node.source.kind = "inline"` |
| `node.source.kind` | `"inline"` | required | `node.kind = "agent"; node.source.kind = "inline"` |
| `node.source` | `object` | required | `node.kind = "agent"; node.source.kind = "command"` |
| `node.source.kind` | `"command"` | required | `node.kind = "agent"; node.source.kind = "command"` |
| `node.source.name` | `string` | required | `node.kind = "agent"; node.source.kind = "command"` |
| `node` | `object` | required | `node.kind = "exec"` |
| `node.id` | `string` | required | `node.kind = "exec"` |
| `node.kind` | `"exec"` | required | `node.kind = "exec"` |
| `node.runtime` | `"sh" \| "bun" \| "uv"` | required | `node.kind = "exec"` |
| `node.composed` | `object` | optional | `node.kind = "exec"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "exec"` |
| `node.composed.workflow` | `string` | required | `node.kind = "exec"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "exec"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "exec"` |
| `node` | `object` | required | `node.kind = "loop"` |
| `node.id` | `string` | required | `node.kind = "loop"` |
| `node.kind` | `"loop"` | required | `node.kind = "loop"` |
| `node.composed` | `object` | optional | `node.kind = "loop"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "loop"` |
| `node.composed.workflow` | `string` | required | `node.kind = "loop"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "loop"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "loop"` |
| `node.command` | `string` | optional | `node.kind = "loop"` |
| `node` | `object` | required | `node.kind = "loop_group"` |
| `node.id` | `string` | required | `node.kind = "loop_group"` |
| `node.kind` | `"loop_group"` | required | `node.kind = "loop_group"` |
| `node.composed` | `object` | optional | `node.kind = "loop_group"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "loop_group"` |
| `node.composed.workflow` | `string` | required | `node.kind = "loop_group"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "loop_group"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "loop_group"` |
| `node` | `object` | required | `node.kind = "gate"` |
| `node.id` | `string` | required | `node.kind = "gate"` |
| `node.kind` | `"gate"` | required | `node.kind = "gate"` |
| `node.composed` | `object` | optional | `node.kind = "gate"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "gate"` |
| `node.composed.workflow` | `string` | required | `node.kind = "gate"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "gate"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "gate"` |
| `node` | `object` | required | `node.kind = "halt"` |
| `node.id` | `string` | required | `node.kind = "halt"` |
| `node.kind` | `"halt"` | required | `node.kind = "halt"` |
| `node.composed` | `object` | optional | `node.kind = "halt"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "halt"` |
| `node.composed.workflow` | `string` | required | `node.kind = "halt"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "halt"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "halt"` |
| `node` | `object` | required | `node.kind = "wait"` |
| `node.id` | `string` | required | `node.kind = "wait"` |
| `node.kind` | `"wait"` | required | `node.kind = "wait"` |
| `node.composed` | `object` | optional | `node.kind = "wait"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "wait"` |
| `node.composed.workflow` | `string` | required | `node.kind = "wait"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "wait"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "wait"` |
| `node` | `object` | required | `node.kind = "workflow"` |
| `node.id` | `string` | required | `node.kind = "workflow"` |
| `node.kind` | `"workflow"` | required | `node.kind = "workflow"` |
| `node.composed` | `object` | optional | `node.kind = "workflow"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "workflow"` |
| `node.composed.workflow` | `string` | required | `node.kind = "workflow"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "workflow"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "workflow"` |
| `node.fanOut` | `true` | optional | `node.kind = "workflow"` |
| `node` | `object` | required | `node.kind = "compose_fan_out"` |
| `node.id` | `string` | required | `node.kind = "compose_fan_out"` |
| `node.kind` | `"compose_fan_out"` | required | `node.kind = "compose_fan_out"` |
| `node.composed` | `object` | optional | `node.kind = "compose_fan_out"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "compose_fan_out"` |
| `node.composed.workflow` | `string` | required | `node.kind = "compose_fan_out"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "compose_fan_out"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "compose_fan_out"` |
| `node` | `object` | required | `node.kind = "compose_fan_out_instance"` |
| `node.kind` | `"compose_fan_out_instance"` | required | `node.kind = "compose_fan_out_instance"` |
| `node.id` | `string` | required | `node.kind = "compose_fan_out_instance"` |

#### invocation

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `invocation` | `object` | required | — |
| `invocation.id` | `string` | required | — |
| `invocation.startedAt` | `string` | required | — |
| `invocation.loopPath` | `array<object>` | required | — |
| `invocation.loopPath[]` | `object` | item | — |
| `invocation.loopPath[].groupId` | `string` | required | — |
| `invocation.loopPath[].iteration` | `integer` | required | — |
| `invocation.fanOutPath` | `array<object>` | optional | — |
| `invocation.fanOutPath[]` | `object` | item | — |
| `invocation.fanOutPath[].scope` | `string` | required | — |
| `invocation.fanOutPath[].identity` | `string` | required | — |
| `invocation.checkoutStart` | `object` | optional | `invocation.checkoutStart.kind = "git"` |
| `invocation.checkoutStart.kind` | `"git"` | required | `invocation.checkoutStart.kind = "git"` |
| `invocation.checkoutStart.sampledAt` | `string` | required | `invocation.checkoutStart.kind = "git"` |
| `invocation.checkoutStart.commit` | `string` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.commit alternative 1` |
| `invocation.checkoutStart.commit` | `null` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.commit alternative 2` |
| `invocation.checkoutStart.tree` | `string` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.tree alternative 1` |
| `invocation.checkoutStart.tree` | `null` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.tree alternative 2` |
| `invocation.checkoutStart.worktree` | `object` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "clean"` |
| `invocation.checkoutStart.worktree.status` | `"clean"` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "clean"` |
| `invocation.checkoutStart.worktree` | `object` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.status` | `"dirty"` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.content` | `"complete" \| "incomplete"` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.staged` | `integer` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.unstaged` | `integer` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.untracked` | `integer` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest` | `object` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.pointer` | `object` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.pointer.type` | `"archon_artifact"` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.pointer.run_id` | `string` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.pointer.path` | `string` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.sha256` | `string` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.entries` | `integer` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.cutFromCommit` | `string` | optional | `invocation.checkoutStart.kind = "git"` |
| `invocation.checkoutStart` | `object` | optional | `invocation.checkoutStart.kind = "not_git"` |
| `invocation.checkoutStart.kind` | `"not_git"` | required | `invocation.checkoutStart.kind = "not_git"` |
| `invocation.checkoutStart.sampledAt` | `string` | required | `invocation.checkoutStart.kind = "not_git"` |
| `invocation.checkoutStart` | `object` | optional | `invocation.checkoutStart.kind = "unavailable"` |
| `invocation.checkoutStart.kind` | `"unavailable"` | required | `invocation.checkoutStart.kind = "unavailable"` |
| `invocation.checkoutStart.sampledAt` | `string` | required | `invocation.checkoutStart.kind = "unavailable"` |
| `invocation.checkoutStart.reason` | `"git_failed" \| "unsupported_backend" \| "probe_failed"` | required | `invocation.checkoutStart.kind = "unavailable"` |

#### attempt

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `attempt` | `object` | required | — |
| `attempt.id` | `string` | required | — |
| `attempt.startedAt` | `string` | required | — |
| `attempt.checkoutStart` | `object` | optional | `attempt.checkoutStart.kind = "git"` |
| `attempt.checkoutStart.kind` | `"git"` | required | `attempt.checkoutStart.kind = "git"` |
| `attempt.checkoutStart.sampledAt` | `string` | required | `attempt.checkoutStart.kind = "git"` |
| `attempt.checkoutStart.commit` | `string` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.commit alternative 1` |
| `attempt.checkoutStart.commit` | `null` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.commit alternative 2` |
| `attempt.checkoutStart.tree` | `string` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.tree alternative 1` |
| `attempt.checkoutStart.tree` | `null` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.tree alternative 2` |
| `attempt.checkoutStart.worktree` | `object` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "clean"` |
| `attempt.checkoutStart.worktree.status` | `"clean"` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "clean"` |
| `attempt.checkoutStart.worktree` | `object` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.status` | `"dirty"` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.content` | `"complete" \| "incomplete"` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.staged` | `integer` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.unstaged` | `integer` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.untracked` | `integer` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest` | `object` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.pointer` | `object` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.pointer.type` | `"archon_artifact"` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.pointer.run_id` | `string` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.pointer.path` | `string` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.sha256` | `string` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.entries` | `integer` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.cutFromCommit` | `string` | optional | `attempt.checkoutStart.kind = "git"` |
| `attempt.checkoutStart` | `object` | optional | `attempt.checkoutStart.kind = "not_git"` |
| `attempt.checkoutStart.kind` | `"not_git"` | required | `attempt.checkoutStart.kind = "not_git"` |
| `attempt.checkoutStart.sampledAt` | `string` | required | `attempt.checkoutStart.kind = "not_git"` |
| `attempt.checkoutStart` | `object` | optional | `attempt.checkoutStart.kind = "unavailable"` |
| `attempt.checkoutStart.kind` | `"unavailable"` | required | `attempt.checkoutStart.kind = "unavailable"` |
| `attempt.checkoutStart.sampledAt` | `string` | required | `attempt.checkoutStart.kind = "unavailable"` |
| `attempt.checkoutStart.reason` | `"git_failed" \| "unsupported_backend" \| "probe_failed"` | required | `attempt.checkoutStart.kind = "unavailable"` |

#### binding

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `binding` | `object` | required | — |
| `binding.provider` | `string` | optional | — |
| `binding.credential` | `object` | optional | `binding.credential.source = "archon"` |
| `binding.credential.vendor` | `string` | required | `binding.credential.source = "archon"` |
| `binding.credential.source` | `"archon"` | required | `binding.credential.source = "archon"` |
| `binding.credential.name` | `string` | required | `binding.credential.source = "archon"` |
| `binding.credential` | `object` | optional | `binding.credential.source = "native"` |
| `binding.credential.vendor` | `string` | required | `binding.credential.source = "native"` |
| `binding.credential.source` | `"native"` | required | `binding.credential.source = "native"` |
| `binding.model` | `object` | optional | — |
| `binding.model.requested` | `string` | optional | — |
| `binding.model.resolved` | `object` | required | `binding.model.resolved.source = "provider"` |
| `binding.model.resolved.source` | `"provider"` | required | `binding.model.resolved.source = "provider"` |
| `binding.model.resolved.value` | `string` | required | `binding.model.resolved.source = "provider"` |
| `binding.model.resolved` | `object` | required | `binding.model.resolved.source = "unavailable"` |
| `binding.model.resolved.source` | `"unavailable"` | required | `binding.model.resolved.source = "unavailable"` |
| `binding.model.resolved.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `binding.model.resolved.source = "unavailable"` |
| `binding.tier` | `"small" \| "medium" \| "large"` | optional | — |
| `binding.effort` | `"minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max" \| "ultra" \| "persistent"` | optional | — |
| `binding.sessionPreview` | `string` | optional | — |
| `binding.sessionOrigin` | `"fresh" \| "resumed" \| "resume-failed-cold"` | optional | — |

#### timing

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `timing` | `object` | required | — |
| `timing.startedAt` | `string` | required | — |
| `timing.durationMs` | `number` | optional | — |

#### spend

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `spend` | `object` | required | — |
| `spend.tokens` | `object` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.source` | `"provider"` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value` | `object` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value.input` | `number` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value.output` | `number` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value.cacheRead` | `number` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.cacheWrite` | `number` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.cachePartial` | `true` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.total` | `number` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.cost` | `number` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls` | `array<object>` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[]` | `object` | item | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].responseId` | `string` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].provider` | `string` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].model` | `string` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].input` | `integer` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].output` | `integer` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].cacheRead` | `integer` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].cacheWrite` | `integer` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.callsPartial` | `true` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens` | `object` | required | `spend.tokens.source = "unavailable"` |
| `spend.tokens.source` | `"unavailable"` | required | `spend.tokens.source = "unavailable"` |
| `spend.tokens.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `spend.tokens.source = "unavailable"` |
| `spend.costUsd` | `object` | required | `spend.costUsd.source = "provider"` |
| `spend.costUsd.source` | `"provider"` | required | `spend.costUsd.source = "provider"` |
| `spend.costUsd.value` | `number` | required | `spend.costUsd.source = "provider"` |
| `spend.costUsd.partial` | `true` | optional | `spend.costUsd.source = "provider"` |
| `spend.costUsd` | `object` | required | `spend.costUsd.source = "unavailable"` |
| `spend.costUsd.source` | `"unavailable"` | required | `spend.costUsd.source = "unavailable"` |
| `spend.costUsd.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `spend.costUsd.source = "unavailable"` |
| `spend.stopReason` | `object` | required | `spend.stopReason.source = "provider"` |
| `spend.stopReason.source` | `"provider"` | required | `spend.stopReason.source = "provider"` |
| `spend.stopReason.value` | `string` | required | `spend.stopReason.source = "provider"` |
| `spend.stopReason` | `object` | required | `spend.stopReason.source = "unavailable"` |
| `spend.stopReason.source` | `"unavailable"` | required | `spend.stopReason.source = "unavailable"` |
| `spend.stopReason.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `spend.stopReason.source = "unavailable"` |
| `spend.numTurns` | `object` | required | `spend.numTurns.source = "provider"` |
| `spend.numTurns.source` | `"provider"` | required | `spend.numTurns.source = "provider"` |
| `spend.numTurns.value` | `number` | required | `spend.numTurns.source = "provider"` |
| `spend.numTurns` | `object` | required | `spend.numTurns.source = "unavailable"` |
| `spend.numTurns.source` | `"unavailable"` | required | `spend.numTurns.source = "unavailable"` |
| `spend.numTurns.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `spend.numTurns.source = "unavailable"` |

#### accounting

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `accounting` | `"node" \| "aggregate" \| "instance" \| "amendment"` | required | — |

#### lifecycle

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `lifecycle` | `object` | required | `lifecycle.status = "started"` |
| `lifecycle.status` | `"started"` | required | `lifecycle.status = "started"` |
| `lifecycle` | `object` | required | `lifecycle.status = "completed"` |
| `lifecycle.status` | `"completed"` | required | `lifecycle.status = "completed"` |
| `lifecycle` | `object` | required | `lifecycle.status = "failed"` |
| `lifecycle.status` | `"failed"` | required | `lifecycle.status = "failed"` |
| `lifecycle.error` | `string` | required | `lifecycle.status = "failed"` |
| `lifecycle.retryable` | `false` | optional | `lifecycle.status = "failed"` |
| `lifecycle.failureKind` | `"fatal" \| "transient" \| "unknown" \| "rate_limited" \| "overloaded" \| "timeout" \| "exec_failed" \| "output_contract" \| "schema_unmet" \| "max_iterations" \| "child_failed" \| "cancelled" \| "config" \| "outcome_unknown"` | optional | `lifecycle.status = "failed"` |
| `lifecycle.providerFailure` | `object` | optional | `lifecycle.status = "failed"` |
| `lifecycle.providerFailure.class` | `"auth" \| "quota_exhausted" \| "budget_exceeded" \| "misconfigured" \| "rate_limited" \| "overloaded" \| "transient" \| "schema_unmet" \| "unknown"` | required | `lifecycle.status = "failed"` |
| `lifecycle.providerFailure.retryAfterMs` | `integer` | optional | `lifecycle.status = "failed"` |
| `lifecycle.providerFailure.resetAt` | `string` | optional | `lifecycle.status = "failed"` |
| `lifecycle.providerFailure.evidence` | `string` | required | `lifecycle.status = "failed"` |
| `lifecycle.failureProvider` | `string` | optional | `lifecycle.status = "failed"` |
| `lifecycle.failureCredential` | `object` | optional | `lifecycle.status = "failed"; lifecycle.failureCredential.source = "archon"` |
| `lifecycle.failureCredential.vendor` | `string` | required | `lifecycle.status = "failed"; lifecycle.failureCredential.source = "archon"` |
| `lifecycle.failureCredential.source` | `"archon"` | required | `lifecycle.status = "failed"; lifecycle.failureCredential.source = "archon"` |
| `lifecycle.failureCredential.name` | `string` | required | `lifecycle.status = "failed"; lifecycle.failureCredential.source = "archon"` |
| `lifecycle.failureCredential` | `object` | optional | `lifecycle.status = "failed"; lifecycle.failureCredential.source = "native"` |
| `lifecycle.failureCredential.vendor` | `string` | required | `lifecycle.status = "failed"; lifecycle.failureCredential.source = "native"` |
| `lifecycle.failureCredential.source` | `"native"` | required | `lifecycle.status = "failed"; lifecycle.failureCredential.source = "native"` |
| `lifecycle.exitCode` | `number` | optional | `lifecycle.status = "failed"` |
| `lifecycle` | `object` | required | `lifecycle.status = "skipped"` |
| `lifecycle.status` | `"skipped"` | required | `lifecycle.status = "skipped"` |
| `lifecycle.reason` | `"prior_success" \| "when_condition" \| "when_condition_parse_error" \| "trigger_rule" \| "timeout"` | required | `lifecycle.status = "skipped"` |
| `lifecycle.cause` | `object` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition"` |
| `lifecycle.cause.kind` | `"condition"` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition"` |
| `lifecycle.cause.expr` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition"` |
| `lifecycle.cause.boundary` | `object` | optional | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition"` |
| `lifecycle.cause.boundary.includeId` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition"` |
| `lifecycle.cause.boundary.workflow` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition"` |
| `lifecycle.cause` | `object` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition_parse_error"` |
| `lifecycle.cause.kind` | `"condition_parse_error"` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition_parse_error"` |
| `lifecycle.cause.expr` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition_parse_error"` |
| `lifecycle.cause.boundary` | `object` | optional | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition_parse_error"` |
| `lifecycle.cause.boundary.includeId` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition_parse_error"` |
| `lifecycle.cause.boundary.workflow` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition_parse_error"` |
| `lifecycle.cause` | `object` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "timeout"` |
| `lifecycle.cause.kind` | `"timeout"` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "timeout"` |
| `lifecycle.cause.boundary` | `object` | optional | `lifecycle.status = "skipped"; lifecycle.cause.kind = "timeout"` |
| `lifecycle.cause.boundary.includeId` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "timeout"` |
| `lifecycle.cause.boundary.workflow` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "timeout"` |
| `lifecycle.cause` | `object` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_failed"` |
| `lifecycle.cause.kind` | `"upstream_failed"` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_failed"` |
| `lifecycle.cause.origin` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_failed"` |
| `lifecycle.cause.boundary` | `object` | optional | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_failed"` |
| `lifecycle.cause.boundary.includeId` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_failed"` |
| `lifecycle.cause.boundary.workflow` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_failed"` |
| `lifecycle.cause` | `object` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_skipped"` |
| `lifecycle.cause.kind` | `"upstream_skipped"` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_skipped"` |
| `lifecycle.cause.origin` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_skipped"` |
| `lifecycle.cause.boundary` | `object` | optional | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_skipped"` |
| `lifecycle.cause.boundary.includeId` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_skipped"` |
| `lifecycle.cause.boundary.workflow` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_skipped"` |
| `lifecycle` | `object` | required | `lifecycle.status = "suspended"` |
| `lifecycle.status` | `"suspended"` | required | `lifecycle.status = "suspended"` |
| `lifecycle.point` | `"approval" \| "interactive_loop" \| "writeback" \| "child_workflow" \| "fan_out"` | required | `lifecycle.status = "suspended"; lifecycle.point alternative 1` |
| `lifecycle.point` | `"wait"` | required | `lifecycle.status = "suspended"; lifecycle.point alternative 2` |

#### output

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `output` | `object` | optional | — |
| `output.text` | `string` | required | — |
| `output.structured` | `unknown` | optional | — |
| `output.declaredOutputPaths` | `array<array<string>>` | optional | — |
| `output.declaredOutputPaths[]` | `array<string>` | item | — |
| `output.declaredOutputPaths[][]` | `string` | item | — |
| `output.persisted` | `object` | optional | — |
| `output.persisted.text` | `string` | required | — |
| `output.persisted.truncated` | `boolean` | required | — |
| `output.persisted.originalBytes` | `number` | optional | — |
| `output.persisted.spillPath` | `string` | optional | — |

#### diagnostics

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `diagnostics` | `object` | optional | — |
| `diagnostics.iteration` | `number` | optional | — |
| `diagnostics.loopIterations` | `number` | optional | — |
| `diagnostics.outputType` | `string` | optional | — |
| `diagnostics.command` | `string` | optional | — |
| `diagnostics.status` | `string` | optional | — |
| `diagnostics.maxIterations` | `number` | optional | — |
| `diagnostics.sessionSourceNodeId` | `string` | optional | — |
| `diagnostics.sessionForkRequested` | `boolean` | optional | — |
| `diagnostics.sessionForked` | `boolean` | optional | — |
| `diagnostics.sessionForkedNodeId` | `string` | optional | — |
| `diagnostics.sessionDroppedBranches` | `array<string>` | optional | — |
| `diagnostics.sessionDroppedBranches[]` | `string` | item | — |
| `diagnostics.backgroundTasksIncomplete` | `array<string>` | optional | — |
| `diagnostics.backgroundTasksIncomplete[]` | `string` | item | — |
| `diagnostics.childRunId` | `string` | optional | — |
| `diagnostics.childUsage` | `array<object>` | optional | — |
| `diagnostics.childUsage[]` | `object` | item | — |
| `diagnostics.childUsage[].costUsd` | `number` | optional | — |
| `diagnostics.childUsage[].tokens` | `object` | optional | — |
| `diagnostics.childUsage[].tokens.input` | `number` | required | — |
| `diagnostics.childUsage[].tokens.output` | `number` | required | — |
| `diagnostics.childUsage[].tokens.cacheRead` | `number` | optional | — |
| `diagnostics.childUsage[].tokens.cacheWrite` | `number` | optional | — |
| `diagnostics.childUsage[].tokens.cachePartial` | `true` | optional | — |
| `diagnostics.childUsage[].tokens.total` | `number` | optional | — |
| `diagnostics.childUsage[].tokens.cost` | `number` | optional | — |
| `diagnostics.childUsage[].tokensUnknown` | `boolean` | optional | — |
| `diagnostics.childUsage[].childRunId` | `string` | required | — |
| `diagnostics.blockedOnChildRunId` | `string` | optional | — |
| `diagnostics.fanOut` | `boolean` | optional | — |
| `diagnostics.fanOutOutcome` | `object` | optional | — |
| `diagnostics.fanOutOutcome.tally` | `object` | required | — |
| `diagnostics.fanOutOutcome.tally.total` | `integer` | required | — |
| `diagnostics.fanOutOutcome.tally.completed` | `integer` | required | — |
| `diagnostics.fanOutOutcome.tally.failed` | `integer` | required | — |
| `diagnostics.fanOutOutcome.tally.not_started` | `integer` | required | — |
| `diagnostics.fanOutOutcome.tally.cancelled_by_engine` | `integer` | required | — |
| `diagnostics.fanOutOutcome.tally.cancelled_by_workflow` | `integer` | required | — |
| `diagnostics.fanOutOutcome.tally.cancelled_out_of_band` | `integer` | required | — |
| `diagnostics.fanOutOutcome.tally.cancelled_unattributed` | `integer` | required | — |
| `diagnostics.fanOutOutcome.slots` | `array<object>` | required | — |
| `diagnostics.fanOutOutcome.slots[]` | `object` | item | `diagnostics.fanOutOutcome.slots[].outcome = "completed"` |
| `diagnostics.fanOutOutcome.slots[].index` | `integer` | required | `diagnostics.fanOutOutcome.slots[].outcome = "completed"` |
| `diagnostics.fanOutOutcome.slots[].outcome` | `"completed"` | required | `diagnostics.fanOutOutcome.slots[].outcome = "completed"` |
| `diagnostics.fanOutOutcome.slots[].child_run_id` | `string` | required | `diagnostics.fanOutOutcome.slots[].outcome = "completed"` |
| `diagnostics.fanOutOutcome.slots[]` | `object` | item | `diagnostics.fanOutOutcome.slots[].outcome = "failed"` |
| `diagnostics.fanOutOutcome.slots[].index` | `integer` | required | `diagnostics.fanOutOutcome.slots[].outcome = "failed"` |
| `diagnostics.fanOutOutcome.slots[].outcome` | `"failed"` | required | `diagnostics.fanOutOutcome.slots[].outcome = "failed"` |
| `diagnostics.fanOutOutcome.slots[].child_run_id` | `string` | required | `diagnostics.fanOutOutcome.slots[].outcome = "failed"` |
| `diagnostics.fanOutOutcome.slots[].error` | `string` | optional | `diagnostics.fanOutOutcome.slots[].outcome = "failed"` |
| `diagnostics.fanOutOutcome.slots[]` | `object` | item | `diagnostics.fanOutOutcome.slots[].outcome = "not_started"` |
| `diagnostics.fanOutOutcome.slots[].index` | `integer` | required | `diagnostics.fanOutOutcome.slots[].outcome = "not_started"` |
| `diagnostics.fanOutOutcome.slots[].outcome` | `"not_started"` | required | `diagnostics.fanOutOutcome.slots[].outcome = "not_started"` |
| `diagnostics.fanOutOutcome.slots[].error` | `string` | required | `diagnostics.fanOutOutcome.slots[].outcome = "not_started"` |
| `diagnostics.fanOutOutcome.slots[]` | `object` | item | `diagnostics.fanOutOutcome.slots[] alternative 4` |
| `diagnostics.fanOutOutcome.slots[].index` | `integer` | required | `diagnostics.fanOutOutcome.slots[] alternative 4` |
| `diagnostics.fanOutOutcome.slots[].outcome` | `"cancelled_by_engine" \| "cancelled_by_workflow" \| "cancelled_out_of_band" \| "cancelled_unattributed"` | required | `diagnostics.fanOutOutcome.slots[] alternative 4` |
| `diagnostics.fanOutOutcome.slots[].child_run_id` | `string` | required | `diagnostics.fanOutOutcome.slots[] alternative 4` |
| `diagnostics.fanOutOutcome.slots[].cancel_reason` | `"approval_rejected" \| "operator" \| "halt_node" \| "precondition_failed" \| "conversation_reset" \| "fan_out"` | optional | `diagnostics.fanOutOutcome.slots[] alternative 4` |
| `diagnostics.fanOutOutcome.slots[].error` | `string` | optional | `diagnostics.fanOutOutcome.slots[] alternative 4` |
| `diagnostics.identity` | `string` | optional | — |
| `diagnostics.ordinal` | `number` | optional | — |
| `diagnostics.approvalDecision` | `string` | optional | — |
| `diagnostics.expr` | `string` | optional | — |
| `diagnostics.mcpUnavailable` | `object` | optional | — |
| `diagnostics.mcpUnavailable.path` | `string` | required | — |
| `diagnostics.mcpUnavailable.reason` | `"provider_unsupported" \| "config_missing"` | required | — |
| `diagnostics.mcpUnavailable.servers` | `array<string>` | optional | — |
| `diagnostics.mcpUnavailable.servers[]` | `string` | item | — |
| `diagnostics.skillsUnavailable` | `array<object>` | optional | — |
| `diagnostics.skillsUnavailable[]` | `object` | item | — |
| `diagnostics.skillsUnavailable[].name` | `string` | required | — |
| `diagnostics.skillsUnavailable[].reason` | `"provider_unsupported" \| "not_installed"` | required | — |

#### sessionId

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `sessionId` | `string` | optional | — |

#### sessionRecord

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `sessionRecord` | `object` | optional | — |
| `sessionRecord.lineage` | `array<object>` | required | — |
| `sessionRecord.lineage[]` | `object` | item | — |
| `sessionRecord.lineage[].key` | `string` | required | — |
| `sessionRecord.lineage[].sessionId` | `string` | required | — |
| `sessionRecord.lineage[].provider` | `string` | required | — |
| `sessionRecord.lineage[].model` | `string` | optional | — |
| `sessionRecord.resolves` | `array<string>` | optional | — |
| `sessionRecord.resolves[]` | `string` | item | — |

#### sessionExports

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `sessionExports` | `object` | optional | — |
| `sessionExports.*` | `object` | entry | — |
| `sessionExports.*.sessionId` | `string` | required | — |
| `sessionExports.*.provider` | `string` | required | — |
| `sessionExports.*.model` | `string` | optional | — |
| `sessionExports.*.lineage` | `array<object>` | optional | — |
| `sessionExports.*.lineage[]` | `object` | item | — |
| `sessionExports.*.lineage[].key` | `string` | required | — |
| `sessionExports.*.lineage[].sessionId` | `string` | required | — |
| `sessionExports.*.lineage[].provider` | `string` | required | — |
| `sessionExports.*.lineage[].model` | `string` | optional | — |
| `sessionExports.*.resolves` | `array<string>` | optional | — |
| `sessionExports.*.resolves[]` | `string` | item | — |

### Execution metadata

#### runId

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `runId` | `string` | required | — |

#### path

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `path` | `string` | required | — |

#### node

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `node` | `object` | required | `node.kind = "agent"` |
| `node.id` | `string` | required | `node.kind = "agent"` |
| `node.kind` | `"agent"` | required | `node.kind = "agent"` |
| `node.composed` | `object` | optional | `node.kind = "agent"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "agent"` |
| `node.composed.workflow` | `string` | required | `node.kind = "agent"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "agent"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "agent"` |
| `node.source` | `object` | required | `node.kind = "agent"; node.source.kind = "inline"` |
| `node.source.kind` | `"inline"` | required | `node.kind = "agent"; node.source.kind = "inline"` |
| `node.source` | `object` | required | `node.kind = "agent"; node.source.kind = "command"` |
| `node.source.kind` | `"command"` | required | `node.kind = "agent"; node.source.kind = "command"` |
| `node.source.name` | `string` | required | `node.kind = "agent"; node.source.kind = "command"` |
| `node` | `object` | required | `node.kind = "exec"` |
| `node.id` | `string` | required | `node.kind = "exec"` |
| `node.kind` | `"exec"` | required | `node.kind = "exec"` |
| `node.runtime` | `"sh" \| "bun" \| "uv"` | required | `node.kind = "exec"` |
| `node.composed` | `object` | optional | `node.kind = "exec"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "exec"` |
| `node.composed.workflow` | `string` | required | `node.kind = "exec"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "exec"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "exec"` |
| `node` | `object` | required | `node.kind = "loop"` |
| `node.id` | `string` | required | `node.kind = "loop"` |
| `node.kind` | `"loop"` | required | `node.kind = "loop"` |
| `node.composed` | `object` | optional | `node.kind = "loop"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "loop"` |
| `node.composed.workflow` | `string` | required | `node.kind = "loop"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "loop"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "loop"` |
| `node.command` | `string` | optional | `node.kind = "loop"` |
| `node` | `object` | required | `node.kind = "loop_group"` |
| `node.id` | `string` | required | `node.kind = "loop_group"` |
| `node.kind` | `"loop_group"` | required | `node.kind = "loop_group"` |
| `node.composed` | `object` | optional | `node.kind = "loop_group"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "loop_group"` |
| `node.composed.workflow` | `string` | required | `node.kind = "loop_group"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "loop_group"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "loop_group"` |
| `node` | `object` | required | `node.kind = "gate"` |
| `node.id` | `string` | required | `node.kind = "gate"` |
| `node.kind` | `"gate"` | required | `node.kind = "gate"` |
| `node.composed` | `object` | optional | `node.kind = "gate"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "gate"` |
| `node.composed.workflow` | `string` | required | `node.kind = "gate"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "gate"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "gate"` |
| `node` | `object` | required | `node.kind = "halt"` |
| `node.id` | `string` | required | `node.kind = "halt"` |
| `node.kind` | `"halt"` | required | `node.kind = "halt"` |
| `node.composed` | `object` | optional | `node.kind = "halt"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "halt"` |
| `node.composed.workflow` | `string` | required | `node.kind = "halt"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "halt"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "halt"` |
| `node` | `object` | required | `node.kind = "wait"` |
| `node.id` | `string` | required | `node.kind = "wait"` |
| `node.kind` | `"wait"` | required | `node.kind = "wait"` |
| `node.composed` | `object` | optional | `node.kind = "wait"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "wait"` |
| `node.composed.workflow` | `string` | required | `node.kind = "wait"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "wait"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "wait"` |
| `node` | `object` | required | `node.kind = "workflow"` |
| `node.id` | `string` | required | `node.kind = "workflow"` |
| `node.kind` | `"workflow"` | required | `node.kind = "workflow"` |
| `node.composed` | `object` | optional | `node.kind = "workflow"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "workflow"` |
| `node.composed.workflow` | `string` | required | `node.kind = "workflow"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "workflow"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "workflow"` |
| `node.fanOut` | `true` | optional | `node.kind = "workflow"` |
| `node` | `object` | required | `node.kind = "compose_fan_out"` |
| `node.id` | `string` | required | `node.kind = "compose_fan_out"` |
| `node.kind` | `"compose_fan_out"` | required | `node.kind = "compose_fan_out"` |
| `node.composed` | `object` | optional | `node.kind = "compose_fan_out"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "compose_fan_out"` |
| `node.composed.workflow` | `string` | required | `node.kind = "compose_fan_out"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "compose_fan_out"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "compose_fan_out"` |
| `node` | `object` | required | `node.kind = "compose_fan_out_instance"` |
| `node.kind` | `"compose_fan_out_instance"` | required | `node.kind = "compose_fan_out_instance"` |
| `node.id` | `string` | required | `node.kind = "compose_fan_out_instance"` |

#### invocation

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `invocation` | `object` | required | — |
| `invocation.id` | `string` | required | — |
| `invocation.startedAt` | `string` | required | — |
| `invocation.loopPath` | `array<object>` | required | — |
| `invocation.loopPath[]` | `object` | item | — |
| `invocation.loopPath[].groupId` | `string` | required | — |
| `invocation.loopPath[].iteration` | `integer` | required | — |
| `invocation.fanOutPath` | `array<object>` | optional | — |
| `invocation.fanOutPath[]` | `object` | item | — |
| `invocation.fanOutPath[].scope` | `string` | required | — |
| `invocation.fanOutPath[].identity` | `string` | required | — |
| `invocation.checkoutStart` | `object` | optional | `invocation.checkoutStart.kind = "git"` |
| `invocation.checkoutStart.kind` | `"git"` | required | `invocation.checkoutStart.kind = "git"` |
| `invocation.checkoutStart.sampledAt` | `string` | required | `invocation.checkoutStart.kind = "git"` |
| `invocation.checkoutStart.commit` | `string` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.commit alternative 1` |
| `invocation.checkoutStart.commit` | `null` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.commit alternative 2` |
| `invocation.checkoutStart.tree` | `string` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.tree alternative 1` |
| `invocation.checkoutStart.tree` | `null` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.tree alternative 2` |
| `invocation.checkoutStart.worktree` | `object` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "clean"` |
| `invocation.checkoutStart.worktree.status` | `"clean"` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "clean"` |
| `invocation.checkoutStart.worktree` | `object` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.status` | `"dirty"` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.content` | `"complete" \| "incomplete"` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.staged` | `integer` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.unstaged` | `integer` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.untracked` | `integer` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest` | `object` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.pointer` | `object` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.pointer.type` | `"archon_artifact"` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.pointer.run_id` | `string` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.pointer.path` | `string` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.sha256` | `string` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.entries` | `integer` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.cutFromCommit` | `string` | optional | `invocation.checkoutStart.kind = "git"` |
| `invocation.checkoutStart` | `object` | optional | `invocation.checkoutStart.kind = "not_git"` |
| `invocation.checkoutStart.kind` | `"not_git"` | required | `invocation.checkoutStart.kind = "not_git"` |
| `invocation.checkoutStart.sampledAt` | `string` | required | `invocation.checkoutStart.kind = "not_git"` |
| `invocation.checkoutStart` | `object` | optional | `invocation.checkoutStart.kind = "unavailable"` |
| `invocation.checkoutStart.kind` | `"unavailable"` | required | `invocation.checkoutStart.kind = "unavailable"` |
| `invocation.checkoutStart.sampledAt` | `string` | required | `invocation.checkoutStart.kind = "unavailable"` |
| `invocation.checkoutStart.reason` | `"git_failed" \| "unsupported_backend" \| "probe_failed"` | required | `invocation.checkoutStart.kind = "unavailable"` |

#### attempt

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `attempt` | `object` | required | — |
| `attempt.id` | `string` | required | — |
| `attempt.startedAt` | `string` | required | — |
| `attempt.checkoutStart` | `object` | optional | `attempt.checkoutStart.kind = "git"` |
| `attempt.checkoutStart.kind` | `"git"` | required | `attempt.checkoutStart.kind = "git"` |
| `attempt.checkoutStart.sampledAt` | `string` | required | `attempt.checkoutStart.kind = "git"` |
| `attempt.checkoutStart.commit` | `string` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.commit alternative 1` |
| `attempt.checkoutStart.commit` | `null` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.commit alternative 2` |
| `attempt.checkoutStart.tree` | `string` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.tree alternative 1` |
| `attempt.checkoutStart.tree` | `null` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.tree alternative 2` |
| `attempt.checkoutStart.worktree` | `object` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "clean"` |
| `attempt.checkoutStart.worktree.status` | `"clean"` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "clean"` |
| `attempt.checkoutStart.worktree` | `object` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.status` | `"dirty"` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.content` | `"complete" \| "incomplete"` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.staged` | `integer` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.unstaged` | `integer` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.untracked` | `integer` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest` | `object` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.pointer` | `object` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.pointer.type` | `"archon_artifact"` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.pointer.run_id` | `string` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.pointer.path` | `string` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.sha256` | `string` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.entries` | `integer` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.cutFromCommit` | `string` | optional | `attempt.checkoutStart.kind = "git"` |
| `attempt.checkoutStart` | `object` | optional | `attempt.checkoutStart.kind = "not_git"` |
| `attempt.checkoutStart.kind` | `"not_git"` | required | `attempt.checkoutStart.kind = "not_git"` |
| `attempt.checkoutStart.sampledAt` | `string` | required | `attempt.checkoutStart.kind = "not_git"` |
| `attempt.checkoutStart` | `object` | optional | `attempt.checkoutStart.kind = "unavailable"` |
| `attempt.checkoutStart.kind` | `"unavailable"` | required | `attempt.checkoutStart.kind = "unavailable"` |
| `attempt.checkoutStart.sampledAt` | `string` | required | `attempt.checkoutStart.kind = "unavailable"` |
| `attempt.checkoutStart.reason` | `"git_failed" \| "unsupported_backend" \| "probe_failed"` | required | `attempt.checkoutStart.kind = "unavailable"` |

#### binding

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `binding` | `object` | required | — |
| `binding.provider` | `string` | optional | — |
| `binding.credential` | `object` | optional | `binding.credential.source = "archon"` |
| `binding.credential.vendor` | `string` | required | `binding.credential.source = "archon"` |
| `binding.credential.source` | `"archon"` | required | `binding.credential.source = "archon"` |
| `binding.credential.name` | `string` | required | `binding.credential.source = "archon"` |
| `binding.credential` | `object` | optional | `binding.credential.source = "native"` |
| `binding.credential.vendor` | `string` | required | `binding.credential.source = "native"` |
| `binding.credential.source` | `"native"` | required | `binding.credential.source = "native"` |
| `binding.model` | `object` | optional | — |
| `binding.model.requested` | `string` | optional | — |
| `binding.model.resolved` | `object` | required | `binding.model.resolved.source = "provider"` |
| `binding.model.resolved.source` | `"provider"` | required | `binding.model.resolved.source = "provider"` |
| `binding.model.resolved.value` | `string` | required | `binding.model.resolved.source = "provider"` |
| `binding.model.resolved` | `object` | required | `binding.model.resolved.source = "unavailable"` |
| `binding.model.resolved.source` | `"unavailable"` | required | `binding.model.resolved.source = "unavailable"` |
| `binding.model.resolved.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `binding.model.resolved.source = "unavailable"` |
| `binding.tier` | `"small" \| "medium" \| "large"` | optional | — |
| `binding.effort` | `"minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max" \| "ultra" \| "persistent"` | optional | — |
| `binding.sessionPreview` | `string` | optional | — |
| `binding.sessionOrigin` | `"fresh" \| "resumed" \| "resume-failed-cold"` | optional | — |

#### timing

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `timing` | `object` | required | — |
| `timing.startedAt` | `string` | required | — |
| `timing.durationMs` | `number` | optional | — |

#### spend

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `spend` | `object` | required | — |
| `spend.tokens` | `object` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.source` | `"provider"` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value` | `object` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value.input` | `number` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value.output` | `number` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value.cacheRead` | `number` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.cacheWrite` | `number` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.cachePartial` | `true` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.total` | `number` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.cost` | `number` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls` | `array<object>` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[]` | `object` | item | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].responseId` | `string` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].provider` | `string` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].model` | `string` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].input` | `integer` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].output` | `integer` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].cacheRead` | `integer` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].cacheWrite` | `integer` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.callsPartial` | `true` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens` | `object` | required | `spend.tokens.source = "unavailable"` |
| `spend.tokens.source` | `"unavailable"` | required | `spend.tokens.source = "unavailable"` |
| `spend.tokens.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `spend.tokens.source = "unavailable"` |
| `spend.costUsd` | `object` | required | `spend.costUsd.source = "provider"` |
| `spend.costUsd.source` | `"provider"` | required | `spend.costUsd.source = "provider"` |
| `spend.costUsd.value` | `number` | required | `spend.costUsd.source = "provider"` |
| `spend.costUsd.partial` | `true` | optional | `spend.costUsd.source = "provider"` |
| `spend.costUsd` | `object` | required | `spend.costUsd.source = "unavailable"` |
| `spend.costUsd.source` | `"unavailable"` | required | `spend.costUsd.source = "unavailable"` |
| `spend.costUsd.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `spend.costUsd.source = "unavailable"` |
| `spend.stopReason` | `object` | required | `spend.stopReason.source = "provider"` |
| `spend.stopReason.source` | `"provider"` | required | `spend.stopReason.source = "provider"` |
| `spend.stopReason.value` | `string` | required | `spend.stopReason.source = "provider"` |
| `spend.stopReason` | `object` | required | `spend.stopReason.source = "unavailable"` |
| `spend.stopReason.source` | `"unavailable"` | required | `spend.stopReason.source = "unavailable"` |
| `spend.stopReason.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `spend.stopReason.source = "unavailable"` |
| `spend.numTurns` | `object` | required | `spend.numTurns.source = "provider"` |
| `spend.numTurns.source` | `"provider"` | required | `spend.numTurns.source = "provider"` |
| `spend.numTurns.value` | `number` | required | `spend.numTurns.source = "provider"` |
| `spend.numTurns` | `object` | required | `spend.numTurns.source = "unavailable"` |
| `spend.numTurns.source` | `"unavailable"` | required | `spend.numTurns.source = "unavailable"` |
| `spend.numTurns.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `spend.numTurns.source = "unavailable"` |

#### accounting

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `accounting` | `"node" \| "aggregate" \| "instance" \| "amendment"` | required | — |

#### lifecycle

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `lifecycle` | `object` | required | `lifecycle.status = "started"` |
| `lifecycle.status` | `"started"` | required | `lifecycle.status = "started"` |
| `lifecycle` | `object` | required | `lifecycle.status = "completed"` |
| `lifecycle.status` | `"completed"` | required | `lifecycle.status = "completed"` |
| `lifecycle` | `object` | required | `lifecycle.status = "failed"` |
| `lifecycle.status` | `"failed"` | required | `lifecycle.status = "failed"` |
| `lifecycle.error` | `string` | required | `lifecycle.status = "failed"` |
| `lifecycle.retryable` | `false` | optional | `lifecycle.status = "failed"` |
| `lifecycle.failureKind` | `"fatal" \| "transient" \| "unknown" \| "rate_limited" \| "overloaded" \| "timeout" \| "exec_failed" \| "output_contract" \| "schema_unmet" \| "max_iterations" \| "child_failed" \| "cancelled" \| "config" \| "outcome_unknown"` | optional | `lifecycle.status = "failed"` |
| `lifecycle.providerFailure` | `object` | optional | `lifecycle.status = "failed"` |
| `lifecycle.providerFailure.class` | `"auth" \| "quota_exhausted" \| "budget_exceeded" \| "misconfigured" \| "rate_limited" \| "overloaded" \| "transient" \| "schema_unmet" \| "unknown"` | required | `lifecycle.status = "failed"` |
| `lifecycle.providerFailure.retryAfterMs` | `integer` | optional | `lifecycle.status = "failed"` |
| `lifecycle.providerFailure.resetAt` | `string` | optional | `lifecycle.status = "failed"` |
| `lifecycle.providerFailure.evidence` | `string` | required | `lifecycle.status = "failed"` |
| `lifecycle.failureProvider` | `string` | optional | `lifecycle.status = "failed"` |
| `lifecycle.failureCredential` | `object` | optional | `lifecycle.status = "failed"; lifecycle.failureCredential.source = "archon"` |
| `lifecycle.failureCredential.vendor` | `string` | required | `lifecycle.status = "failed"; lifecycle.failureCredential.source = "archon"` |
| `lifecycle.failureCredential.source` | `"archon"` | required | `lifecycle.status = "failed"; lifecycle.failureCredential.source = "archon"` |
| `lifecycle.failureCredential.name` | `string` | required | `lifecycle.status = "failed"; lifecycle.failureCredential.source = "archon"` |
| `lifecycle.failureCredential` | `object` | optional | `lifecycle.status = "failed"; lifecycle.failureCredential.source = "native"` |
| `lifecycle.failureCredential.vendor` | `string` | required | `lifecycle.status = "failed"; lifecycle.failureCredential.source = "native"` |
| `lifecycle.failureCredential.source` | `"native"` | required | `lifecycle.status = "failed"; lifecycle.failureCredential.source = "native"` |
| `lifecycle.exitCode` | `number` | optional | `lifecycle.status = "failed"` |
| `lifecycle` | `object` | required | `lifecycle.status = "skipped"` |
| `lifecycle.status` | `"skipped"` | required | `lifecycle.status = "skipped"` |
| `lifecycle.reason` | `"prior_success" \| "when_condition" \| "when_condition_parse_error" \| "trigger_rule" \| "timeout"` | required | `lifecycle.status = "skipped"` |
| `lifecycle.cause` | `object` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition"` |
| `lifecycle.cause.kind` | `"condition"` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition"` |
| `lifecycle.cause.expr` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition"` |
| `lifecycle.cause.boundary` | `object` | optional | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition"` |
| `lifecycle.cause.boundary.includeId` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition"` |
| `lifecycle.cause.boundary.workflow` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition"` |
| `lifecycle.cause` | `object` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition_parse_error"` |
| `lifecycle.cause.kind` | `"condition_parse_error"` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition_parse_error"` |
| `lifecycle.cause.expr` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition_parse_error"` |
| `lifecycle.cause.boundary` | `object` | optional | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition_parse_error"` |
| `lifecycle.cause.boundary.includeId` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition_parse_error"` |
| `lifecycle.cause.boundary.workflow` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "condition_parse_error"` |
| `lifecycle.cause` | `object` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "timeout"` |
| `lifecycle.cause.kind` | `"timeout"` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "timeout"` |
| `lifecycle.cause.boundary` | `object` | optional | `lifecycle.status = "skipped"; lifecycle.cause.kind = "timeout"` |
| `lifecycle.cause.boundary.includeId` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "timeout"` |
| `lifecycle.cause.boundary.workflow` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "timeout"` |
| `lifecycle.cause` | `object` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_failed"` |
| `lifecycle.cause.kind` | `"upstream_failed"` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_failed"` |
| `lifecycle.cause.origin` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_failed"` |
| `lifecycle.cause.boundary` | `object` | optional | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_failed"` |
| `lifecycle.cause.boundary.includeId` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_failed"` |
| `lifecycle.cause.boundary.workflow` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_failed"` |
| `lifecycle.cause` | `object` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_skipped"` |
| `lifecycle.cause.kind` | `"upstream_skipped"` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_skipped"` |
| `lifecycle.cause.origin` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_skipped"` |
| `lifecycle.cause.boundary` | `object` | optional | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_skipped"` |
| `lifecycle.cause.boundary.includeId` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_skipped"` |
| `lifecycle.cause.boundary.workflow` | `string` | required | `lifecycle.status = "skipped"; lifecycle.cause.kind = "upstream_skipped"` |
| `lifecycle` | `object` | required | `lifecycle.status = "suspended"` |
| `lifecycle.status` | `"suspended"` | required | `lifecycle.status = "suspended"` |
| `lifecycle.point` | `"approval" \| "interactive_loop" \| "writeback" \| "child_workflow" \| "fan_out"` | required | `lifecycle.status = "suspended"; lifecycle.point alternative 1` |
| `lifecycle.point` | `"wait"` | required | `lifecycle.status = "suspended"; lifecycle.point alternative 2` |

### Cache record

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `runId` | `string` | required | — |
| `path` | `string` | required | — |
| `node` | `object` | required | `node.kind = "agent"` |
| `node.id` | `string` | required | `node.kind = "agent"` |
| `node.kind` | `"agent"` | required | `node.kind = "agent"` |
| `node.composed` | `object` | optional | `node.kind = "agent"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "agent"` |
| `node.composed.workflow` | `string` | required | `node.kind = "agent"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "agent"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "agent"` |
| `node.source` | `object` | required | `node.kind = "agent"; node.source.kind = "inline"` |
| `node.source.kind` | `"inline"` | required | `node.kind = "agent"; node.source.kind = "inline"` |
| `node.source` | `object` | required | `node.kind = "agent"; node.source.kind = "command"` |
| `node.source.kind` | `"command"` | required | `node.kind = "agent"; node.source.kind = "command"` |
| `node.source.name` | `string` | required | `node.kind = "agent"; node.source.kind = "command"` |
| `node` | `object` | required | `node.kind = "exec"` |
| `node.id` | `string` | required | `node.kind = "exec"` |
| `node.kind` | `"exec"` | required | `node.kind = "exec"` |
| `node.runtime` | `"sh" \| "bun" \| "uv"` | required | `node.kind = "exec"` |
| `node.composed` | `object` | optional | `node.kind = "exec"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "exec"` |
| `node.composed.workflow` | `string` | required | `node.kind = "exec"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "exec"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "exec"` |
| `node` | `object` | required | `node.kind = "loop"` |
| `node.id` | `string` | required | `node.kind = "loop"` |
| `node.kind` | `"loop"` | required | `node.kind = "loop"` |
| `node.composed` | `object` | optional | `node.kind = "loop"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "loop"` |
| `node.composed.workflow` | `string` | required | `node.kind = "loop"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "loop"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "loop"` |
| `node.command` | `string` | optional | `node.kind = "loop"` |
| `node` | `object` | required | `node.kind = "loop_group"` |
| `node.id` | `string` | required | `node.kind = "loop_group"` |
| `node.kind` | `"loop_group"` | required | `node.kind = "loop_group"` |
| `node.composed` | `object` | optional | `node.kind = "loop_group"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "loop_group"` |
| `node.composed.workflow` | `string` | required | `node.kind = "loop_group"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "loop_group"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "loop_group"` |
| `node` | `object` | required | `node.kind = "gate"` |
| `node.id` | `string` | required | `node.kind = "gate"` |
| `node.kind` | `"gate"` | required | `node.kind = "gate"` |
| `node.composed` | `object` | optional | `node.kind = "gate"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "gate"` |
| `node.composed.workflow` | `string` | required | `node.kind = "gate"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "gate"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "gate"` |
| `node` | `object` | required | `node.kind = "halt"` |
| `node.id` | `string` | required | `node.kind = "halt"` |
| `node.kind` | `"halt"` | required | `node.kind = "halt"` |
| `node.composed` | `object` | optional | `node.kind = "halt"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "halt"` |
| `node.composed.workflow` | `string` | required | `node.kind = "halt"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "halt"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "halt"` |
| `node` | `object` | required | `node.kind = "wait"` |
| `node.id` | `string` | required | `node.kind = "wait"` |
| `node.kind` | `"wait"` | required | `node.kind = "wait"` |
| `node.composed` | `object` | optional | `node.kind = "wait"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "wait"` |
| `node.composed.workflow` | `string` | required | `node.kind = "wait"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "wait"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "wait"` |
| `node` | `object` | required | `node.kind = "workflow"` |
| `node.id` | `string` | required | `node.kind = "workflow"` |
| `node.kind` | `"workflow"` | required | `node.kind = "workflow"` |
| `node.composed` | `object` | optional | `node.kind = "workflow"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "workflow"` |
| `node.composed.workflow` | `string` | required | `node.kind = "workflow"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "workflow"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "workflow"` |
| `node.fanOut` | `true` | optional | `node.kind = "workflow"` |
| `node` | `object` | required | `node.kind = "compose_fan_out"` |
| `node.id` | `string` | required | `node.kind = "compose_fan_out"` |
| `node.kind` | `"compose_fan_out"` | required | `node.kind = "compose_fan_out"` |
| `node.composed` | `object` | optional | `node.kind = "compose_fan_out"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "compose_fan_out"` |
| `node.composed.workflow` | `string` | required | `node.kind = "compose_fan_out"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "compose_fan_out"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "compose_fan_out"` |
| `node` | `object` | required | `node.kind = "compose_fan_out_instance"` |
| `node.kind` | `"compose_fan_out_instance"` | required | `node.kind = "compose_fan_out_instance"` |
| `node.id` | `string` | required | `node.kind = "compose_fan_out_instance"` |
| `cache` | `object` | required | `cache.action = "replayed"` |
| `cache.action` | `"replayed"` | required | `cache.action = "replayed"` |
| `cache.output` | `object` | required | `cache.action = "replayed"` |
| `cache.output.text` | `string` | required | `cache.action = "replayed"` |
| `cache.output.structured` | `unknown` | optional | `cache.action = "replayed"` |
| `cache.output.declaredOutputPaths` | `array<array<string>>` | optional | `cache.action = "replayed"` |
| `cache.output.declaredOutputPaths[]` | `array<string>` | item | `cache.action = "replayed"` |
| `cache.output.declaredOutputPaths[][]` | `string` | item | `cache.action = "replayed"` |
| `cache.output.persisted` | `object` | optional | `cache.action = "replayed"` |
| `cache.output.persisted.text` | `string` | required | `cache.action = "replayed"` |
| `cache.output.persisted.truncated` | `boolean` | required | `cache.action = "replayed"` |
| `cache.output.persisted.originalBytes` | `number` | optional | `cache.action = "replayed"` |
| `cache.output.persisted.spillPath` | `string` | optional | `cache.action = "replayed"` |
| `cache` | `object` | required | `cache.action = "reset"` |
| `cache.action` | `"reset"` | required | `cache.action = "reset"` |
| `cache.prior` | `object` | required | `cache.action = "reset"` |
| `cache.prior.text` | `string` | required | `cache.action = "reset"` |
| `cache.prior.structured` | `unknown` | optional | `cache.action = "reset"` |
| `cache.prior.declaredOutputPaths` | `array<array<string>>` | optional | `cache.action = "reset"` |
| `cache.prior.declaredOutputPaths[]` | `array<string>` | item | `cache.action = "reset"` |
| `cache.prior.declaredOutputPaths[][]` | `string` | item | `cache.action = "reset"` |
| `cache.prior.persisted` | `object` | optional | `cache.action = "reset"` |
| `cache.prior.persisted.text` | `string` | required | `cache.action = "reset"` |
| `cache.prior.persisted.truncated` | `boolean` | required | `cache.action = "reset"` |
| `cache.prior.persisted.originalBytes` | `number` | optional | `cache.action = "reset"` |
| `cache.prior.persisted.spillPath` | `string` | optional | `cache.action = "reset"` |
| `cache` | `object` | required | `cache.action = "invalidated"` |
| `cache.action` | `"invalidated"` | required | `cache.action = "invalidated"` |
| `cache.prior` | `object` | required | `cache.action = "invalidated"` |
| `cache.prior.text` | `string` | required | `cache.action = "invalidated"` |
| `cache.prior.structured` | `unknown` | optional | `cache.action = "invalidated"` |
| `cache.prior.declaredOutputPaths` | `array<array<string>>` | optional | `cache.action = "invalidated"` |
| `cache.prior.declaredOutputPaths[]` | `array<string>` | item | `cache.action = "invalidated"` |
| `cache.prior.declaredOutputPaths[][]` | `string` | item | `cache.action = "invalidated"` |
| `cache.prior.persisted` | `object` | optional | `cache.action = "invalidated"` |
| `cache.prior.persisted.text` | `string` | required | `cache.action = "invalidated"` |
| `cache.prior.persisted.truncated` | `boolean` | required | `cache.action = "invalidated"` |
| `cache.prior.persisted.originalBytes` | `number` | optional | `cache.action = "invalidated"` |
| `cache.prior.persisted.spillPath` | `string` | optional | `cache.action = "invalidated"` |
| `cache.invalidatingDeps` | `array<string>` | required | `cache.action = "invalidated"` |
| `cache.invalidatingDeps[]` | `string` | item | `cache.action = "invalidated"` |

### Persisted event data

| Field path | Type / values | Presence | Alternative |
| --- | --- | --- | --- |
| `node` | `object` | optional | `node.kind = "agent"` |
| `node.id` | `string` | required | `node.kind = "agent"` |
| `node.kind` | `"agent"` | required | `node.kind = "agent"` |
| `node.composed` | `object` | optional | `node.kind = "agent"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "agent"` |
| `node.composed.workflow` | `string` | required | `node.kind = "agent"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "agent"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "agent"` |
| `node.source` | `object` | required | `node.kind = "agent"; node.source.kind = "inline"` |
| `node.source.kind` | `"inline"` | required | `node.kind = "agent"; node.source.kind = "inline"` |
| `node.source` | `object` | required | `node.kind = "agent"; node.source.kind = "command"` |
| `node.source.kind` | `"command"` | required | `node.kind = "agent"; node.source.kind = "command"` |
| `node.source.name` | `string` | required | `node.kind = "agent"; node.source.kind = "command"` |
| `node` | `object` | optional | `node.kind = "exec"` |
| `node.id` | `string` | required | `node.kind = "exec"` |
| `node.kind` | `"exec"` | required | `node.kind = "exec"` |
| `node.runtime` | `"sh" \| "bun" \| "uv"` | required | `node.kind = "exec"` |
| `node.composed` | `object` | optional | `node.kind = "exec"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "exec"` |
| `node.composed.workflow` | `string` | required | `node.kind = "exec"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "exec"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "exec"` |
| `node` | `object` | optional | `node.kind = "loop"` |
| `node.id` | `string` | required | `node.kind = "loop"` |
| `node.kind` | `"loop"` | required | `node.kind = "loop"` |
| `node.composed` | `object` | optional | `node.kind = "loop"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "loop"` |
| `node.composed.workflow` | `string` | required | `node.kind = "loop"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "loop"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "loop"` |
| `node.command` | `string` | optional | `node.kind = "loop"` |
| `node` | `object` | optional | `node.kind = "loop_group"` |
| `node.id` | `string` | required | `node.kind = "loop_group"` |
| `node.kind` | `"loop_group"` | required | `node.kind = "loop_group"` |
| `node.composed` | `object` | optional | `node.kind = "loop_group"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "loop_group"` |
| `node.composed.workflow` | `string` | required | `node.kind = "loop_group"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "loop_group"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "loop_group"` |
| `node` | `object` | optional | `node.kind = "gate"` |
| `node.id` | `string` | required | `node.kind = "gate"` |
| `node.kind` | `"gate"` | required | `node.kind = "gate"` |
| `node.composed` | `object` | optional | `node.kind = "gate"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "gate"` |
| `node.composed.workflow` | `string` | required | `node.kind = "gate"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "gate"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "gate"` |
| `node` | `object` | optional | `node.kind = "halt"` |
| `node.id` | `string` | required | `node.kind = "halt"` |
| `node.kind` | `"halt"` | required | `node.kind = "halt"` |
| `node.composed` | `object` | optional | `node.kind = "halt"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "halt"` |
| `node.composed.workflow` | `string` | required | `node.kind = "halt"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "halt"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "halt"` |
| `node` | `object` | optional | `node.kind = "wait"` |
| `node.id` | `string` | required | `node.kind = "wait"` |
| `node.kind` | `"wait"` | required | `node.kind = "wait"` |
| `node.composed` | `object` | optional | `node.kind = "wait"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "wait"` |
| `node.composed.workflow` | `string` | required | `node.kind = "wait"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "wait"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "wait"` |
| `node` | `object` | optional | `node.kind = "workflow"` |
| `node.id` | `string` | required | `node.kind = "workflow"` |
| `node.kind` | `"workflow"` | required | `node.kind = "workflow"` |
| `node.composed` | `object` | optional | `node.kind = "workflow"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "workflow"` |
| `node.composed.workflow` | `string` | required | `node.kind = "workflow"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "workflow"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "workflow"` |
| `node.fanOut` | `true` | optional | `node.kind = "workflow"` |
| `node` | `object` | optional | `node.kind = "compose_fan_out"` |
| `node.id` | `string` | required | `node.kind = "compose_fan_out"` |
| `node.kind` | `"compose_fan_out"` | required | `node.kind = "compose_fan_out"` |
| `node.composed` | `object` | optional | `node.kind = "compose_fan_out"` |
| `node.composed.nodeId` | `string` | required | `node.kind = "compose_fan_out"` |
| `node.composed.workflow` | `string` | required | `node.kind = "compose_fan_out"` |
| `node.composed.includes` | `array<string>` | required | `node.kind = "compose_fan_out"` |
| `node.composed.includes[]` | `string` | item | `node.kind = "compose_fan_out"` |
| `node` | `object` | optional | `node.kind = "compose_fan_out_instance"` |
| `node.kind` | `"compose_fan_out_instance"` | required | `node.kind = "compose_fan_out_instance"` |
| `node.id` | `string` | required | `node.kind = "compose_fan_out_instance"` |
| `invocation` | `object` | optional | — |
| `invocation.id` | `string` | required | — |
| `invocation.startedAt` | `string` | required | — |
| `invocation.loopPath` | `array<object>` | required | — |
| `invocation.loopPath[]` | `object` | item | — |
| `invocation.loopPath[].groupId` | `string` | required | — |
| `invocation.loopPath[].iteration` | `integer` | required | — |
| `invocation.fanOutPath` | `array<object>` | optional | — |
| `invocation.fanOutPath[]` | `object` | item | — |
| `invocation.fanOutPath[].scope` | `string` | required | — |
| `invocation.fanOutPath[].identity` | `string` | required | — |
| `invocation.checkoutStart` | `object` | optional | `invocation.checkoutStart.kind = "git"` |
| `invocation.checkoutStart.kind` | `"git"` | required | `invocation.checkoutStart.kind = "git"` |
| `invocation.checkoutStart.sampledAt` | `string` | required | `invocation.checkoutStart.kind = "git"` |
| `invocation.checkoutStart.commit` | `string` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.commit alternative 1` |
| `invocation.checkoutStart.commit` | `null` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.commit alternative 2` |
| `invocation.checkoutStart.tree` | `string` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.tree alternative 1` |
| `invocation.checkoutStart.tree` | `null` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.tree alternative 2` |
| `invocation.checkoutStart.worktree` | `object` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "clean"` |
| `invocation.checkoutStart.worktree.status` | `"clean"` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "clean"` |
| `invocation.checkoutStart.worktree` | `object` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.status` | `"dirty"` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.content` | `"complete" \| "incomplete"` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.staged` | `integer` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.unstaged` | `integer` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.untracked` | `integer` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest` | `object` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.pointer` | `object` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.pointer.type` | `"archon_artifact"` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.pointer.run_id` | `string` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.pointer.path` | `string` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.sha256` | `string` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.worktree.manifest.entries` | `integer` | required | `invocation.checkoutStart.kind = "git"; invocation.checkoutStart.worktree.status = "dirty"` |
| `invocation.checkoutStart.cutFromCommit` | `string` | optional | `invocation.checkoutStart.kind = "git"` |
| `invocation.checkoutStart` | `object` | optional | `invocation.checkoutStart.kind = "not_git"` |
| `invocation.checkoutStart.kind` | `"not_git"` | required | `invocation.checkoutStart.kind = "not_git"` |
| `invocation.checkoutStart.sampledAt` | `string` | required | `invocation.checkoutStart.kind = "not_git"` |
| `invocation.checkoutStart` | `object` | optional | `invocation.checkoutStart.kind = "unavailable"` |
| `invocation.checkoutStart.kind` | `"unavailable"` | required | `invocation.checkoutStart.kind = "unavailable"` |
| `invocation.checkoutStart.sampledAt` | `string` | required | `invocation.checkoutStart.kind = "unavailable"` |
| `invocation.checkoutStart.reason` | `"git_failed" \| "unsupported_backend" \| "probe_failed"` | required | `invocation.checkoutStart.kind = "unavailable"` |
| `attempt` | `object` | optional | — |
| `attempt.id` | `string` | required | — |
| `attempt.startedAt` | `string` | required | — |
| `attempt.checkoutStart` | `object` | optional | `attempt.checkoutStart.kind = "git"` |
| `attempt.checkoutStart.kind` | `"git"` | required | `attempt.checkoutStart.kind = "git"` |
| `attempt.checkoutStart.sampledAt` | `string` | required | `attempt.checkoutStart.kind = "git"` |
| `attempt.checkoutStart.commit` | `string` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.commit alternative 1` |
| `attempt.checkoutStart.commit` | `null` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.commit alternative 2` |
| `attempt.checkoutStart.tree` | `string` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.tree alternative 1` |
| `attempt.checkoutStart.tree` | `null` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.tree alternative 2` |
| `attempt.checkoutStart.worktree` | `object` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "clean"` |
| `attempt.checkoutStart.worktree.status` | `"clean"` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "clean"` |
| `attempt.checkoutStart.worktree` | `object` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.status` | `"dirty"` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.content` | `"complete" \| "incomplete"` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.staged` | `integer` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.unstaged` | `integer` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.untracked` | `integer` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest` | `object` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.pointer` | `object` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.pointer.type` | `"archon_artifact"` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.pointer.run_id` | `string` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.pointer.path` | `string` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.sha256` | `string` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.worktree.manifest.entries` | `integer` | required | `attempt.checkoutStart.kind = "git"; attempt.checkoutStart.worktree.status = "dirty"` |
| `attempt.checkoutStart.cutFromCommit` | `string` | optional | `attempt.checkoutStart.kind = "git"` |
| `attempt.checkoutStart` | `object` | optional | `attempt.checkoutStart.kind = "not_git"` |
| `attempt.checkoutStart.kind` | `"not_git"` | required | `attempt.checkoutStart.kind = "not_git"` |
| `attempt.checkoutStart.sampledAt` | `string` | required | `attempt.checkoutStart.kind = "not_git"` |
| `attempt.checkoutStart` | `object` | optional | `attempt.checkoutStart.kind = "unavailable"` |
| `attempt.checkoutStart.kind` | `"unavailable"` | required | `attempt.checkoutStart.kind = "unavailable"` |
| `attempt.checkoutStart.sampledAt` | `string` | required | `attempt.checkoutStart.kind = "unavailable"` |
| `attempt.checkoutStart.reason` | `"git_failed" \| "unsupported_backend" \| "probe_failed"` | required | `attempt.checkoutStart.kind = "unavailable"` |
| `binding` | `object` | optional | — |
| `binding.provider` | `string` | optional | — |
| `binding.credential` | `object` | optional | `binding.credential.source = "archon"` |
| `binding.credential.vendor` | `string` | required | `binding.credential.source = "archon"` |
| `binding.credential.source` | `"archon"` | required | `binding.credential.source = "archon"` |
| `binding.credential.name` | `string` | required | `binding.credential.source = "archon"` |
| `binding.credential` | `object` | optional | `binding.credential.source = "native"` |
| `binding.credential.vendor` | `string` | required | `binding.credential.source = "native"` |
| `binding.credential.source` | `"native"` | required | `binding.credential.source = "native"` |
| `binding.model` | `object` | optional | — |
| `binding.model.requested` | `string` | optional | — |
| `binding.model.resolved` | `object` | required | `binding.model.resolved.source = "provider"` |
| `binding.model.resolved.source` | `"provider"` | required | `binding.model.resolved.source = "provider"` |
| `binding.model.resolved.value` | `string` | required | `binding.model.resolved.source = "provider"` |
| `binding.model.resolved` | `object` | required | `binding.model.resolved.source = "unavailable"` |
| `binding.model.resolved.source` | `"unavailable"` | required | `binding.model.resolved.source = "unavailable"` |
| `binding.model.resolved.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `binding.model.resolved.source = "unavailable"` |
| `binding.tier` | `"small" \| "medium" \| "large"` | optional | — |
| `binding.effort` | `"minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max" \| "ultra" \| "persistent"` | optional | — |
| `binding.sessionPreview` | `string` | optional | — |
| `binding.sessionOrigin` | `"fresh" \| "resumed" \| "resume-failed-cold"` | optional | — |
| `timing` | `object` | optional | — |
| `timing.startedAt` | `string` | required | — |
| `timing.durationMs` | `number` | optional | — |
| `spend` | `object` | optional | — |
| `spend.tokens` | `object` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.source` | `"provider"` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value` | `object` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value.input` | `number` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value.output` | `number` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value.cacheRead` | `number` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.cacheWrite` | `number` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.cachePartial` | `true` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.total` | `number` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.cost` | `number` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls` | `array<object>` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[]` | `object` | item | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].responseId` | `string` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].provider` | `string` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].model` | `string` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].input` | `integer` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].output` | `integer` | required | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].cacheRead` | `integer` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.calls[].cacheWrite` | `integer` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens.value.callsPartial` | `true` | optional | `spend.tokens.source = "provider"` |
| `spend.tokens` | `object` | required | `spend.tokens.source = "unavailable"` |
| `spend.tokens.source` | `"unavailable"` | required | `spend.tokens.source = "unavailable"` |
| `spend.tokens.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `spend.tokens.source = "unavailable"` |
| `spend.costUsd` | `object` | required | `spend.costUsd.source = "provider"` |
| `spend.costUsd.source` | `"provider"` | required | `spend.costUsd.source = "provider"` |
| `spend.costUsd.value` | `number` | required | `spend.costUsd.source = "provider"` |
| `spend.costUsd.partial` | `true` | optional | `spend.costUsd.source = "provider"` |
| `spend.costUsd` | `object` | required | `spend.costUsd.source = "unavailable"` |
| `spend.costUsd.source` | `"unavailable"` | required | `spend.costUsd.source = "unavailable"` |
| `spend.costUsd.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `spend.costUsd.source = "unavailable"` |
| `spend.stopReason` | `object` | required | `spend.stopReason.source = "provider"` |
| `spend.stopReason.source` | `"provider"` | required | `spend.stopReason.source = "provider"` |
| `spend.stopReason.value` | `string` | required | `spend.stopReason.source = "provider"` |
| `spend.stopReason` | `object` | required | `spend.stopReason.source = "unavailable"` |
| `spend.stopReason.source` | `"unavailable"` | required | `spend.stopReason.source = "unavailable"` |
| `spend.stopReason.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `spend.stopReason.source = "unavailable"` |
| `spend.numTurns` | `object` | required | `spend.numTurns.source = "provider"` |
| `spend.numTurns.source` | `"provider"` | required | `spend.numTurns.source = "provider"` |
| `spend.numTurns.value` | `number` | required | `spend.numTurns.source = "provider"` |
| `spend.numTurns` | `object` | required | `spend.numTurns.source = "unavailable"` |
| `spend.numTurns.source` | `"unavailable"` | required | `spend.numTurns.source = "unavailable"` |
| `spend.numTurns.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `spend.numTurns.source = "unavailable"` |
| `accounting` | `"node" \| "aggregate" \| "instance" \| "amendment"` | optional | — |
| `type` | `string` | optional | — |
| `command` | `string` | optional | `command alternative 1` |
| `command` | `null` | optional | `command alternative 2` |
| `runtime` | `string` | optional | — |
| `provider` | `string` | optional | — |
| `model` | `string` | optional | — |
| `tier` | `"small" \| "medium" \| "large"` | optional | — |
| `effort` | `"minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max" \| "ultra" \| "persistent"` | optional | — |
| `duration_ms` | `number` | optional | — |
| `tokens` | `object` | optional | — |
| `tokens.input` | `number` | required | — |
| `tokens.output` | `number` | required | — |
| `tokens.cacheRead` | `number` | optional | — |
| `tokens.cacheWrite` | `number` | optional | — |
| `tokens.cachePartial` | `true` | optional | — |
| `tokens.total` | `number` | optional | — |
| `tokens.cost` | `number` | optional | — |
| `tokens.calls` | `array<object>` | optional | — |
| `tokens.calls[]` | `object` | item | — |
| `tokens.calls[].responseId` | `string` | optional | — |
| `tokens.calls[].provider` | `string` | optional | — |
| `tokens.calls[].model` | `string` | optional | — |
| `tokens.calls[].input` | `integer` | required | — |
| `tokens.calls[].output` | `integer` | required | — |
| `tokens.calls[].cacheRead` | `integer` | optional | — |
| `tokens.calls[].cacheWrite` | `integer` | optional | — |
| `tokens.callsPartial` | `true` | optional | — |
| `cost_usd` | `number` | optional | — |
| `loopBaseline` | `object` | optional | — |
| `loopBaseline.tokens` | `object` | required | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.source` | `"provider"` | required | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value` | `object` | required | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.input` | `number` | required | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.output` | `number` | required | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.cacheRead` | `number` | optional | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.cacheWrite` | `number` | optional | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.cachePartial` | `true` | optional | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.total` | `number` | optional | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.cost` | `number` | optional | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.calls` | `array<object>` | optional | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.calls[]` | `object` | item | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.calls[].responseId` | `string` | optional | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.calls[].provider` | `string` | optional | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.calls[].model` | `string` | optional | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.calls[].input` | `integer` | required | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.calls[].output` | `integer` | required | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.calls[].cacheRead` | `integer` | optional | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.calls[].cacheWrite` | `integer` | optional | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens.value.callsPartial` | `true` | optional | `loopBaseline.tokens.source = "provider"` |
| `loopBaseline.tokens` | `object` | required | `loopBaseline.tokens.source = "unavailable"` |
| `loopBaseline.tokens.source` | `"unavailable"` | required | `loopBaseline.tokens.source = "unavailable"` |
| `loopBaseline.tokens.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `loopBaseline.tokens.source = "unavailable"` |
| `loopBaseline.costUsd` | `object` | required | `loopBaseline.costUsd.source = "provider"` |
| `loopBaseline.costUsd.source` | `"provider"` | required | `loopBaseline.costUsd.source = "provider"` |
| `loopBaseline.costUsd.value` | `number` | required | `loopBaseline.costUsd.source = "provider"` |
| `loopBaseline.costUsd.partial` | `true` | optional | `loopBaseline.costUsd.source = "provider"` |
| `loopBaseline.costUsd` | `object` | required | `loopBaseline.costUsd.source = "unavailable"` |
| `loopBaseline.costUsd.source` | `"unavailable"` | required | `loopBaseline.costUsd.source = "unavailable"` |
| `loopBaseline.costUsd.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `loopBaseline.costUsd.source = "unavailable"` |
| `loopBaseline.stopReason` | `object` | required | `loopBaseline.stopReason.source = "provider"` |
| `loopBaseline.stopReason.source` | `"provider"` | required | `loopBaseline.stopReason.source = "provider"` |
| `loopBaseline.stopReason.value` | `string` | required | `loopBaseline.stopReason.source = "provider"` |
| `loopBaseline.stopReason` | `object` | required | `loopBaseline.stopReason.source = "unavailable"` |
| `loopBaseline.stopReason.source` | `"unavailable"` | required | `loopBaseline.stopReason.source = "unavailable"` |
| `loopBaseline.stopReason.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `loopBaseline.stopReason.source = "unavailable"` |
| `loopBaseline.numTurns` | `object` | required | `loopBaseline.numTurns.source = "provider"` |
| `loopBaseline.numTurns.source` | `"provider"` | required | `loopBaseline.numTurns.source = "provider"` |
| `loopBaseline.numTurns.value` | `number` | required | `loopBaseline.numTurns.source = "provider"` |
| `loopBaseline.numTurns` | `object` | required | `loopBaseline.numTurns.source = "unavailable"` |
| `loopBaseline.numTurns.source` | `"unavailable"` | required | `loopBaseline.numTurns.source = "unavailable"` |
| `loopBaseline.numTurns.reason` | `"unsupported" \| "not_reported" \| "unknown" \| "not_applicable" \| "invalid" \| "incomplete"` | required | `loopBaseline.numTurns.source = "unavailable"` |
| `cost_partial` | `true` | optional | — |
| `stop_reason` | `string` | optional | — |
| `num_turns` | `number` | optional | — |
| `model_usage` | `object` | optional | — |
| `model_usage.requested` | `string` | optional | — |
| `model_usage.resolved` | `string` | required | — |
| `error` | `string` | optional | — |
| `exit_code` | `number` | optional | — |
| `retryable` | `false` | optional | — |
| `failure_kind` | `"fatal" \| "transient" \| "unknown" \| "rate_limited" \| "overloaded" \| "timeout" \| "exec_failed" \| "output_contract" \| "schema_unmet" \| "max_iterations" \| "child_failed" \| "cancelled" \| "config" \| "outcome_unknown"` | optional | — |
| `provider_failure` | `object` | optional | — |
| `provider_failure.class` | `"auth" \| "quota_exhausted" \| "budget_exceeded" \| "misconfigured" \| "rate_limited" \| "overloaded" \| "transient" \| "schema_unmet" \| "unknown"` | required | — |
| `provider_failure.retryAfterMs` | `integer` | optional | — |
| `provider_failure.resetAt` | `string` | optional | — |
| `provider_failure.evidence` | `string` | required | — |
| `failure_provider` | `string` | optional | — |
| `failure_credential` | `object` | optional | `failure_credential.source = "archon"` |
| `failure_credential.vendor` | `string` | required | `failure_credential.source = "archon"` |
| `failure_credential.source` | `"archon"` | required | `failure_credential.source = "archon"` |
| `failure_credential.name` | `string` | required | `failure_credential.source = "archon"` |
| `failure_credential` | `object` | optional | `failure_credential.source = "native"` |
| `failure_credential.vendor` | `string` | required | `failure_credential.source = "native"` |
| `failure_credential.source` | `"native"` | required | `failure_credential.source = "native"` |
| `reason` | `"prior_success" \| "when_condition" \| "when_condition_parse_error" \| "trigger_rule" \| "timeout"` | optional | `reason alternative 1` |
| `reason` | `"stale_dependency"` | optional | `reason alternative 2` |
| `cause` | `object` | optional | `cause.kind = "condition"` |
| `cause.kind` | `"condition"` | required | `cause.kind = "condition"` |
| `cause.expr` | `string` | required | `cause.kind = "condition"` |
| `cause.boundary` | `object` | optional | `cause.kind = "condition"` |
| `cause.boundary.includeId` | `string` | required | `cause.kind = "condition"` |
| `cause.boundary.workflow` | `string` | required | `cause.kind = "condition"` |
| `cause` | `object` | optional | `cause.kind = "condition_parse_error"` |
| `cause.kind` | `"condition_parse_error"` | required | `cause.kind = "condition_parse_error"` |
| `cause.expr` | `string` | required | `cause.kind = "condition_parse_error"` |
| `cause.boundary` | `object` | optional | `cause.kind = "condition_parse_error"` |
| `cause.boundary.includeId` | `string` | required | `cause.kind = "condition_parse_error"` |
| `cause.boundary.workflow` | `string` | required | `cause.kind = "condition_parse_error"` |
| `cause` | `object` | optional | `cause.kind = "timeout"` |
| `cause.kind` | `"timeout"` | required | `cause.kind = "timeout"` |
| `cause.boundary` | `object` | optional | `cause.kind = "timeout"` |
| `cause.boundary.includeId` | `string` | required | `cause.kind = "timeout"` |
| `cause.boundary.workflow` | `string` | required | `cause.kind = "timeout"` |
| `cause` | `object` | optional | `cause.kind = "upstream_failed"` |
| `cause.kind` | `"upstream_failed"` | required | `cause.kind = "upstream_failed"` |
| `cause.origin` | `string` | required | `cause.kind = "upstream_failed"` |
| `cause.boundary` | `object` | optional | `cause.kind = "upstream_failed"` |
| `cause.boundary.includeId` | `string` | required | `cause.kind = "upstream_failed"` |
| `cause.boundary.workflow` | `string` | required | `cause.kind = "upstream_failed"` |
| `cause` | `object` | optional | `cause.kind = "upstream_skipped"` |
| `cause.kind` | `"upstream_skipped"` | required | `cause.kind = "upstream_skipped"` |
| `cause.origin` | `string` | required | `cause.kind = "upstream_skipped"` |
| `cause.boundary` | `object` | optional | `cause.kind = "upstream_skipped"` |
| `cause.boundary.includeId` | `string` | required | `cause.kind = "upstream_skipped"` |
| `cause.boundary.workflow` | `string` | required | `cause.kind = "upstream_skipped"` |
| `expr` | `string` | optional | — |
| `suspend_point` | `string` | optional | — |
| `node_output` | `string` | optional | — |
| `node_output_truncated` | `boolean` | optional | — |
| `node_output_original_bytes` | `number` | optional | — |
| `node_output_spill_path` | `string` | optional | — |
| `structured_output` | `unknown` | optional | — |
| `declared_fields` | `array<string>` | optional | — |
| `declared_fields[]` | `string` | item | — |
| `declared_output_paths` | `array<array<string>>` | optional | — |
| `declared_output_paths[]` | `array<string>` | item | — |
| `declared_output_paths[][]` | `string` | item | — |
| `prior_output` | `string` | optional | — |
| `prior_output_truncated` | `boolean` | optional | — |
| `prior_output_original_bytes` | `number` | optional | — |
| `prior_output_spill_path` | `string` | optional | — |
| `prior_structured_output` | `unknown` | optional | — |
| `invalidating_deps` | `array<string>` | optional | — |
| `invalidating_deps[]` | `string` | item | — |
| `aggregate` | `boolean` | optional | — |
| `iteration` | `number` | optional | — |
| `nodeId` | `string` | optional | — |
| `retry_class` | `string` | optional | — |
| `retry_attempt` | `number` | optional | — |
| `max_retries` | `number` | optional | — |
| `delay_ms` | `number` | optional | — |
| `output_type` | `string` | optional | — |
| `status` | `string` | optional | — |
| `maxIterations` | `number` | optional | — |
| `session_source_node_id` | `string` | optional | — |
| `session_fork_requested` | `boolean` | optional | — |
| `session_forked` | `boolean` | optional | — |
| `session_forked_node_id` | `string` | optional | — |
| `session_dropped_branches` | `array<string>` | optional | — |
| `session_dropped_branches[]` | `string` | item | — |
| `background_tasks_incomplete` | `array<string>` | optional | — |
| `background_tasks_incomplete[]` | `string` | item | — |
| `child_run_id` | `string` | optional | — |
| `child_usage` | `array<object>` | optional | — |
| `child_usage[]` | `object` | item | — |
| `child_usage[].costUsd` | `number` | optional | — |
| `child_usage[].tokens` | `object` | optional | — |
| `child_usage[].tokens.input` | `number` | required | — |
| `child_usage[].tokens.output` | `number` | required | — |
| `child_usage[].tokens.cacheRead` | `number` | optional | — |
| `child_usage[].tokens.cacheWrite` | `number` | optional | — |
| `child_usage[].tokens.cachePartial` | `true` | optional | — |
| `child_usage[].tokens.total` | `number` | optional | — |
| `child_usage[].tokens.cost` | `number` | optional | — |
| `child_usage[].tokensUnknown` | `boolean` | optional | — |
| `child_usage[].childRunId` | `string` | required | — |
| `blocked_on_child_run_id` | `string` | optional | — |
| `fan_out` | `boolean` | optional | — |
| `fan_out_outcome` | `object` | optional | — |
| `fan_out_outcome.tally` | `object` | required | — |
| `fan_out_outcome.tally.total` | `integer` | required | — |
| `fan_out_outcome.tally.completed` | `integer` | required | — |
| `fan_out_outcome.tally.failed` | `integer` | required | — |
| `fan_out_outcome.tally.not_started` | `integer` | required | — |
| `fan_out_outcome.tally.cancelled_by_engine` | `integer` | required | — |
| `fan_out_outcome.tally.cancelled_by_workflow` | `integer` | required | — |
| `fan_out_outcome.tally.cancelled_out_of_band` | `integer` | required | — |
| `fan_out_outcome.tally.cancelled_unattributed` | `integer` | required | — |
| `fan_out_outcome.slots` | `array<object>` | required | — |
| `fan_out_outcome.slots[]` | `object` | item | `fan_out_outcome.slots[].outcome = "completed"` |
| `fan_out_outcome.slots[].index` | `integer` | required | `fan_out_outcome.slots[].outcome = "completed"` |
| `fan_out_outcome.slots[].outcome` | `"completed"` | required | `fan_out_outcome.slots[].outcome = "completed"` |
| `fan_out_outcome.slots[].child_run_id` | `string` | required | `fan_out_outcome.slots[].outcome = "completed"` |
| `fan_out_outcome.slots[]` | `object` | item | `fan_out_outcome.slots[].outcome = "failed"` |
| `fan_out_outcome.slots[].index` | `integer` | required | `fan_out_outcome.slots[].outcome = "failed"` |
| `fan_out_outcome.slots[].outcome` | `"failed"` | required | `fan_out_outcome.slots[].outcome = "failed"` |
| `fan_out_outcome.slots[].child_run_id` | `string` | required | `fan_out_outcome.slots[].outcome = "failed"` |
| `fan_out_outcome.slots[].error` | `string` | optional | `fan_out_outcome.slots[].outcome = "failed"` |
| `fan_out_outcome.slots[]` | `object` | item | `fan_out_outcome.slots[].outcome = "not_started"` |
| `fan_out_outcome.slots[].index` | `integer` | required | `fan_out_outcome.slots[].outcome = "not_started"` |
| `fan_out_outcome.slots[].outcome` | `"not_started"` | required | `fan_out_outcome.slots[].outcome = "not_started"` |
| `fan_out_outcome.slots[].error` | `string` | required | `fan_out_outcome.slots[].outcome = "not_started"` |
| `fan_out_outcome.slots[]` | `object` | item | `fan_out_outcome.slots[] alternative 4` |
| `fan_out_outcome.slots[].index` | `integer` | required | `fan_out_outcome.slots[] alternative 4` |
| `fan_out_outcome.slots[].outcome` | `"cancelled_by_engine" \| "cancelled_by_workflow" \| "cancelled_out_of_band" \| "cancelled_unattributed"` | required | `fan_out_outcome.slots[] alternative 4` |
| `fan_out_outcome.slots[].child_run_id` | `string` | required | `fan_out_outcome.slots[] alternative 4` |
| `fan_out_outcome.slots[].cancel_reason` | `"approval_rejected" \| "operator" \| "halt_node" \| "precondition_failed" \| "conversation_reset" \| "fan_out"` | optional | `fan_out_outcome.slots[] alternative 4` |
| `fan_out_outcome.slots[].error` | `string` | optional | `fan_out_outcome.slots[] alternative 4` |
| `identity` | `string` | optional | — |
| `ordinal` | `number` | optional | — |
| `approval_decision` | `string` | optional | — |
| `mcp_unavailable` | `object` | optional | — |
| `mcp_unavailable.path` | `string` | required | — |
| `mcp_unavailable.reason` | `"provider_unsupported" \| "config_missing"` | required | — |
| `mcp_unavailable.servers` | `array<string>` | optional | — |
| `mcp_unavailable.servers[]` | `string` | item | — |
| `skills_unavailable` | `array<object>` | optional | — |
| `skills_unavailable[]` | `object` | item | — |
| `skills_unavailable[].name` | `string` | required | — |
| `skills_unavailable[].reason` | `"provider_unsupported" \| "not_installed"` | required | — |
| `session_id` | `string` | optional | — |
| `session_record` | `object` | optional | — |
| `session_record.lineage` | `array<object>` | required | — |
| `session_record.lineage[]` | `object` | item | — |
| `session_record.lineage[].key` | `string` | required | — |
| `session_record.lineage[].sessionId` | `string` | required | — |
| `session_record.lineage[].provider` | `string` | required | — |
| `session_record.lineage[].model` | `string` | optional | — |
| `session_record.resolves` | `array<string>` | optional | — |
| `session_record.resolves[]` | `string` | item | — |
| `session_exports` | `object` | optional | — |
| `session_exports.*` | `object` | entry | — |
| `session_exports.*.sessionId` | `string` | required | — |
| `session_exports.*.provider` | `string` | required | — |
| `session_exports.*.model` | `string` | optional | — |
| `session_exports.*.lineage` | `array<object>` | optional | — |
| `session_exports.*.lineage[]` | `object` | item | — |
| `session_exports.*.lineage[].key` | `string` | required | — |
| `session_exports.*.lineage[].sessionId` | `string` | required | — |
| `session_exports.*.lineage[].provider` | `string` | required | — |
| `session_exports.*.lineage[].model` | `string` | optional | — |
| `session_exports.*.resolves` | `array<string>` | optional | — |
| `session_exports.*.resolves[]` | `string` | item | — |

<!-- END GENERATED NODE EXECUTION TABLES -->
