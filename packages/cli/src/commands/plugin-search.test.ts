import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import type { CatalogPlugin } from '@archon/plugin-manifest/catalog';
import { pluginCommand } from './plugin';

const entry = (id: string, extra: Partial<CatalogPlugin> = {}): CatalogPlugin => ({
  id,
  kind: 'provider',
  name: id.split('/').at(-1) ?? id,
  description: 'Runs agent sessions',
  official: false,
  archived: false,
  archon: null,
  stars: 0,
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
  options: { kind?: string } = {}
): Promise<{ code: number; out: string; err: string }> {
  const log = spyOn(console, 'log').mockImplementation(() => undefined);
  const error = spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const code = await pluginCommand(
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
    );
    return { code, out: log.mock.calls.join('\n'), err: error.mock.calls.join('\n') };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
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

test('a result says when it is unvetted and when this Archon is too old or too new for it', async () => {
  answer = () => catalog([entry('acme/later', { archon: '>=99.0.0' })]);
  const { out } = await search([]);
  expect(out).toContain('unvetted, needs Archon >=99.0.0');
  expect(out).toContain('run code as your user');
});

test('a catalog with a new kind and new fields is still read', async () => {
  answer = () =>
    catalog([{ ...entry('acme/sandbox'), kind: 'isolation', installs: 7 }], { page: 1 });
  expect(ids((await search([], { kind: 'isolation' })).out)).toEqual(['acme/sandbox']);
});

test('an unlisted kind, an unreachable catalog and an unreadable one each fail with the reason', async () => {
  answer = () => catalog([entry('acme/one')]);
  expect(await search([], { kind: 'providr' })).toMatchObject({
    code: 1,
    err: "Error: No plugin of kind 'providr' is listed. Listed kinds: provider",
  });
  answer = () => new Response('', { status: 503 });
  expect((await search([])).err).toContain('HTTP 503. archon plugin add');
  answer = () => Response.json({ schemaVersion: 2, plugins: [] });
  expect((await search([])).err).toContain('This Archon cannot read the plugin catalog');
});
