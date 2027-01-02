/**
 * The run cleanup operations: each lists without `yes` and removes nothing, removes with it
 * exactly what its owner selects, and turns what stops it into a typed refusal that carries
 * what was already removed.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { chmod, mkdir, mkdtemp, rename, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import {
  getArchonConfigPath,
  getArchonWorkspacesPath,
  getFileStoreRoot,
  getRunArtifactsDirForRoot,
  getRunLogPathForRoot,
  getRunWorkflowSourceDirForRoot,
  getWorkflowSourceStoreDirForRoot,
} from '@archon/paths/archon-paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import type {
  DeletedWorkflowRun,
  RunEventRetention,
  RunEventRetentionBatch,
  RunFilesRetention,
} from '@archon/workflows/store';
import { otherStoreHistory } from '../config/store-selection';
import { invokeOperation } from './operation';
import { operatorOperations } from './operator-operations';
import type { RunCleanupDeps } from './run-cleanup-operations';
import type { RunActor } from './run-authorization';

const OPERATOR: RunActor = { kind: 'operator' };
const roots = trackTempRoots();
const prior = Object.fromEntries(
  ['ARCHON_HOME', 'ARCHON_DOCKER', 'WORKSPACE_PATH', 'DATABASE_URL'].map(key => [
    key,
    process.env[key],
  ])
);
let root: string;

beforeEach(async () => {
  process.env.ARCHON_HOME = roots(await mkdtemp(join(tmpdir(), 'run-cleanup-')));
  process.env.ARCHON_DOCKER = '';
  process.env.WORKSPACE_PATH = '';
  // The orphan cleanup names the store it opened: SQLite, as no DATABASE_URL is set.
  delete process.env.DATABASE_URL;
  root = join(getArchonWorkspacesPath(), 'owner', 'repo');
});
afterEach(() => {
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const owner = (runId: string): DeletedWorkflowRun => ({
  id: runId,
  output_root: root,
  codebase_id: null,
});
const DAY = 24 * 60 * 60 * 1000;

async function writeRunFiles(runId: string): Promise<string[]> {
  const artifacts = getRunArtifactsDirForRoot(root, runId);
  const source = getRunWorkflowSourceDirForRoot(root, runId);
  const log = getRunLogPathForRoot(root, runId);
  for (const dir of [artifacts, source, join(root, 'logs')]) await mkdir(dir, { recursive: true });
  await writeFile(join(artifacts, 'out.txt'), 'x'.repeat(2048));
  await writeFile(join(source, 'workflow.yaml'), 'y');
  await writeFile(log, 'z');
  return [artifacts, log, source];
}

async function age(paths: readonly string[], ms: number): Promise<void> {
  const then = new Date(Date.now() - ms);
  for (const path of paths) await utimes(path, then, then);
}

type Store = RunCleanupDeps['runCleanup']['store'];

/**
 * A store whose guards already ran: `old` are the runs past the old-run window, which the
 * delete removes once, and `eligible`/`kept` the runs retention lists, retiring them once.
 * `events` is the compactable event rows, and `revisions` the prunable state revisions.
 */
function fakeStore(
  options: {
    old?: DeletedWorkflowRun[];
    oldEvents?: number;
    eligible?: DeletedWorkflowRun[];
    kept?: RunFilesRetention['kept'];
    events?: number;
    revisions?: number;
    withRow?: readonly string[];
    deleteOld?: (
      days: number,
      options?: { limit?: number }
    ) => Promise<{ runs: DeletedWorkflowRun[]; events: RunEventRetention }>;
    deleteOrphaned?: (batch: {
      after: string | null;
      limit: number;
    }) => Promise<RunEventRetentionBatch>;
    prune?: () => Promise<{ count: number }>;
  } = {}
) {
  const calls: string[] = [];
  let old = options.old ?? [];
  let oldEvents = options.oldEvents ?? 0;
  let revisions = options.revisions ?? 0;
  const retired = new Set<string>();
  let events = options.events ?? 0;
  const store = {
    listOldWorkflowRuns: async () => ({ runs: old }),
    countDeletedRunEvents: async (): Promise<RunEventRetention> => ({
      kind: 'events',
      events: oldEvents,
    }),
    deleteOldWorkflowRuns:
      options.deleteOld ??
      (async (_days: number, opts?: { limit?: number }) => {
        calls.push('delete');
        const limit = opts?.limit;
        const runs = limit === undefined ? old : old.slice(0, limit);
        old = limit === undefined ? [] : old.slice(limit);
        return { runs, events: { kind: 'events' as const, events: 0 } };
      }),
    deleteOrphanedArchivedEvents:
      options.deleteOrphaned ??
      (async (): Promise<RunEventRetentionBatch> => {
        const removed = oldEvents;
        oldEvents = 0;
        return { kind: 'events', events: removed, next: null };
      }),
    countPrunableStateRevisions: async () => ({ count: revisions }),
    pruneStateRevisions:
      options.prune ??
      (async () => {
        calls.push('prune');
        const count = revisions;
        revisions = 0;
        return { count };
      }),
    getCodebase: async () => null,
    findStart: async () => null,
    getStartReceipt: async () => null,
    getResourceStartRequest: async () => null,
    getWorkflowRun: async (runId: string) => (options.withRow?.includes(runId) ? {} : null),
    canBeShared: () => false,
    listRunFilesRetention: async () => ({
      eligible: (options.eligible ?? []).filter(run => !retired.has(run.id)),
      kept: options.kept ?? [],
    }),
    retireRunFiles: async (ids: readonly string[]) => {
      const runIds = (options.eligible ?? [])
        .map(run => run.id)
        .filter(runId => ids.includes(runId) && !retired.has(runId));
      for (const runId of runIds) retired.add(runId);
      return { runIds };
    },
    countRunEventsPastRetention: async (): Promise<RunEventRetention> => ({
      kind: 'events',
      events,
    }),
    deleteRunEventsPastRetention: async (): Promise<RunEventRetentionBatch> => {
      const removed = events;
      events = 0;
      return { kind: 'events', events: removed, next: null };
    },
  } as unknown as Store;
  return { store, calls };
}

function call<N extends 'runDeleteOld' | 'runRemoveOrphanFiles' | 'runRetireFiles'>(
  name: N,
  store: Store,
  input: Record<string, unknown>
) {
  return invokeOperation(
    operatorOperations[name],
    { runCleanup: { store }, userOf: async () => null },
    input,
    OPERATOR,
    'test'
  );
}

// A read-only directory stops neither root nor Windows from removing its entries.
const permissionsHold = process.platform !== 'win32' && process.getuid?.() !== 0;

test('runDeleteOld lists without yes, removing nothing, and deletes with their files with yes', async () => {
  const deleted = await writeRunFiles(id(1));
  // A run the store keeps (recent, or a parent whose sub-run is live) is not among its old runs.
  const kept = await writeRunFiles(id(2));
  const { store, calls } = fakeStore({ old: [owner(id(1))], oldEvents: 14, revisions: 3 });

  const listed = await call('runDeleteOld', store, {});
  expect(listed).toEqual({
    ok: true,
    result: {
      days: 7,
      applied: false,
      runs: [{ id: id(1), codebaseId: null }],
      events: { removed: 14 },
      stateRevisions: 3,
    },
  });
  expect(calls).toEqual([]);
  for (const path of [...deleted, ...kept]) expect(existsSync(path)).toBe(true);

  const applied = await call('runDeleteOld', store, { days: 7, yes: true });
  if (!applied.ok || !applied.result.applied) throw new Error('expected an applied delete');
  expect(calls).toEqual(['delete', 'prune']);
  expect(applied.result.runs).toEqual([{ id: id(1), codebaseId: null }]);
  expect(applied.result.events).toEqual({ removed: 14 });
  expect(applied.result.stateRevisions).toBe(3);
  expect(applied.result.files.removedBytes).toBeGreaterThan(2048);
  for (const path of deleted) expect(existsSync(path)).toBe(false);
  for (const path of kept) expect(existsSync(path)).toBe(true);
});

test('runDeleteOld removes the shared workflow source entries only the deleted runs used', async () => {
  const entry = join(getWorkflowSourceStoreDirForRoot(root), 'a'.repeat(64));
  await mkdir(entry, { recursive: true });
  await writeFile(join(entry, 'workflow.yaml'), 'y');
  const link = getRunWorkflowSourceDirForRoot(root, id(1));
  await mkdir(dirname(link), { recursive: true });
  await symlink(
    relative(dirname(link), entry),
    link,
    process.platform === 'win32' ? 'junction' : 'dir'
  );

  const outcome = await call('runDeleteOld', fakeStore({ old: [owner(id(1))] }).store, {
    yes: true,
  });
  if (!outcome.ok || !outcome.result.applied) throw new Error('expected an applied delete');
  expect(outcome.result.files.removedSourceEntries).toBe(1);
  expect(existsSync(entry)).toBe(false);
});

test('runDeleteOld refuses removal_incomplete with the deleted runs when pruning fails', async () => {
  const { store } = fakeStore({
    old: [owner(id(1))],
    prune: async () => {
      throw new Error('state unavailable');
    },
  });
  const outcome = await call('runDeleteOld', store, { yes: true });
  if (outcome.ok) throw new Error('expected a refusal');
  expect(outcome.refusal).toMatchObject({
    code: 'removal_incomplete',
    message:
      'Deleted 1 run(s) older than 7 days, but failed to prune state revisions: state unavailable. The runs stay deleted.',
    result: { days: 7, runs: [{ id: id(1), codebaseId: null }] },
  });
  expect(
    outcome.refusal.code === 'removal_incomplete' && outcome.refusal.result
  ).not.toHaveProperty('stateRevisions');
});

test('runDeleteOld removes each batch files before the next batch and refuses removal_incomplete when a later batch fails', async () => {
  const batchOneRuns = Array.from({ length: 50 }, (_, index) => owner(id(index + 1)));
  const firstRunFiles = await writeRunFiles(id(1));
  const untouchedFiles = await writeRunFiles(id(51));
  let firstBatchFilesRemovedBeforeSecondBatch = false;
  let attempt = 0;
  const { store, calls } = fakeStore({
    old: [...batchOneRuns, owner(id(51))],
    deleteOld: async () => {
      calls.push('delete');
      attempt += 1;
      if (attempt === 1) {
        return { runs: batchOneRuns, events: { kind: 'events', events: 0 } };
      }
      firstBatchFilesRemovedBeforeSecondBatch = firstRunFiles.every(path => !existsSync(path));
      throw new Error('Failed to clean up old workflow runs: disk full');
    },
  });

  const outcome = await call('runDeleteOld', store, { days: 7, yes: true });
  if (outcome.ok) throw new Error('expected a refusal');
  expect(calls).toEqual(['delete', 'delete']);
  expect(firstBatchFilesRemovedBeforeSecondBatch).toBe(true);
  expect(outcome.refusal).toMatchObject({
    code: 'removal_incomplete',
    message:
      'Deleted 50 run(s) older than 7 days, but cleanup did not finish: Failed to clean up old workflow runs: disk full. The runs stay deleted.',
    result: {
      days: 7,
      events: { removed: 0 },
    },
  });
  if (outcome.refusal.code !== 'removal_incomplete') throw new Error('expected removal_incomplete');
  expect(outcome.refusal.result.runs).toHaveLength(50);
  expect(outcome.refusal.result).not.toHaveProperty('stateRevisions');
  expect(outcome.refusal.result.files.removedBytes).toBeGreaterThan(2048);
  for (const path of firstRunFiles) expect(existsSync(path)).toBe(false);
  for (const path of untouchedFiles) expect(existsSync(path)).toBe(true);
});

test('runDeleteOld refuses removal_incomplete when archive purge fails after earlier batches committed', async () => {
  const committedFiles = await writeRunFiles(id(1));
  let archiveBatch = 0;
  const { store, calls } = fakeStore({
    old: [owner(id(1))],
    deleteOrphaned: async () => {
      archiveBatch += 1;
      if (archiveBatch === 1) return { kind: 'events', events: 4, next: 'archive:4' };
      throw new Error('Failed to clean up archived events of deleted workflow runs: disk full');
    },
  });

  const outcome = await call('runDeleteOld', store, { days: 7, yes: true });
  if (outcome.ok) throw new Error('expected a refusal');
  expect(calls).toEqual(['delete']);
  expect(outcome.refusal).toMatchObject({
    code: 'removal_incomplete',
    message:
      'Deleted 1 run(s) older than 7 days, but cleanup did not finish: Failed to clean up archived events of deleted workflow runs: disk full. The runs stay deleted.',
    result: {
      days: 7,
      runs: [{ id: id(1), codebaseId: null }],
      events: { removed: 4 },
    },
  });
  if (outcome.refusal.code !== 'removal_incomplete') throw new Error('expected removal_incomplete');
  expect(outcome.refusal.result).not.toHaveProperty('stateRevisions');
  expect(outcome.refusal.result.files.removedBytes).toBeGreaterThan(2048);
  for (const path of committedFiles) expect(existsSync(path)).toBe(false);
});

test('runDeleteOld rethrows when deleteOldWorkflowRuns fails before committing anything', async () => {
  const keptFiles = await writeRunFiles(id(1));
  const { store } = fakeStore({
    old: [owner(id(1))],
    deleteOld: async () => {
      throw new Error('Failed to clean up old workflow runs: database locked');
    },
  });

  await expect(call('runDeleteOld', store, { days: 7, yes: true })).rejects.toThrow(
    'Failed to clean up old workflow runs: database locked'
  );
  for (const path of keptFiles) expect(existsSync(path)).toBe(true);
});

test.skipIf(!permissionsHold)(
  'a path a removal leaves is refused with what went, and the orphan retry removes it once it is old',
  async () => {
    const [artifacts] = await writeRunFiles(id(1));
    // A run directory inside a read-only directory loses its contents but not itself.
    const parent = join(artifacts ?? '', '..');
    await chmod(parent, 0o500);
    try {
      const outcome = await call('runDeleteOld', fakeStore({ old: [owner(id(1))] }).store, {
        yes: true,
      });
      if (outcome.ok || outcome.refusal.code !== 'removal_incomplete')
        throw new Error('expected removal_incomplete');
      expect(outcome.refusal.result.files.failed.map(({ path }) => path)).toEqual([
        artifacts ?? '',
      ]);
      expect(outcome.refusal.result.files.removedBytes).toBeGreaterThan(0);
      expect(outcome.refusal.message).toContain(
        'runRemoveOrphanFiles with yes (on the CLI: `archon workflow cleanup --orphans --yes`)'
      );
      expect(outcome.refusal.message).toContain('6 hours past its last change');
    } finally {
      await chmod(parent, 0o700);
    }

    // The cause is fixed; the retry runs at once, and the path has just changed.
    const orphans = fakeStore().store;
    const early = await call('runRemoveOrphanFiles', orphans, { yes: true });
    if (!early.ok) throw new Error('expected a listing');
    expect(early.result).toMatchObject({ applied: false, scan: { orphans: [] } });
    expect(early.result.scan.deferred.paths.map(({ path }) => path)).toEqual([artifacts ?? '']);
    expect(existsSync(artifacts ?? '')).toBe(true);

    await age([artifacts ?? ''], DAY);
    expect(await call('runRemoveOrphanFiles', orphans, { yes: true })).toMatchObject({
      ok: true,
      result: { applied: true },
    });
    expect(existsSync(artifacts ?? '')).toBe(false);
  }
);

test('runRemoveOrphanFiles lists without yes, and with yes removes only what it listed', async () => {
  const orphan = await writeRunFiles(id(1));
  const withRow = await writeRunFiles(id(2));
  await age([...orphan, ...withRow], DAY);
  const { store } = fakeStore({ withRow: [id(2)] });

  const listed = await call('runRemoveOrphanFiles', store, {});
  if (!listed.ok) throw new Error('expected a listing');
  expect(listed.result).toMatchObject({ applied: false, openedStore: 'sqlite' });
  expect(listed.result.scan.orphans.map(({ path }) => path).sort()).toEqual([...orphan].sort());
  for (const path of [...orphan, ...withRow]) expect(existsSync(path)).toBe(true);

  expect(await call('runRemoveOrphanFiles', store, { yes: true })).toMatchObject({
    ok: true,
    result: { applied: true, removed: { failed: [] } },
  });
  for (const path of orphan) expect(existsSync(path)).toBe(false);
  for (const path of withRow) expect(existsSync(path)).toBe(true);
});

test('runRemoveOrphanFiles reclaims a source entry an interrupted cleanup withdrew', async () => {
  // The only candidate: payload a stopped sweep moved out of the store but did not remove.
  const leftover = join(getWorkflowSourceStoreDirForRoot(root), '.removing-interrupted');
  await mkdir(leftover, { recursive: true });
  await writeFile(join(leftover, 'workflow.yaml'), 'y');

  const outcome = await call('runRemoveOrphanFiles', fakeStore().store, { yes: true });
  if (!outcome.ok || !outcome.result.applied) throw new Error('expected a removal');
  expect(outcome.result.removed.removedSourceEntries).toBe(1);
  expect(existsSync(leftover)).toBe(false);
});

test('runRemoveOrphanFiles refuses other_store_history with yes and removes nothing', async () => {
  const orphan = await writeRunFiles(id(1));
  await age(orphan, DAY);
  // The opened store is SQLite; a file store's history beside it holds runs it has no row for.
  await mkdir(getFileStoreRoot(), { recursive: true });
  await writeFile(join(getFileStoreRoot(), 'head.json'), '{}');

  const outcome = await call('runRemoveOrphanFiles', fakeStore().store, { yes: true });
  expect(outcome).toMatchObject({
    ok: false,
    refusal: { code: 'other_store_history', others: `a file store (${getFileStoreRoot()})` },
  });
  for (const path of orphan) expect(existsSync(path)).toBe(true);
  // Without yes it still lists them, so the operator can check the paths by hand.
  expect(await call('runRemoveOrphanFiles', fakeStore().store, {})).toMatchObject({
    ok: true,
    result: { applied: false },
  });
});

test('a file store whose head is being replaced on Windows still counts as other history', async () => {
  const head = join(getFileStoreRoot(), 'head.json');
  await mkdir(getFileStoreRoot(), { recursive: true });
  await writeFile(head, '{}');
  const platform = process.platform;
  const real = fsPromises.readFile;
  let gaps = 1;
  const read = spyOn(fsPromises, 'readFile').mockImplementation(((
    path: Parameters<typeof real>[0],
    options?: Parameters<typeof real>[1]
  ) =>
    String(path) === head && gaps-- > 0
      ? Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
      : real(path, options as never)) as typeof real);
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    expect(await otherStoreHistory('sqlite')).toBe(`a file store (${getFileStoreRoot()})`);
    expect(gaps).toBeLessThan(1);
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
    read.mockRestore();
  }
});

test('runRetireFiles lists what it would free, and removes the same with yes, keeping rows', async () => {
  const paths = await writeRunFiles(id(1));
  const kept = await writeRunFiles(id(2));
  const { store } = fakeStore({
    eligible: [owner(id(1))],
    kept: [{ run: owner(id(2)), reason: 'live_sub_run' }],
    events: 42,
  });

  const listed = await call('runRetireFiles', store, {});
  if (!listed.ok) throw new Error('expected a listing');
  expect(listed.result).toMatchObject({
    applied: false,
    projects: [{ root, runs: 1 }],
    kept: [{ runId: id(2), reason: 'live_sub_run' }],
    events: { removed: 42 },
  });
  for (const path of [...paths, ...kept]) expect(existsSync(path)).toBe(true);

  const applied = await call('runRetireFiles', store, { yes: true });
  if (!applied.ok) throw new Error('expected a removal');
  expect(applied.result).toMatchObject({ applied: true, events: { removed: 42 } });
  expect(applied.result.projects).toEqual(listed.result.projects);
  for (const path of paths) expect(existsSync(path)).toBe(false);
  for (const path of kept) expect(existsSync(path)).toBe(true);
});

test('runRetireFiles keeps a run whose run directory links outside the workspace', async () => {
  const elsewhere = roots(await mkdtemp(join(tmpdir(), 'run-cleanup-linked-')));
  const paths = await writeRunFiles(id(1));
  await rename(join(root, 'logs'), join(elsewhere, 'logs'));
  await symlink(join(elsewhere, 'logs'), join(root, 'logs'));

  const outcome = await call('runRetireFiles', fakeStore({ eligible: [owner(id(1))] }).store, {
    yes: true,
  });
  expect(outcome).toMatchObject({
    ok: true,
    result: { kept: [{ runId: id(1), reason: 'outside_workspace' }] },
  });
  for (const path of paths) expect(existsSync(path)).toBe(true);
});

test.skipIf(!permissionsHold)(
  'runRetireFiles refuses removal_incomplete with the pass, naming the path it could not remove',
  async () => {
    const [artifacts] = await writeRunFiles(id(1));
    const parent = join(artifacts ?? '', '..');
    await chmod(parent, 0o500);
    try {
      const outcome = await call('runRetireFiles', fakeStore({ eligible: [owner(id(1))] }).store, {
        yes: true,
      });
      if (outcome.ok || outcome.refusal.code !== 'removal_incomplete')
        throw new Error('expected removal_incomplete');
      expect(outcome.refusal.result.failed.map(({ path }) => path)).toContain(artifacts ?? '');
      // The log and source went; the pass shows their bytes, with no run cleared whole.
      expect(outcome.refusal.result.projects).toMatchObject([{ root, runs: 0 }]);
    } finally {
      await chmod(parent, 0o700);
    }
  }
);

test('runRetireFiles refuses retention_off when retention.days is false, and removes nothing', async () => {
  const paths = await writeRunFiles(id(1));
  await writeFile(getArchonConfigPath(), 'retention:\n  days: false\n');
  for (const input of [{}, { yes: true }]) {
    const outcome = await call(
      'runRetireFiles',
      fakeStore({ eligible: [owner(id(1))] }).store,
      input
    );
    expect(outcome).toMatchObject({ ok: false, refusal: { code: 'retention_off' } });
    if (!outcome.ok) expect(outcome.refusal.message).toContain(getArchonConfigPath());
  }
  for (const path of paths) expect(existsSync(path)).toBe(true);
});

test('a negative window is refused as input_invalid before anything is read', async () => {
  const { store, calls } = fakeStore({ old: [owner(id(1))] });
  expect(await call('runDeleteOld', store, { days: -1, yes: true })).toMatchObject({
    ok: false,
    refusal: { code: 'input_invalid' },
  });
  expect(calls).toEqual([]);
});
