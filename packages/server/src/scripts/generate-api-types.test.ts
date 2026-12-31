/**
 * Tests for the `--check` guard in `generate-api-types.ts` (#2586).
 *
 * The contract under test is the decision: stale content is rejected, an
 * equivalent CRLF checkout is not, and check mode leaves the file alone. That
 * decision is exercised in-process against a temp fixture.
 *
 * It never runs the script whole: `bun run check:api-types` does, as its own CI step and in
 * `validate`. A test that regenerated the types would rewrite the committed file and race its
 * own timeout to restore it (#2931). What the types say is `openapi-types.test.ts`.
 */
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { removeTempTree } from '@archon/paths/test-utils';
import { applyApiTypes, formatApiTypes } from './generate-api-types';

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map(removeTempTree));
});

async function fixture(contents: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'archon-api-types-'));
  tempRoots.push(root);
  const outputPath = join(root, 'api.generated.d.ts');
  await writeFile(outputPath, contents);
  return outputPath;
}

test('check rejects stale API types without rewriting them', async () => {
  const stale = 'export interface paths {}\n// stale test declaration\n';
  const outputPath = await fixture(stale);

  const outcome = await applyApiTypes({
    outputPath,
    generated: 'export interface paths {}\n',
    checkOnly: true,
  });

  expect(outcome).toBe('stale');
  expect(await readFile(outputPath, 'utf8')).toBe(stale);
});

test('check accepts API types that match the generator', async () => {
  const generated = 'export interface paths {}\n';
  const outputPath = await fixture(generated);

  expect(await applyApiTypes({ outputPath, generated, checkOnly: true })).toBe('ok');
  expect(await readFile(outputPath, 'utf8')).toBe(generated);
});

test('check accepts a CRLF checkout of equivalent types', async () => {
  const crlf = 'export interface paths {}\r\ntype Id = string;\r\n';
  const outputPath = await fixture(crlf);

  const outcome = await applyApiTypes({
    outputPath,
    generated: 'export interface paths {}\ntype Id = string;\n',
    checkOnly: true,
  });

  expect(outcome).toBe('ok');
  expect(await readFile(outputPath, 'utf8')).toBe(crlf);
});

test('generate mode writes the types', async () => {
  const generated = 'export interface paths {}\n';
  const outputPath = await fixture('// outdated\n');

  expect(await applyApiTypes({ outputPath, generated, checkOnly: false })).toBe('written');
  expect(await readFile(outputPath, 'utf8')).toBe(generated);
});

test('Biome formats API types larger than a pipe buffer with repository style and LF', () => {
  const output = Array.from(
    { length: 2_000 },
    (_, index) => `export type Value${index}={value:"value${index}"}`
  ).join('\r\n');
  const formatted = formatApiTypes(output);
  expect(formatted).toStartWith("export type Value0 = { value: 'value0' };\n");
  expect(formatted).toEndWith("export type Value1999 = { value: 'value1999' };\n");
  expect(formatted).not.toContain('\r');
  expect(formatApiTypes(formatted)).toBe(formatted);
});

test('Biome rejects invalid generated types instead of returning unformatted output', () => {
  expect(() => formatApiTypes('export type Broken = {')).toThrow(
    'Biome failed formatting API types'
  );
});
