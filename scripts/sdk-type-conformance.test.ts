// @archon-test-scheduled
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { SDK_TYPE_EXCEPTIONS } from './sdk-type-exceptions';

const ROOT = resolve(import.meta.dir, '..');
const PROOF = join(ROOT, 'packages/providers/src/sdk-boundary-comparisons.ts');
const HELPERS = join(ROOT, 'packages/providers/src/sdk-type-conformance.type-test.ts');
const parsedSources = new Map<string, ts.SourceFile>();

function proofDiagnostics(
  extra = '',
  replacements: ReadonlyMap<string, string> = new Map(),
  proofFile = PROOF
): string[] {
  const comparisons = SDK_TYPE_EXCEPTIONS.flatMap((entry, index) => {
    if (entry.kind !== 'boundary') return [];
    const local = `Local${index}`;
    const sdk = `Sdk${index}`;
    const drift =
      entry.comparison === 'fields'
        ? `FieldDrift<${local}, ${sdk}>`
        : entry.comparison === 'sdk-subset'
          ? `Exclude<${sdk}, ${local}>`
          : `Exclude<${local}, ${sdk}>`;
    const localModule =
      './' +
      relative(join(ROOT, 'packages/providers/src'), join(ROOT, entry.file))
        .replaceAll('\\', '/')
        .replace(/\.(?:[cm]?ts|tsx)$/, '');
    return [
      `
import type { ${entry.name} as ${local} } from ${JSON.stringify(localModule)};
import type { ${entry.name} as ${sdk} } from ${JSON.stringify(entry.sdkModule)};
export type Comparison${index} = AssertNever<${drift}>;
`,
    ];
  }).join('\n');
  // Core's subscription credentials must stay assignable to Pi's OAuth credentials. Core cannot
  // import the Pi SDK and providers cannot import core, so this proof is where they meet.
  const proof = `
import type { AssertNever } from '@archon/provider-contract';
import type { OAuthCredentials as PiOAuthCredentials } from '@earendil-works/pi-ai/oauth';
import type { SubscriptionOAuthCredentials } from '../../core/src/credentials/subscription-oauth';
import type { FieldDrift } from './sdk-type-conformance.type-test';
export type SubscriptionTokenConformance = AssertNever<
  SubscriptionOAuthCredentials extends PiOAuthCredentials ? never : 'incompatible subscription tokens'
>;
${comparisons}
${extra}
`;
  const configPath = join(ROOT, 'packages/providers/tsconfig.json');
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error)
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    join(ROOT, 'packages/providers')
  );
  if (parsed.errors.length) throw new Error('Invalid providers tsconfig');
  // The proof reads core and workflows sources, which are outside the providers project, so it
  // is checked as a plain program rather than as the composite project.
  const options = { ...parsed.options, composite: false };
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile;
  const virtualSources = new Map(
    [...replacements, [proofFile, proof] as const].map(([file, text]) => [
      file.replaceAll('\\', '/'),
      text,
    ])
  );
  host.readFile = file => virtualSources.get(file.replaceAll('\\', '/')) ?? readFile(file);
  // Every case reads the same SDK declarations and sources, so parse each once for the file.
  const getSourceFile = host.getSourceFile;
  host.getSourceFile = (file, language, onError, shouldCreate) => {
    if (virtualSources.has(file.replaceAll('\\', '/')))
      return getSourceFile(file, language, onError, shouldCreate);
    const cached = parsedSources.get(file);
    if (cached) return cached;
    const parsed = getSourceFile(file, language, onError, shouldCreate);
    if (parsed) parsedSources.set(file, parsed);
    return parsed;
  };
  const program = ts.createProgram([proofFile, HELPERS], options, host);
  // Each message leads with the source line it points at, so a test can tell which
  // comparison failed.
  return ts.getPreEmitDiagnostics(program).map(diagnostic => {
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
    if (!diagnostic.file || diagnostic.start === undefined) return message;
    const { line } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
    return `${diagnostic.file.text.split('\n')[line]?.trim()}: ${message}`;
  });
}

test('SDK-free boundary types conform to the installed Claude and Pi declarations', () => {
  expect(proofDiagnostics()).toEqual([]);
});

test('sandbox proof rejects a changed nested field, dictionary value drift and null on every object field', () => {
  const fields = ['network', 'filesystem', 'ripgrep', 'ignoreViolations'];
  const probes = [
    'AssertNever<FieldDrift<{ network?: { allowedDomains?: number[] } }, ClaudeSandboxSettings>>',
    ...fields.map(
      field =>
        `AssertNever<FieldDrift<{ ${field}?: SandboxSettings['${field}'] | null }, ClaudeSandboxSettings>>`
    ),
    'AssertNever<FieldDrift<{ ignoreViolations?: Record<string, number[]> }, ClaudeSandboxSettings>>',
  ];
  const diagnostics = proofDiagnostics(
    `import type { SandboxSettings as ClaudeSandboxSettings } from '@anthropic-ai/claude-agent-sdk';
import type { SandboxSettings } from '../../workflows/src/schemas/provider-options';
` + probes.map((probe, i) => `export type Broken${i} = ${probe};`).join('\n')
  );
  expect(diagnostics).toHaveLength(probes.length);
  for (const diagnostic of diagnostics)
    expect(diagnostic).toContain('does not satisfy the constraint');
});

// One program carries every drift probe. The proof file and one replacement are named with
// Windows separators, so the compiler host must normalize both for any comparison to fail.
test('generated comparisons reject drift in each ledgered boundary type', () => {
  const probes = [
    {
      name: 'SandboxSettings',
      file: 'packages/workflows/src/schemas/provider-options.ts',
      original: 'ignoreViolations: z.record(z.string(), z.array(z.string())).optional()',
      changed: 'ignoreViolations: z.record(z.string(), z.array(z.number())).optional()',
    },
    {
      name: 'EffortLevel',
      file: 'packages/workflows/src/schemas/effort.ts',
      original: 'export type EffortLevel = z.infer<typeof effortLevelSchema>;',
      changed: "export type EffortLevel = Extract<z.infer<typeof effortLevelSchema>, 'low'>;",
      windows: true,
    },
    {
      name: 'OAuthCredentials',
      file: 'packages/core/src/credentials/delivery.ts',
      original: 'export type OAuthCredentials = Record<string, unknown>;',
      changed: 'export type OAuthCredentials = Record<string, string>;',
    },
    {
      name: 'OAuthLoginCallbacks',
      file: 'packages/core/src/credentials/subscription-oauth.ts',
      original: 'onAuth(info: OAuthAuthInfo): void;',
      changed: 'onAuth(info: number): void;',
    },
  ];
  const replacements = new Map(
    probes.map(probe => {
      const file = join(ROOT, probe.file);
      const original = readFileSync(file, 'utf8');
      const changed = original.replace(probe.original, probe.changed);
      expect(changed).not.toBe(original);
      return [probe.windows ? file.replaceAll('/', '\\') : file, changed] as const;
    })
  );
  const diagnostics = proofDiagnostics('', replacements, PROOF.replaceAll('/', '\\'));
  for (const probe of probes) {
    const index = SDK_TYPE_EXCEPTIONS.findIndex(
      entry => entry.kind === 'boundary' && entry.name === probe.name
    );
    expect(index).toBeGreaterThanOrEqual(0);
    expect(diagnostics).toContainEqual(
      expect.stringMatching(
        new RegExp(`^export type Comparison${index} = .*does not satisfy the constraint`, 's')
      )
    );
  }
});
