import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { gitOutput } from './check-test-cleanup-drift';
import {
  COMPARISONS,
  checkRepository,
  checkSources,
  installedSdkTypes,
  renderComparisons,
} from './check-sdk-type-drift';
import type { SdkTypeException } from './sdk-type-exceptions';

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

test('every entry needs a reason and one ledger entry', () => {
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

test('boundary comparisons need their SDK owner and the comparisons rendered from the ledger', () => {
  const boundary: SdkTypeException = {
    ...entry,
    kind: 'boundary',
    sdkModule: '@earendil-works/pi-ai/oauth',
    comparison: 'fields',
  };
  const rendered = renderComparisons([boundary]);
  expect(rendered).toContain(
    'export type OAuthAuthInfoConformance = AssertNever<FieldDrift<OAuthAuthInfo, SdkOAuthAuthInfo>>;'
  );
  expect(
    renderComparisons([{ ...boundary, comparison: 'local-subset', exactExcept: ['url'] }])
  ).toContain(
    "export type OAuthAuthInfoFields = AssertNever<FieldDrift<Omit<OAuthAuthInfo, 'url'>, Omit<SdkOAuthAuthInfo, 'url'>>>;"
  );
  const withComparisons = (text: string) => new Map([...sources, [COMPARISONS, text]]);
  expect(checkSources(withComparisons(rendered), sdkTypes, [boundary])).toEqual([]);
  // A comparison file that does not match the ledger, or none, is refused.
  for (const text of [
    '',
    rendered.replace(
      'FieldDrift<OAuthAuthInfo, SdkOAuthAuthInfo>',
      'FieldDrift<SdkOAuthAuthInfo, OAuthAuthInfo>'
    ),
  ])
    expect(checkSources(withComparisons(text), sdkTypes, [boundary])).toEqual([
      expect.stringContaining(`${COMPARISONS} is stale`),
    ]);
  expect(
    checkSources(
      withComparisons(renderComparisons([{ ...boundary, sdkModule: 'local/tautology' }])),
      sdkTypes,
      [{ ...boundary, sdkModule: 'local/tautology' }]
    )
  ).toEqual([expect.stringContaining('installed SDK owner')]);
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
