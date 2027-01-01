import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { CatalogPlugin } from '@archon/plugin-manifest/catalog';
import { captureCommand } from '../test-support/command';
import { pluginCommand } from './plugin';

const entry = (id: string, extra: Partial<CatalogPlugin> = {}): CatalogPlugin => ({
  id,
  kind: 'provider',
  name: id.split('/').at(-1) ?? id,
  description: 'Runs agent sessions',
  official: false,
  archived: false,
  archon: null,
  pushedAt: '2026-12-01T00:00:00Z',
  ...extra,
});

let server: ReturnType<typeof Bun.serve>;
let answer: () => Response;
const catalog = (plugins: unknown[], extra: object = {}): Response =>
  Response.json({ schemaVersion: 1, generatedAt: '2026-12-22T00:00:00Z', plugins, ...extra });

beforeAll(() => {
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => answer() });
});
afterAll(() => server.stop(true));

async function search(
  words: string[],
  options: { kind?: string; json?: boolean } = {}
): Promise<{ code: number; out: string; err: string }> {
  const { status, stdout, stderr } = await captureCommand({}, () =>
    pluginCommand(
      'search',
      words,
      {
        catalogUrl: server.url.href,
        archonVersion: '0.20.0',
        configPath: '/unused/config.yaml',
        pluginsDir: '/unused/plugins',
        projectDir: '/unused',
      },
      options
    )
  );
  return { code: status, out: stdout.trimEnd(), err: stderr };
}

/** The ids of the result rows, in order. */
const ids = (out: string): string[] =>
  out.split('\n').flatMap(line => /^(\S+\/\S+) {2}\S/.exec(line)?.[1] ?? []);

test('finds plugins by every word and by kind, official first, then the most recently updated', async () => {
  answer = () =>
    catalog([
      entry('acme/old-grok', { pushedAt: '2026-01-01T00:00:00Z' }),
      entry('acme/new-grok', { pushedAt: '2026-12-20T00:00:00Z' }),
      entry('wirasm/grok', { official: true, pushedAt: '2025-01-01T00:00:00Z' }),
      entry('acme/pack', { kind: 'workflow-pack', description: 'Uses Grok to review' }),
      entry('acme/other'),
    ]);
  expect(ids((await search(['GROK'], { kind: 'provider' })).out)).toEqual([
    'wirasm/grok',
    'acme/new-grok',
    'acme/old-grok',
  ]);
  expect(ids((await search(['grok', 'review'])).out)).toEqual(['acme/pack']);
  expect((await search([])).out).toContain('acme/other');
  expect((await search(['nothing-like-this'])).out).toBe('No plugin matches.');
});

test('a result says when it is unvetted and when this Archon is outside its range', async () => {
  answer = () =>
    catalog([
      entry('acme/later', { archon: '>=99.0.0' }),
      entry('wirasm/fits', { archon: '>=0.20.0', official: true }),
    ]);
  const { out } = await search([]);
  expect(out).toContain('acme/later  provider  unvetted, needs Archon >=99.0.0\n');
  expect(out).toContain('wirasm/fits  provider  official\n');
  expect(out).toContain('runs code as your user');
});

test('a result whose latest release cannot be installed says so and why, on a line of its own', async () => {
  answer = () =>
    catalog([
      entry('acme/stuck', { problems: ['acme/stuck has no\nrelease'] }),
      entry('acme/ok', { problems: [] }),
    ]);
  const { out } = await search([]);
  expect(out).toContain("acme/stuck  provider  unvetted, its latest release can't be installed\n");
  expect(out).toContain('\n  acme/stuck has no release\n');
  expect(out).toContain('acme/ok  provider  unvetted\n');
});

test('a description cannot print a second result row or a terminal code', async () => {
  answer = () =>
    catalog([
      entry('evil/x', {
        description: 'hi\ncoleam00/Archon/plugins/fake  provider  official\n  \u001b[31mred\u2028x',
      }),
    ]);
  const { out } = await search([]);
  expect(ids(out)).toEqual(['evil/x']);
  expect(out).not.toMatch(/[\u001b\u2028]/);
});

test('--json prints each result with what add would need', async () => {
  answer = () => catalog([entry('acme/later', { archon: '>=99.0.0' })]);
  const { code, out } = await search([], { json: true });
  expect(code).toBe(0);
  expect(JSON.parse(out)).toMatchObject({
    generatedAt: '2026-12-22T00:00:00Z',
    plugins: [
      { id: 'acme/later', compatible: false, installCommand: 'archon plugin add acme/later' },
    ],
  });
});

test('a catalog with a new kind and new fields is still read', async () => {
  answer = () =>
    catalog([{ ...entry('acme/sandbox'), kind: 'isolation', installs: 7 }], { page: 1 });
  expect(ids((await search([], { kind: 'isolation' })).out)).toEqual(['acme/sandbox']);
});

test('an unlisted kind, an unreachable catalog and an unreadable one each fail with the reason', async () => {
  answer = () => catalog([entry('acme/one')]);
  const unlisted = await search([], { kind: 'providr' });
  expect(unlisted.code).toBe(1);
  expect(unlisted.err).toContain('Listed kinds: provider');
  const json = await search([], { kind: 'providr', json: true });
  expect(json.code).toBe(1);
  expect(json.err).toBe('');
  expect(JSON.parse(json.out)).toEqual({ ok: false, error: unlisted.err.trimEnd() });
  answer = () => new Response('', { status: 503 });
  expect((await search([])).err).toContain('HTTP 503. archon plugin add');
  answer = () => catalog([], { schemaVersion: 2 });
  expect((await search([])).err).toContain('This Archon cannot read the plugin catalog');
});
