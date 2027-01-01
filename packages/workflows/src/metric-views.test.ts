import { afterAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { packTreePath, receiptPath } from '@archon/plugin-manifest/store';
import { trackTempRoots } from '@archon/paths/test-utils';
import * as bundleInventory from './defaults/bundle-inventory';
import { discoverItemMetrics, discoverMetricViews } from './metric-views';
import { DEFAULT_WORKFLOW_SOURCE_CONFIG } from './workflow-source';
import type { LiveWorkflowSourceRoots } from './workflow-source/roots';

const track = trackTempRoots();
const indexSpy = spyOn(bundleInventory, 'readBundleIndex').mockResolvedValue(['factory']);
afterAll(() => {
  indexSpy.mockRestore();
});

let root: string;
let roots: LiveWorkflowSourceRoots;

beforeEach(async () => {
  root = track(await mkdtemp(join(tmpdir(), 'archon-metric-views-')));
  roots = {
    kind: 'live',
    config: DEFAULT_WORKFLOW_SOURCE_CONFIG,
    project: join(root, 'project'),
    globalWorkflows: join(root, 'home', 'workflows'),
    globalCommands: join(root, 'home', 'commands'),
    globalScripts: join(root, 'home', 'scripts'),
    bundledWorkflows: join(root, 'bundled'),
    installed: { kind: 'receipts', pluginsDir: join(root, 'home', 'plugins') },
  };
});

const card = (title: string): object => ({ shape: 'count', title, metric: 'factory.items' });

async function write(path: string, content: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content));
}

const declaration = (packDir: string): string => join(packDir, '.shared', 'metric-views.json');

test('a project pack replaces a same-named bundled pack and sits beside other scopes', async () => {
  await write(declaration(join(roots.bundledWorkflows, 'factory')), { cards: [card('Bundled')] });
  await write(declaration(join(roots.project ?? '', '.archon', 'workflows', 'factory')), {
    names: { 'factory.items': 'Items' },
    cards: [card('Project')],
  });
  await write(declaration(join(roots.globalWorkflows, 'home-pack')), { cards: [card('Home')] });
  // A pack folder with no declaration declares nothing.
  await mkdir(join(roots.globalWorkflows, 'quiet', 'flow'), { recursive: true });

  const listing = await discoverMetricViews(roots);
  expect(listing.errors).toEqual([]);
  expect(listing.packs.map(({ pack, source, cards }) => [pack, source, cards[0]?.title])).toEqual([
    ['home-pack', 'global', 'Home'],
    ['factory', 'project', 'Project'],
  ]);
  expect(listing.packs[1]?.names).toEqual({ 'factory.items': 'Items' });
});

test('a score card declares a mean or median statistic and its unit', async () => {
  const score = <S extends string>(statistic: S) =>
    ({
      shape: 'score',
      title: statistic,
      metric: 'factory.minutes',
      statistic,
      unit: 'minutes',
    }) as const;
  await write(declaration(join(roots.globalWorkflows, 'scores')), {
    cards: [score('mean'), score('median')],
  });
  await write(declaration(join(roots.globalWorkflows, 'unknown-statistic')), {
    cards: [score('total')],
  });
  const { statistic: _statistic, ...withoutStatistic } = score('median');
  await write(declaration(join(roots.globalWorkflows, 'no-statistic')), {
    cards: [withoutStatistic],
  });
  const { unit: _unit, ...unitless } = score('median');
  await write(declaration(join(roots.globalWorkflows, 'no-unit')), { cards: [unitless] });

  const listing = await discoverMetricViews(roots);
  expect(listing.packs.map(({ pack }) => pack)).toEqual(['scores']);
  expect(listing.packs[0]?.cards).toEqual([score('mean'), score('median')]);
  expect(listing.errors.map(({ pack }) => pack).sort()).toEqual([
    'no-statistic',
    'no-unit',
    'unknown-statistic',
  ]);
});

test('the bundled scope follows the roots config', async () => {
  await write(declaration(join(roots.bundledWorkflows, 'factory')), { cards: [card('Bundled')] });
  expect((await discoverMetricViews(roots)).packs.map(p => p.source)).toEqual(['bundled']);
  const without = await discoverMetricViews({
    ...roots,
    config: { ...DEFAULT_WORKFLOW_SOURCE_CONFIG, load_default_workflows: false },
  });
  expect(without.packs).toEqual([]);
});

test('a broken declaration is an error naming its pack, and other packs still list', async () => {
  const workflows = join(roots.project ?? '', '.archon', 'workflows');
  await write(declaration(join(workflows, 'not-json')), '{ cards: ');
  await write(declaration(join(workflows, 'bad-shape')), {
    cards: [{ shape: 'gauge', title: 'Speed', metric: 'factory.items' }],
  });
  await write(declaration(join(workflows, 'good')), { cards: [card('Good')] });

  const listing = await discoverMetricViews(roots);
  expect(listing.packs.map(p => p.pack)).toEqual(['good']);
  expect(listing.errors.map(({ pack, source }) => [pack, source])).toEqual([
    ['bad-shape', 'project'],
    ['not-json', 'project'],
  ]);
  expect(listing.errors[0]?.error).toContain('cards.0.shape');
  expect(listing.errors[1]?.error).toContain('is not JSON');
});

test('a scope root that cannot be read is an error, and other scopes still list', async () => {
  await write(roots.globalWorkflows, 'not a folder');
  await write(declaration(join(roots.project ?? '', '.archon', 'workflows', 'good')), {
    cards: [card('Good')],
  });

  const listing = await discoverMetricViews(roots);
  expect(listing.packs.map(p => p.pack)).toEqual(['good']);
  expect(listing.errors.map(({ pack, source }) => [pack, source])).toEqual([
    [roots.globalWorkflows, 'global'],
  ]);
});

test('an unreadable bundle index is a bundled error, and other scopes still list', async () => {
  indexSpy.mockRejectedValueOnce(new Error('bundle-index.json: Duplicate bundle pack'));
  await write(declaration(join(roots.globalWorkflows, 'mine')), { cards: [card('Mine')] });

  const listing = await discoverMetricViews(roots);
  expect(listing.packs.map(p => p.pack)).toEqual(['mine']);
  expect(listing.errors).toEqual([
    {
      pack: roots.bundledWorkflows,
      source: 'bundled',
      error: 'bundle-index.json: Duplicate bundle pack',
    },
  ]);
});

test('an installed pack lists as owner/name', async () => {
  const pluginsDir = join(root, 'home', 'plugins');
  const id = 'acme/packs/factory-kit';
  const commit = 'a'.repeat(40);
  const manifest = {
    schemaVersion: 1,
    kind: 'workflow-pack',
    name: 'factory-kit',
    description: 'fixture pack',
    entrypoints: { count: 'count/count.yaml' },
  };
  const tree = packTreePath(pluginsDir, id, commit);
  await write(join(tree, 'archon-plugin.json'), manifest);
  await write(join(tree, 'count', 'count.yaml'), 'name: count\nnodes: []\n');
  await write(declaration(tree), { cards: [card('Installed')] });
  await write(receiptPath(pluginsDir, id), {
    schemaVersion: 1,
    id,
    manifest,
    commit,
    installedAt: new Date(0).toISOString(),
  });

  const listing = await discoverMetricViews(roots);
  expect(listing.errors).toEqual([]);
  expect(listing.packs.map(({ pack, source }) => [pack, source])).toEqual([
    ['acme/factory-kit', 'installed'],
  ]);
});

test("a pack's item metrics are found where its views are, and a definition the schema does not know is an error", async () => {
  const itemMetrics = (packDir: string): string => join(packDir, '.shared', 'item-metrics.json');
  const mergeRate = { name: 'factory.merge_rate', op: 'share', where: { merged: true } } as const;
  await write(itemMetrics(join(roots.project ?? '', '.archon', 'workflows', 'factory')), {
    metrics: [mergeRate],
  });
  // An expression is not a definition: the file is refused, not half read.
  await write(itemMetrics(join(roots.globalWorkflows, 'clever')), {
    metrics: [{ name: 'clever.rounds', op: 'count', of: 'runs', value: 'rounds / items' }],
  });
  // A pack's metric views do not make it declare item metrics.
  await write(declaration(join(roots.globalWorkflows, 'views-only')), { cards: [card('Views')] });

  const listing = await discoverItemMetrics(roots);
  expect(listing.packs).toEqual([
    { pack: 'factory', key: 'factory', source: 'project', metrics: [mergeRate] },
  ]);
  expect(listing.errors.map(({ pack, source }) => [pack, source])).toEqual([['clever', 'global']]);
});
