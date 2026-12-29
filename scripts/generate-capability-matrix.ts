#!/usr/bin/env bun
/**
 * Regenerates the canonical provider capability matrix docs page
 * (packages/docs-web/src/content/docs/reference/provider-capabilities.md)
 * from the registered providers' `capabilities.ts` constants (#2116).
 *
 * Why: provider capability documentation was hand-maintained in several
 * surfaces (CLAUDE.md, the docs-web assistant guides, the archon skill) and
 * each independently drifted from packages/providers/src/*\/capabilities.ts.
 * The 2026-07-14 audits found the same error class everywhere (providers
 * under/over-claiming per-node mcp / tool restrictions / skills / agents /
 * hooks). Generating one canonical table from the registry's capability
 * constants — the SAME objects the dag-executor reads to decide its
 * ignored-capability warnings — makes a capability change a `bun run validate`
 * failure until the docs are regenerated.
 *
 * Source of truth: the provider registry (registerInProcessProviders →
 * getRegisteredProviders). The factories stay lazy,
 * so no provider is instantiated; we only read the static capability metadata.
 *
 * Usage:
 *   bun run scripts/generate-capability-matrix.ts          # write
 *   bun run scripts/generate-capability-matrix.ts --check  # verify (exit 2 if stale)
 *
 * Exit codes:
 *   0  file generated (and unchanged, if --check)
 *   1  unexpected error (uncovered capability axis, registry failure)
 *   2  --check was passed and the file would change
 */
import { readFile, writeFile } from 'fs/promises';
import { join, resolve } from 'path';
import { getRegisteredProviders } from '@archon/providers';
import { registerInProcessProviders } from '@archon/providers/in-process';
import type { ProviderCapabilities, ProviderRegistration } from '@archon/providers';
import { providerCapabilitiesSchema } from '../packages/provider-contract/src/capabilities';

const REPO_ROOT = resolve(import.meta.dir, '..');
const OUTPUT_PATH = join(
  REPO_ROOT,
  'packages/docs-web/src/content/docs/reference/provider-capabilities.md'
);
const CHECK_ONLY = process.argv.includes('--check');

/**
 * Ordered rows of the matrix. `key` is the `ProviderCapabilities` field, so a
 * renamed/removed field is a compile error here. The totality guard below fails
 * loudly if a schema field has neither an axis nor an explicit skip, even when
 * no provider declares that optional field.
 */
const AXES: readonly { key: keyof ProviderCapabilities; label: string }[] = [
  { key: 'backgroundWork', label: 'Background work observation' },
  { key: 'sessionResume', label: 'Session resume' },
  {
    key: 'sessionFork',
    label:
      'Immutable session fork (`context.resume`, cross-run `persist_session` and `context: same`)',
  },
  { key: 'turnMessages', label: 'Engine message to a stalled session' },
  { key: 'mcp', label: 'MCP servers (`mcp:`)' },
  { key: 'hooks', label: 'Hooks (`hooks:`)' },
  { key: 'skills', label: 'Skills (`skills:`)' },
  { key: 'plugins', label: 'Plugins (`plugins:`)' },
  { key: 'agents', label: 'Inline sub-agents (`agents:`)' },
  { key: 'toolRestrictions', label: 'Tool restrictions (`allowed_tools`/`denied_tools`)' },
  { key: 'structuredOutput', label: 'Structured output (`output_format`)' },
  {
    key: 'structuredOutputCorrection',
    label: 'Structured-output correction (Archon asks again on a schema miss)',
  },
  { key: 'envInjection', label: 'Env injection (`env:`)' },
  { key: 'costControl', label: 'Spend limit (`maxBudgetUsd`)' },
  { key: 'costReporting', label: 'Cost reporting (`costUsd`)' },
  { key: 'tokenReporting', label: 'Token reporting' },
  { key: 'stopReasonReporting', label: 'Stop reason reporting' },
  { key: 'turnCountReporting', label: 'Turn count reporting' },
  { key: 'resolvedModelReporting', label: 'Resolved model reporting' },
  { key: 'effortControl', label: 'Effort control (`effort`)' },
  { key: 'fallbackModel', label: 'Fallback model (`fallbackModel`)' },
  { key: 'sandbox', label: 'Sandbox (`sandbox`)' },
  { key: 'settingSources', label: 'Setting sources (`settingSources`)' },
  { key: 'nativeTools', label: 'In-process native tools' },
  { key: 'containerExec', label: 'Container exec (folder-project container backend)' },
  {
    key: 'requiresAllPropertiesRequired',
    label: 'Strict-mode `required` coverage (every key in `properties` MUST appear in `required`)',
  },
];

/**
 * Capability keys intentionally excluded from the matrix: advisory tool-name
 * vocabulary, not a supported/unsupported axis. Listed so the totality guard
 * treats them as covered rather than flagging them as a missing axis.
 */
const SKIP_KEYS = new Set<keyof ProviderCapabilities>(['knownToolNames', 'renamedTools']);

/**
 * Per-cell caveats (#2219): capabilities that ARE wired for a provider but
 * with semantics that differ from the axis's headline meaning. Each entry
 * renders as a superscript marker on the cell (e.g. ✅¹) plus a numbered
 * entry in the "Caveats" section under the table. Tier-valued axes
 * (structuredOutput) already express their nuance directly in the cell — do
 * not duplicate them here. `resolveCaveats` fails the generator on stale
 * entries (unknown provider, axis-less key, or a caveat on a ❌ cell).
 */
const CAVEATS: readonly { provider: string; key: keyof ProviderCapabilities; note: string }[] = [];

const SUPERSCRIPT_DIGITS = ['⁰', '¹', '²', '³', '⁴', '⁵', '⁶', '⁷', '⁸', '⁹'] as const;

/** Render a positive integer as unicode superscript digits (1 → ¹, 12 → ¹²). */
function superscript(n: number): string {
  return String(n)
    .split('')
    .map(d => SUPERSCRIPT_DIGITS[Number(d)])
    .join('');
}

/** A caveat validated against the registry and joined with its axis label. */
interface ResolvedCaveat {
  provider: string;
  key: keyof ProviderCapabilities;
  axisLabel: string;
  note: string;
}

/** Render a single provider's value for an axis. */
export function renderCell(caps: ProviderCapabilities, key: keyof ProviderCapabilities): string {
  if (key === 'backgroundWork') return caps.backgroundWork;
  if (key === 'structuredOutput') {
    const tier = caps.structuredOutput;
    if (tier === 'enforced') return '**enforced**';
    if (tier === 'best-effort') return 'best-effort';
    return '❌';
  }
  // Omission is a declared "Archon does not ask again", not an unknown reporting channel.
  if (key === 'structuredOutputCorrection') {
    const mode = caps.structuredOutputCorrection;
    if (mode === 'same-session') return 'same session';
    if (mode === 'fresh-session') return 'fresh session';
    return '—';
  }
  // sessionFork and turnMessages explicitly define omission as unsupported.
  if (caps[key] === undefined && key !== 'sessionFork' && key !== 'turnMessages') return 'Unknown';
  return caps[key] ? '✅' : '❌';
}

/**
 * Optional fields belong in the matrix even before any provider declares them.
 */
function assertTotalCoverage(): void {
  const covered = new Set<string>([...AXES.map(a => a.key), ...SKIP_KEYS]);
  const uncovered = Object.keys(providerCapabilitiesSchema.shape).filter(key => !covered.has(key));
  if (uncovered.length > 0) {
    throw new Error(
      `ProviderCapabilities field(s) not represented in the capability matrix: ${uncovered.join(', ')}. ` +
        'Add an axis in scripts/generate-capability-matrix.ts (or add to SKIP_KEYS if advisory-only).'
    );
  }
}

/**
 * Validate the CAVEATS table and resolve each entry to its matrix axis.
 * Fails loudly on stale caveats: every caveat must point at a registered
 * provider, at a capability the matrix renders as an axis, and at a cell that
 * renders as supported — a caveat on a ❌ cell means the capability was turned
 * off and the caveat text is stale.
 */
function resolveCaveats(providers: ProviderRegistration[]): ResolvedCaveat[] {
  const axisByKey = new Map(AXES.map(a => [a.key, a] as const));
  return CAVEATS.map(caveat => {
    const provider = providers.find(p => p.id === caveat.provider);
    if (!provider) {
      throw new Error(
        `Caveat references unknown provider '${caveat.provider}'. Registered: ${providers.map(p => p.id).join(', ')}.`
      );
    }
    const axis = axisByKey.get(caveat.key);
    if (!axis) {
      throw new Error(
        `Caveat for '${caveat.provider}' references capability '${caveat.key}', which has no matrix axis.`
      );
    }
    if (renderCell(provider.capabilities, caveat.key) === '❌') {
      throw new Error(
        `Stale caveat: '${caveat.provider}' no longer declares '${caveat.key}' (cell renders ❌). Remove the caveat entry.`
      );
    }
    return { provider: caveat.provider, key: caveat.key, axisLabel: axis.label, note: caveat.note };
  });
}

function providerTags(p: ProviderRegistration): string {
  return p.builtIn ? '' : ' *(community provider)*';
}

function buildMarkdown(providers: ProviderRegistration[], caveats: ResolvedCaveat[]): string {
  const ids = providers.map(p => p.id);

  const providerList = providers
    .map(p => `- \`${p.id}\` — ${p.displayName}${providerTags(p)}`)
    .join('\n');

  const header = `| Capability | ${ids.map(id => `\`${id}\``).join(' | ')} |`;
  const divider = `|${' --- |'.repeat(ids.length + 1)}`;
  const rows = AXES.map(axis => {
    const cells = providers.map(p => {
      const cell = renderCell(p.capabilities, axis.key);
      const idx = caveats.findIndex(c => c.provider === p.id && c.key === axis.key);
      return idx === -1 ? cell : `${cell}${superscript(idx + 1)}`;
    });
    return `| ${axis.label} | ${cells.join(' | ')} |`;
  }).join('\n');

  const caveatList = caveats
    .map((c, i) => `- ${superscript(i + 1)} \`${c.provider}\` — ${c.axisLabel} — ${c.note}`)
    .join('\n');

  return [
    '---',
    'title: Provider Capability Matrix',
    'description: Canonical per-provider capability matrix, generated from each provider capabilities.ts.',
    'category: reference',
    'area: clients',
    'audience: [user, developer]',
    'status: current',
    'sidebar:',
    '  order: 10',
    '---',
    '',
    '<!-- AUTO-GENERATED — DO NOT EDIT. Regenerate with: bun run generate:capability-matrix -->',
    '',
    ':::note',
    "This page is **auto-generated** from each provider's `capabilities.ts` (the same",
    'constants the workflow engine reads to enforce provider-specific behavior). Do not',
    'edit it by hand — run `bun run generate:capability-matrix`.',
    'A capability change fails `bun run validate` until this page is regenerated.',
    ':::',
    '',
    'Each column is a registered provider id (the value you set as `provider:` in a',
    'workflow or `.archon/config.yaml`). A ✅ means Archon translates the corresponding',
    'capability for that provider; a ❌ means the capability is unsupported. Unsupported',
    'behavior is feature-specific: some optional fields are ignored with a warning, while',
    'strict contracts fail closed. In particular, a node naming `mcp:`, a required',
    '`skills:` entry, `plugins:`, `tools:`, `agents:`, `allowed_tools`/`denied_tools` or',
    '`maxBudgetUsd` on a provider without that capability fails the run before any node',
    'starts when the node invokes a provider — an agent node, including one reached through',
    'a composed fan-out body, and a `loop:` node for `allowed_tools`/`denied_tools`, which it',
    'sends to its provider on every iteration. A `loop:` never applies `agents:`, `mcp:`,',
    '`skills:`, `plugins:` or `tools:` to the call it makes: a loop naming `agents:` fails to',
    'load on every provider, and the other four are dropped with a load-time warning and the',
    'loop runs. A node kind that never calls a provider ignores those fields instead,',
    'and the loader warns about each one it names. A `context.resume` node',
    "whose resolved provider cannot fork a session or differs from its source's fails the",
    'run before any node starts too. A resumed run checks only the nodes it may run again;',
    'a source it may reuse is judged on the provider it recorded. An `mcp:` declared',
    '`optional: true` instead runs the node without its servers and records why. A skill',
    'declared `{ name, optional: true }` runs the node without that skill and records why.',
    'A workflow whose `budget:` sets `max_spend_usd` is refused before any node starts when',
    'a node that can call a provider resolves to one without cost reporting, since the',
    'ceiling could not be enforced.',
    '',
    'The columns are the providers built from this repository. Release binaries install',
    'Claude, Codex and Pi as provider plugins, with the same capabilities. A third-party',
    'provider plugin declares its capabilities in its install-time descriptor and is not',
    'a column in this generated table. The same pre-spend capability checks apply.',
    '',
    'Reporting flags describe SDK fields that Archon translates into execution results.',
    'Supported does not guarantee that every result reports a value or that usage includes',
    'all nested agents. Unsupported fields remain absent; Archon does not estimate cost,',
    'count events as turns, or substitute the requested model for an unreported model.',
    'Cost reporting is independent of spend-limit support. Older providers may omit',
    'reporting declarations; absence means unknown, not unsupported.',
    'Run [usage coverage](/reference/cli/#workflow-get) describes actual recorded cost and',
    'gross-token measurements: contributing executed AI nodes and gaps with their recorded',
    'reasons. Cost and token coverage are independent. Complete AI-node coverage is not',
    'proof that a provider reported every internal subagent or its full invoice.',
    '',
    'Background work: `reported` waits for runtime-reported task endings; `none` means verified absent;',
    '`unobserved` means background work may exist without an observable lifecycle. A process',
    'backgrounded inside a foreground shell command (`cmd &`) is invisible to every provider.',
    'Codex observes subagents through `subAgentActivity` notifications (v2 multi-agent tools) or,',
    'for its v1 `spawn_agent`, the turns of the spawned thread, and unified-exec processes',
    'through `commandExecution` items with source `unifiedExecStartup`. Idle thread status is',
    'not evidence that this work has ended. A v1 `send_input` that starts a turn on an idle',
    'subagent holds nothing: Codex reports no delivered-input signal, so that turn counts only',
    'if it starts before observation ends, which is when the parent turn has completed and no',
    'other subagent work holds the node open.',
    'See [Streaming event mapping](/contributing/adding-a-community-provider/#streaming-event-mapping)',
    'for the background-start admission and observation cutoff rules.',
    '',
    '## Providers',
    '',
    providerList,
    '',
    '## Capabilities',
    '',
    header,
    divider,
    rows,
    '',
    ...(caveats.length > 0 ? ['## Caveats', '', caveatList, ''] : []),
    '## Legend',
    '',
    '- **✅ / ❌** — the capability is supported or unsupported for this provider.',
    '- **Unknown** — the provider has not declared whether this reporting channel is supported.',
    ...(caveats.length > 0
      ? [
          '- **✅¹ (superscript)** — supported, but with semantics that differ from the headline',
          '  meaning of the axis — see [Caveats](#caveats).',
        ]
      : []),
    '- **Structured output** — `enforced` (the SDK/backend grammar-constrains decoding),',
    '  `best-effort` (the model is asked for the schema, then validated), or ❌ (unsupported).',
    '- **Structured-output correction** — whether Archon asks again, up to 3×, when an answer',
    '  is missing or fails its schema: `same session` continues the thread the answer ended in,',
    '  so the agent keeps its work; `fresh session` re-runs the prompt plus the errors in a',
    '  throwaway session; — means Archon does not ask again (Claude retries inside its SDK).',
    '  See [AI Assistants → Structured output guarantees](/getting-started/ai-assistants/#structured-output-guarantees).',
    '- **In-process native tools** — the provider can register Archon `NativeTool`s for a',
    "  turn. It gates auto-injection of Archon's `invoke_workflow` tool and one tool per",
    '  operator operation, `projectAdd` among them, into every chat. Providers without it use',
    '  the existing CLI for run launch and management after project selection.',
    '  These launches are detached and headless, with CLI identity and no originating-chat',
    '  delivery. Registration needs the user to run it; assistant prose has no effects.',
    "  A workflow node's [`tools:`](/reference/workflow-language/#script-tools) needs it too: on a",
    '  provider without it the run fails before it starts.',
    '',
    'For per-provider field-level notes (YAML syntax, caveats), see the',
    '[AI Assistants guide](/getting-started/ai-assistants/).',
    '',
  ].join('\n');
}

async function main(): Promise<void> {
  registerInProcessProviders();
  const providers = getRegisteredProviders();
  if (providers.length === 0) {
    throw new Error('No providers registered — registry bootstrap failed.');
  }
  assertTotalCoverage();
  const caveats = resolveCaveats(providers);

  const contents = buildMarkdown(providers, caveats);

  if (CHECK_ONLY) {
    let existing = '';
    try {
      existing = (await readFile(OUTPUT_PATH, 'utf-8')).replace(/\r\n/g, '\n');
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code !== 'ENOENT') throw err;
    }
    if (existing !== contents) {
      console.error(
        "provider-capabilities.md is stale vs the providers' capabilities.ts.\nRun: bun run generate:capability-matrix"
      );
      process.exit(2);
    }
    console.log('check:capability-matrix OK');
    return;
  }

  await writeFile(OUTPUT_PATH, contents, 'utf-8');
  console.log(`Generated ${OUTPUT_PATH} (${providers.length} providers, ${AXES.length} axes)`);
}

if (import.meta.main) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
