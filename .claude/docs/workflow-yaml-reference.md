# Workflow YAML Reference

> **Purpose**: Complete specification of every field, option, and type in Archon's workflow system.
> **When to use**: Writing or debugging workflow YAML files, understanding execution modes, working on the workflow engine.
> **Size**: ~450 lines — use a scout sub-agent to check relevance before loading.

---

## Overview

Workflows are YAML files discovered from `.archon/workflows/` (recursively) plus bundled defaults. Each must have exactly one execution mode: `steps:`, `loop:` + `prompt:`, or `nodes:`. Parsed by `parseWorkflow()` in `packages/workflows/src/loader.ts:448`.

---

## Top-Level Fields (All Modes)

### `name` (required)
- **Type**: non-empty string
- **Used by**: Router for exact-match lookup; displayed in workflow list
- **Example**: `name: archon-build`

### `description` (required)
- **Type**: non-empty string (multiline supported)
- **Used by**: Router prompt — this is the primary signal the AI uses to select a workflow. Include `Use when:` and `NOT for:` sections.

### `provider` (optional)
- **Type**: any registered provider id — `'claude'` | `'codex'` | `'pi'` | `'copilot'` | `'opencode'`
  (validated at load against the registry, so the list follows what is registered)
- **Default**: falls back to `.archon/config.yaml` assistants default (Claude)

### `model` (optional)
- **Type**: string — must be compatible with provider
- **Claude models**: `'sonnet'`, `'opus'`, `'haiku'`, `'inherit'`, or `'claude-*'`
- **Codex models**: anything that does NOT match Claude patterns
- **Validation**: incompatible provider/model fails loading

### `effort` (optional)
- **Type**: `'minimal'` | `'low'` | `'medium'` | `'high'` | `'xhigh'` | `'max'`
- **Applies to**: every provider with a reasoning control (Claude, Codex, Pi, Copilot).
  Pi takes all six; the others clamp a rung their SDK lacks to the nearest one
  they have (`max` → `xhigh` on Codex/Copilot; `minimal` → `low` on
  Claude/Copilot). OpenCode has none.
- **Also valid per-node**, where it overrides the workflow-level value.

### `modelReasoningEffort` (was Codex-only) — DEPRECATED
- **Type**: `'minimal'` | `'low'` | `'medium'` | `'high'` | `'xhigh'`
- **Use `effort:` instead.** Still accepted: the loader translates it into
  `effort:` and warns. If both are declared, `effort:` wins and this one is
  dropped. Will be removed.
- **Default**: from `.archon/config.yaml` `assistants.codex.modelReasoningEffort`
  (that config key is NOT deprecated)

### `webSearchMode` (optional, Codex only)
- **Type**: `'disabled'` | `'cached'` | `'live'`

### `additionalDirectories` (optional, Codex only)
- **Type**: `string[]` — absolute paths to other repos

---

## Steps Mode

```yaml
name: my-workflow
description: Sequential execution example
steps:
  - command: archon-plan
  - command: my-implement
    clearContext: true
  - parallel:
      - command: archon-review-code
      - command: archon-review-tests
```

### Single Step Fields

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `command` | string | required | Command file name (`.md` extension added automatically) |
| `clearContext` | boolean | `false` | `true` = fresh AI session for this step |
| `allowed_tools` | string[] | all tools | Claude only. `[]` = no built-in tools (MCP-only) |
| `denied_tools` | string[] | none | Claude only. Removes named tools from default set |
| `idle_timeout` | number (ms) | 300000 (5 min) | Per-step timeout for AI inactivity |

### Parallel Block

```yaml
- parallel:
    - command: task-a
    - command: task-b
```

All steps in a parallel block run concurrently via `Promise.all()`. Each gets a fresh AI session (no session sharing). Nested parallel blocks are rejected.

---

## Loop Mode

```yaml
name: my-loop
description: Iterative autonomous execution
loop:
  until: COMPLETE
  max_iterations: 10
  fresh_context: false
prompt: |
  Work on the task. Signal <promise>COMPLETE</promise> when done.
```

### Loop Fields

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `loop.until` | string | required | Completion signal string |
| `loop.max_iterations` | number | required | Max iterations (>= 1) |
| `loop.fresh_context` | boolean | `false` | `true` = new session each iteration |
| `prompt` | string | required | Prompt template (supports `$VARIABLE` substitution) |

**Signal detection** supports two formats:
- `<promise>SIGNAL</promise>` (recommended, case-insensitive)
- Plain signal only as the trimmed final line of the output, with nothing else on it

---

## DAG Mode

```yaml
name: my-dag
description: Directed acyclic graph execution
provider: claude
nodes:
  - id: classify
    prompt: "Is this a bug? Answer JSON."
    output_format:
      type: object
      properties:
        type: { type: string, enum: ["BUG", "FEATURE"] }
      required: [type]
    allowed_tools: []
  - id: implement
    command: my-implement
    depends_on: [classify]
    when: "$classify.output.type == 'BUG'"
  - id: lint
    bash: "bun run lint"
    depends_on: [implement]
```

Nodes are sorted topologically (Kahn's algorithm). Nodes in the same layer run concurrently via `Promise.allSettled`.

### Node Fields (All Types)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `id` | string | required | Unique identifier. Used in `$nodeId.output` references |
| `depends_on` | string[] | `[]` | IDs of upstream nodes. Determines execution order |
| `when` | string | always run | Condition expression (see below) |
| `trigger_rule` | string | `'all_success'` | Join semantics for upstream states |
| `provider` | string | inherited | Per-node provider override |
| `model` | string | inherited | Per-node model override |
| `idle_timeout` | number (ms) | 300000 | Inactivity timeout |

### Node Types (Mutually Exclusive)

**`command:`** — Named command file, AI-executed
```yaml
- id: plan
  command: create-plan
```

**`prompt:`** — Inline prompt string, AI-executed
```yaml
- id: classify
  prompt: "Classify this issue as BUG or FEATURE"
```

**`bash:`** — Shell script, no AI. Stdout captured as `$nodeId.output`
```yaml
- id: lint
  bash: "bun run lint 2>&1"
  timeout: 120000
```

### AI-Only Fields (command/prompt nodes)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `context` | `'fresh'` | inherited | Forces new AI session |
| `output_format` | object | none | JSON Schema for structured output (Claude only) |
| `allowed_tools` | string[] | all | Tool whitelist (Claude only). `[]` = no tools |
| `denied_tools` | string[] | none | Tool blacklist (Claude only) |

### Bash-Only Fields

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `timeout` | number (ms) | none | Total execution timeout for the subprocess. Omitted: the node runs until it exits |

---

## Trigger Rules

Controls when a node runs based on upstream states:

| Rule | Behavior |
|------|----------|
| `all_success` | All upstreams must be `completed` **(default)** |
| `one_success` | At least one upstream `completed` |
| `none_failed_min_one_success` | No upstream `failed` AND at least one `completed` |
| `all_done` | All upstreams finished (completed, failed, or skipped all count) |

---

## `when:` Condition Syntax

```yaml
when: "$classify.output.type == 'BUG'"
when: "$classify.output.complexity != 'trivial'"
```

**Pattern**: `$nodeId.output[.field] OPERATOR 'value'`
- **Operators**: `==` and `!=` only
- **Field access**: dot-notation into JSON from `output_format` nodes
- **Values**: single-quoted string literals
- **Fail behavior**: unparseable expressions → `false` (node skipped)

---

## Variable Substitution

### Standard Variables (all modes)

| Variable | Replaced With |
|----------|--------------|
| `$ARGUMENTS` | Full user message string |
| `$USER_MESSAGE` | Alias for `$ARGUMENTS` |
| `$WORKFLOW_ID` | Workflow run UUID |
| `$ARTIFACTS_DIR` | Absolute path to run artifacts directory |
| `$BASE_BRANCH` | The run's resolved or recorded base branch. See the [Variable Reference](https://archon.diy/reference/variables/#workflow-variables) for resolution and child inheritance rules |
| `$CONTEXT` / `$EXTERNAL_CONTEXT` / `$ISSUE_CONTEXT` | GitHub issue/PR context (empty string if none) |
| `$PLAN` | Previous plan from session metadata |
| `$IMPLEMENTATION_SUMMARY` | Previous execution summary |

### User Message Variables

| Variable | Replaced With |
|----------|--------------|
| `$ARGUMENTS` / `$USER_MESSAGE` | The user's whole trigger message (positional `$1`–`$9` are not supported) |

### DAG Node Output References

| Variable | Replaced With |
|----------|--------------|
| `$nodeId.output` | Full output string from completed node |
| `$nodeId.output.field` | JSON field value from structured output |

In `bash:` and `until_bash:`, small output references are single-quoted inline; large outputs use an unquoted file-read substitution. Assign each reference to a variable, then quote that variable when using it. See the [assignment-then-quote examples](../../packages/docs-web/src/content/docs/reference/variables.md#shell-quoting-in-bash-vs-script).

---

## Model Validation

Runs at load time. Invalid combinations fail workflow loading.

```
Claude models: 'sonnet', 'opus', 'haiku', 'inherit', or 'claude-*'
Codex models: anything NOT matching Claude patterns
```

Per-node overrides validated independently. If a node's model implies a provider (e.g., `'haiku'` → Claude), the provider is inferred.

---

## DAG Structural Validation

Four rules enforced at `loader.ts:370-439`:
1. **Unique IDs** — no duplicates
2. **Valid depends_on** — all referenced IDs must exist
3. **No cycles** — Kahn's algorithm; cycles fail with involved IDs
4. **Valid $nodeId.output references** — scanned in `when:` and `prompt:` fields

---

## Discovery & Loading

`discoverWorkflows(searchPaths, config)` in `loader.ts`:

1. Searches all paths recursively for `*.yaml` and `*.yml` files
2. Merges bundled defaults with repo-specific workflows (repo overrides by name)
3. One broken YAML doesn't abort discovery — errors returned in `WorkflowLoadResult.errors`
4. Opt-out: `defaults.loadDefaultWorkflows: false` in `.archon/config.yaml`

---

## Real Workflow Examples

| File | Mode | Key Features |
|------|------|-------------|
| `sdlc-reference/review/archon-review.yaml` | `nodes:` | Two parallel `command:` nodes joined by a third (`depends_on`), which reads their structured output (`$code.output`); `returns` with fixed `options` |
| `sdlc-reference/builder/archon-build.yaml` | `nodes:` | One node that keeps its session across runs on an item (`context: same`), `result_of` inputs |
| `sdlc-reference/land/archon-land.yaml` | `nodes:` | One agent node; `returns.ends` finishes the item on `merged`; `returns.options` for its asks |
| `sdlc-reference/.pack/pack.yaml` | pack | Settings, forge needs, and the bindings that chain stages (`run_ended`, `asks_settled`, label `event`, `limit`, `resource`/`capacity`) |

---

## Key Files

| Concern | File |
|---------|------|
| Type definitions | `packages/workflows/src/types.ts` |
| YAML parsing + validation | `packages/workflows/src/loader.ts` |
| Steps + loop execution | `packages/workflows/src/executor.ts` |
| DAG execution | `packages/workflows/src/dag-executor.ts` |
| Condition evaluation | `packages/workflows/src/condition-evaluator.ts` |
| Model compatibility | `packages/workflows/src/model-validation.ts` |
| Variable substitution | `packages/workflows/src/utils/variable-substitution.ts` |
| Idle timeout | `packages/workflows/src/utils/idle-timeout.ts` |
| Router | `packages/workflows/src/router.ts` |
