import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { gitOutput } from './check-test-cleanup-drift';
import { checkRepository, checkSources, installedSdkTypes } from './check-sdk-type-drift';
import { CONFORMANCE, type SdkTypeException } from './sdk-type-exceptions';

const sdkTypes = installedSdkTypes();
const file = 'packages/example/src/copy.ts';
const sources = new Map([[file, 'export interface OAuthAuthInfo { url: string }']]);
const entry: SdkTypeException = {
  file,
  name: 'OAuthAuthInfo',
  kind: 'independent',
  reason: 'Synthetic fixture for ledger behavior.',
};

test('resolves installed SDK exports, including re-exports and public subpaths', () => {
  expect(sdkTypes.get('SDKMessage')).toContain('@anthropic-ai/claude-agent-sdk');
  expect(sdkTypes.get('OAuthAuthInfo')).toContain('@earendil-works/pi-ai');
  expect(sdkTypes.get('AgentSessionEvent')).toContain('@earendil-works/pi-coding-agent');
  expect(sdkTypes.has('query')).toBe(false);
});

test('rejects a new same-named SDK type and reports its declaration line', () => {
  expect(checkSources(sources, sdkTypes, [])).toEqual([
    expect.stringContaining(`${file}:1 OAuthAuthInfo matches an exported type`),
  ]);
});

test('ledger entries cover exactly one named declaration', () => {
  expect(checkSources(sources, sdkTypes, [entry])).toEqual([]);
  expect(checkSources(sources, sdkTypes, [])).toHaveLength(1);
  expect(
    checkSources(new Map([[file, 'export interface Renamed { url: string }']]), sdkTypes, [entry])
  ).toEqual([expect.stringContaining('stale SDK type ledger entry')]);
  expect(
    checkSources(
      new Map([
        [file, 'type OAuthAuthInfo = string; namespace Nested { type OAuthAuthInfo = string; }'],
      ]),
      sdkTypes,
      [entry]
    )
  ).toEqual([expect.stringContaining('multiple declarations')]);
});

test('boundary exceptions need an existing conformance file and every entry needs a reason', () => {
  expect(
    checkSources(sources, sdkTypes, [
      {
        ...entry,
        kind: 'boundary',
        conformanceTest: CONFORMANCE,
        sdkModule: '@earendil-works/pi-ai/oauth',
        comparison: 'fields',
      },
    ])
  ).toEqual([expect.stringContaining('conformance file does not exist')]);
  expect(checkSources(sources, sdkTypes, [{ ...entry, reason: '' }])).toEqual([
    expect.stringContaining('needs a reason'),
  ]);
  expect(checkSources(sources, sdkTypes, [entry, entry])).toEqual([
    expect.stringContaining('duplicate SDK type ledger entry'),
  ]);
});

test('checks nested interfaces, aliases, TSX and declarations but allows imports and provider sources', () => {
  const text = 'namespace Nested { export type OAuthAuthInfo = string; }';
  expect(
    checkSources(
      new Map([
        ['packages/example/src/copy.tsx', text],
        ['packages/example/src/copy.d.ts', text],
      ]),
      sdkTypes,
      []
    )
  ).toHaveLength(2);
  expect(
    checkSources(
      new Map([
        [
          'packages/example/src/import.ts',
          "import type { OAuthAuthInfo } from '@earendil-works/pi-ai/oauth';",
        ],
        ['packages/providers/src/copy.ts', text],
        ['packages/providers/src/codex/protocol/copy.ts', text],
      ]),
      sdkTypes,
      []
    )
  ).toEqual([]);
});

const trackTempRoot = trackTempRoots();

test('boundary comparisons require their SDK owner and their own comparison', () => {
  const boundary: SdkTypeException = {
    ...entry,
    kind: 'boundary',
    sdkModule: '@earendil-works/pi-ai/oauth',
    comparison: 'fields',
    conformanceTest: CONFORMANCE,
  };
  const proof = (body: string) =>
    new Map([
      ...sources,
      [
        CONFORMANCE,
        `import type { OAuthAuthInfo as SdkOAuthAuthInfo } from '@earendil-works/pi-ai/oauth';
import type { OAuthAuthInfo } from '../packages/example/src/copy';
${body}`,
      ],
    ]);
  const valid = 'export type C = AssertNever<FieldDrift<OAuthAuthInfo, SdkOAuthAuthInfo>>;';
  expect(checkSources(proof(valid), sdkTypes, [boundary])).toEqual([]);
  expect(
    checkSources(proof(valid), sdkTypes, [{ ...boundary, sdkModule: 'local/tautology' }])
  ).toEqual([
    expect.stringContaining("must import OAuthAuthInfo as SdkOAuthAuthInfo from 'local/tautology'"),
    expect.stringContaining('installed SDK owner'),
  ]);
  // A missing comparison, or one in the wrong direction, does not satisfy the entry.
  for (const body of ['', 'export type C = AssertNever<Exclude<OAuthAuthInfo, SdkOAuthAuthInfo>>;'])
    expect(checkSources(proof(body), sdkTypes, [boundary])).toEqual([
      expect.stringContaining(
        'must assert AssertNever<FieldDrift<OAuthAuthInfo, SdkOAuthAuthInfo>>'
      ),
    ]);
  for (const extension of ['.ts', '.d.ts', '.d.mts', '.d.cts']) {
    const invalid = { ...boundary, conformanceTest: `scripts/vacuous${extension}` };
    expect(
      checkSources(proof(valid), sdkTypes, [
        // @ts-expect-error Arbitrary proof paths cannot satisfy the boundary contract.
        invalid,
      ])
    ).toEqual([expect.stringContaining('boundary comparisons must use')]);
  }
});

test('repository scan detects an untracked collision before staging', () => {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'sdk-type-git-')));
  const actual = resolve(import.meta.dir, '..');
  gitOutput(['init', '--quiet'], root);
  mkdirSync(join(root, 'packages/providers'), { recursive: true });
  symlinkSync(join(actual, 'node_modules'), join(root, 'node_modules'), 'junction');
  symlinkSync(
    join(actual, 'packages/providers/node_modules'),
    join(root, 'packages/providers/node_modules'),
    'junction'
  );
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(root, 'copy.ts'), 'export interface SDKMessage {}');
  expect(gitOutput(['ls-files', '--cached'], root)).toBe('');
  expect(checkRepository(root)).toContainEqual(
    expect.stringContaining('copy.ts:1 SDKMessage matches an exported type')
  );
});
