---
title: Provider Capability Matrix
description: Canonical per-provider capability matrix, generated from each provider capabilities.ts.
category: reference
area: clients
audience: [user, developer]
status: current
sidebar:
  order: 10
---

<!-- AUTO-GENERATED — DO NOT EDIT. Regenerate with: bun run generate:capability-matrix -->

:::note
This page is **auto-generated** from each provider's `capabilities.ts` (the same
constants the workflow engine reads to enforce provider-specific behavior). Do not
edit it by hand — run `bun run generate:capability-matrix`.
A capability change fails `bun run validate` until this page is regenerated.
:::

Each column is a registered provider id (the value you set as `provider:` in a
workflow or `.archon/config.yaml`). A ✅ means Archon translates the corresponding
capability for that provider; a ❌ means the capability is unsupported. Unsupported
behavior is feature-specific: some optional fields are ignored with a warning, while
strict contracts fail closed. In particular, a node naming `mcp:`, a required
`skills:` entry, `plugins:`, `tools:`, `agents:`, `allowed_tools`/`denied_tools` or
`maxBudgetUsd` on a provider without that capability fails the run before any node
starts when the node invokes a provider — an agent node, including one reached through
a composed fan-out body, and a `loop:` node for `allowed_tools`/`denied_tools`, which it
sends to its provider on every iteration. A `loop:` never applies `agents:`, `mcp:`,
`skills:`, `plugins:` or `tools:` to the call it makes: a loop naming `agents:` fails to
load on every provider, and the other four are dropped with a load-time warning and the
loop runs. A node kind that never calls a provider ignores those fields instead,
and the loader warns about each one it names. A `context.resume` node
whose resolved provider cannot fork a session or differs from its source's fails the
run before any node starts too. A resumed run checks only the nodes it may run again;
a source it may reuse is judged on the provider it recorded. An `mcp:` declared
`optional: true` instead runs the node without its servers and records why. A skill
declared `{ name, optional: true }` runs the node without that skill and records why.
A workflow whose `budget:` sets `max_spend_usd` is refused before any node starts when
a node that can call a provider resolves to one without cost reporting, since the
ceiling could not be enforced.

The columns are the providers built from this repository. Release binaries install
Claude, Codex and Pi as provider plugins, with the same capabilities. A third-party
provider plugin declares its capabilities in its install-time descriptor and is not
a column in this generated table. The same pre-spend capability checks apply.

Reporting flags describe SDK fields that Archon translates into execution results.
Supported does not guarantee that every result reports a value or that usage includes
all nested agents. Unsupported fields remain absent; Archon does not estimate cost,
count events as turns, or substitute the requested model for an unreported model.
Cost reporting is independent of spend-limit support. Older providers may omit
reporting declarations; absence means unknown, not unsupported.
Run [usage coverage](/reference/cli/#workflow-get) describes actual recorded cost and
gross-token measurements: contributing executed AI nodes and gaps with their recorded
reasons. Cost and token coverage are independent. Complete AI-node coverage is not
proof that a provider reported every internal subagent or its full invoice.

Background work: `reported` waits for runtime-reported task endings; `none` means verified absent;
`unobserved` means background work may exist without an observable lifecycle. A process
backgrounded inside a foreground shell command (`cmd &`) is invisible to every provider.
Codex observes subagents through `subAgentActivity` notifications (v2 multi-agent tools) or,
for its v1 `spawn_agent`, the turns of the spawned thread, and unified-exec processes
through `commandExecution` items with source `unifiedExecStartup`. Idle thread status is
not evidence that this work has ended. A v1 `send_input` that starts a turn on an idle
subagent holds nothing: Codex reports no delivered-input signal, so that turn counts only
if it starts before observation ends, which is when the parent turn has completed and no
other subagent work holds the node open.
See [Streaming event mapping](/contributing/adding-a-community-provider/#streaming-event-mapping)
for the background-start admission and observation cutoff rules.

## Providers

- `claude` — Claude (Anthropic)
- `codex` — Codex (OpenAI)
- `pi` — Pi

## Capabilities

| Capability | `claude` | `codex` | `pi` |
| --- | --- | --- | --- |
| Background work observation | reported | reported | none |
| Session resume | ✅ | ✅ | ✅ |
| Immutable session fork (`context.resume`, cross-run `persist_session` and `context: same`) | ✅ | ✅ | ✅ |
| Engine message to a stalled session | ✅ | ✅ | ❌ |
| MCP servers (`mcp:`) | ✅ | ✅ | ❌ |
| Hooks (`hooks:`) | ✅ | ❌ | ❌ |
| Skills (`skills:`) | ✅ | ❌ | ✅ |
| Plugins (`plugins:`) | ✅ | ✅ | ❌ |
| Inline sub-agents (`agents:`) | ✅ | ❌ | ❌ |
| Tool restrictions (`allowed_tools`/`denied_tools`) | ✅ | ❌ | ✅ |
| Structured output (`output_format`) | **enforced** | **enforced** | best-effort |
| Structured-output correction (Archon asks again on a schema miss) | — | same session | fresh session |
| Env injection (`env:`) | ✅ | ✅ | ✅ |
| Spend limit (`maxBudgetUsd`) | ✅ | ❌ | ❌ |
| Cost reporting (`costUsd`) | ✅ | ❌ | ✅ |
| Token reporting | ✅ | ✅ | ✅ |
| Stop reason reporting | ✅ | ❌ | ✅ |
| Turn count reporting | ✅ | ❌ | ❌ |
| Resolved model reporting | ✅ | ❌ | ✅ |
| Effort control (`effort`) | ✅ | ✅ | ✅ |
| Fallback model (`fallbackModel`) | ✅ | ❌ | ❌ |
| Sandbox (`sandbox`) | ✅ | ❌ | ❌ |
| Setting sources (`settingSources`) | ✅ | ❌ | ❌ |
| In-process native tools | ✅ | ✅ | ✅ |
| Container exec (folder-project container backend) | ✅ | ❌ | ❌ |
| Strict-mode `required` coverage (every key in `properties` MUST appear in `required`) | ❌ | ✅ | ❌ |

## Legend

- **✅ / ❌** — the capability is supported or unsupported for this provider.
- **Unknown** — the provider has not declared whether this reporting channel is supported.
- **✅¹ (superscript)** — supported, but with semantics that differ from the headline
  meaning of the axis — see [Caveats](#caveats).
- **Structured output** — `enforced` (the SDK/backend grammar-constrains decoding),
  `best-effort` (the model is asked for the schema, then validated), or ❌ (unsupported).
- **Structured-output correction** — whether Archon asks again, up to 3×, when an answer
  is missing or fails its schema: `same session` continues the thread the answer ended in,
  so the agent keeps its work; `fresh session` re-runs the prompt plus the errors in a
  throwaway session; — means Archon does not ask again (Claude retries inside its SDK).
  See [AI Assistants → Structured output guarantees](/getting-started/ai-assistants/#structured-output-guarantees).
- **In-process native tools** — the provider can register Archon `NativeTool`s for a
  turn. It gates auto-injection of Archon's `invoke_workflow` tool and one tool per
  operator operation, `projectAdd` among them, into every chat. Providers without it use
  the existing CLI for run launch and management after project selection.
  These launches are detached and headless, with CLI identity and no originating-chat
  delivery. Registration needs the user to run it; assistant prose has no effects.
  A workflow node's [`tools:`](/reference/workflow-language/#script-tools) needs it too: on a
  provider without it the run fails before it starts.

For per-provider field-level notes (YAML syntax, caveats), see the
[AI Assistants guide](/getting-started/ai-assistants/).
