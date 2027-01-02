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
import { GENERATED_PAGE } from './docs-size';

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
  {
    key: 'forkLosesPromptCache',
    label:
      'Named resume continues the session in place when no other node can use it ([why](/guides/sessions/#what-a-resume-costs-on-codex))',
  },
  { key: 'turnMessages', label: 'Message to a running agent' },
  { key: 'mcp', label: 'MCP servers (`mcp:`)' },
  { key: 'hooks', label: 'Hooks (`hooks:`)' },
  { key: 'skills', label: 'Skills (`skills:`)' },
  { key: 'plugins', label: 'Plugins (`plugins:`)' },
  { key: 'agents', label: 'Inline sub-agents (`agents:`)' },
  { key: 'toolRestrictions', label: 'Tool restrictions (`allowed_tools`/`denied_tools`)' },
  { key: 'structuredOutput', label: 'Structured output (`output_format`)' },
  {
    key: 'structuredOutputCorrection',
    label: 'Structured-output correction (Archon asks again when the output is not accepted)',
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

/** Optional flags whose omission the contract defines as "no", not as "not reported". */
const OMISSION_MEANS_NO = new Set<keyof ProviderCapabilities>([
  'sessionFork',
  'forkLosesPromptCache',
  'turnMessages',
]);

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
    return '-';
  }
  if (caps[key] === undefined && !OMISSION_MEANS_NO.has(key)) return 'Unknown';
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

function buildMarkdown(providers: ProviderRegistration[], caveats: ResolvedCaveat[]): string {
  const ids = providers.map(p => p.id);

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
    .map((c, i) => `- ${superscript(i + 1)} \`${c.provider}\`, ${c.axisLabel}: ${c.note}`)
    .join('\n');

  return [
    '---',
    'title: Provider capabilities',
    'description: Read this when you choose a provider for a node, or a run refuses because a provider cannot do something.',
    'category: reference',
    'area: clients',
    'audience: [user, operator, developer]',
    'status: current',
    'sidebar:',
    '  order: 15',
    '---',
    '',
    `${GENERATED_PAGE}scripts/generate-capability-matrix.ts. Edit that file, then run: bun run generate:capability-matrix -->`,
    '',
    'What each provider supports. A column is the name you write as `provider:`. A third-party provider plugin declares its own and is not listed.',
    '',
    '## When a provider lacks a feature',
    '',
    '- **The run is refused before any node starts** when an agent node uses `mcp`, `skills`, `plugins`, `tools`, `agents`, `allowed_tools`, `denied_tools` or `maxBudgetUsd` and its provider lacks it. The same goes for `context` and `persist_session` without the session support they need, and for `max_spend_usd` without cost reporting.',
    '- **The setting is ignored with a warning** for `hooks`, `sandbox`, `fallbackModel`, `betas`, `settingSources` and `effort`.',
    '- **`optional: true`** on an MCP file or a skill runs the node without it and records why.',
    '',
    'Archon checks the provider that the node resolves to, also through a tier or an alias. `archon validate workflows` reports the same problems.',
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
    '- **✅** supported, **❌** not supported, **Unknown** not declared by the provider.',
    ...(caveats.length > 0
      ? ['- **A small number** beside a mark points to a line under [Caveats](#caveats).']
      : []),
    '- **Structured output:** `enforced` means that the provider makes the model follow the schema. `best-effort` means that the model is asked to. Archon checks the output either way; see [results](/guides/results/#what-happens-when-the-output-does-not-fit).',
    '- **Structured-output correction:** how Archon asks again, up to 3 times, when the output does not fit the schema or breaks a rule for asks or metric records. `same session` keeps what the agent knows; `fresh session` starts over. `-` means that Archon does not ask again. Claude corrects a schema miss by itself first.',
    '- **Background work observation:** `reported` means that Archon waits for helpers the agent started in the background. `none` means that the provider has none. `unobserved` means that there may be some that Archon cannot see.',
    '- **Reporting rows:** the provider can send this number. A single result may still lack it. See [cost and tokens](/reference/cost-and-tokens/).',
    '- **In-process native tools:** needed for `tools:` on a node, and for a chat assistant to start and manage runs through tools.',
    '- **Strict-mode `required` coverage:** write optional fields as `type: ["string", "null"]`; see [results](/guides/results/#write-the-schema).',
    '',
    'How to log in to a provider and set its options is in [agents](/getting-started/agents/) and [Pi](/getting-started/pi/).',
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
