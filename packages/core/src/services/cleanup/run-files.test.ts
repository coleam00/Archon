import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import {
  chmod,
  lstat,
  lutimes,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import {
  getCaptureSourceDir,
  getArchonWorkspacesPath,
  getRunArtifactsDirForRoot,
  getRunLogPathForRoot,
  getRunWorkflowSourceDirForRoot,
  getWorkflowSourceStoreDirForRoot,
} from '@archon/paths/archon-paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createFileWorkflowHost } from '../../workflows/file-host';
import {
  ORPHAN_MIN_AGE_MS,
  findOrphanRunFiles,
  removeOrphanRunFiles,
  removeRunFiles,
  removeRunPaths,
} from './run-files';

const roots = trackTempRoots();
const prior = Object.fromEntries(
  ['ARCHON_HOME', 'ARCHON_DOCKER', 'WORKSPACE_PATH', 'DATABASE_URL'].map(key => [
    key,
    process.env[key],
  ])
);
let projectRoot: string;

beforeEach(async () => {
  process.env.ARCHON_HOME = roots(await mkdtemp(join(tmpdir(), 'run-files-')));
  process.env.ARCHON_DOCKER = '';
  process.env.WORKSPACE_PATH = '';
  process.env.DATABASE_URL = '';
  projectRoot = join(getArchonWorkspacesPath(), 'owner', 'repo');
});
afterEach(() => {
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const noCodebase = { getCodebase: async () => null };
const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

/** The three paths of a run, each holding `bytes` bytes of file content. */
async function writeRunFiles(root: string, runId: string, bytes = 10): Promise<string[]> {
  const artifacts = getRunArtifactsDirForRoot(root, runId);
  const source = getRunWorkflowSourceDirForRoot(root, runId);
  const log = getRunLogPathForRoot(root, runId);
  await mkdir(join(artifacts, 'nested'), { recursive: true });
  await writeFile(join(artifacts, 'nested', 'out.txt'), 'a'.repeat(bytes));
  await mkdir(source, { recursive: true });
  await writeFile(join(source, 'workflow.yaml'), 'b'.repeat(bytes));
  await mkdir(join(root, 'logs'), { recursive: true });
  await writeFile(log, 'c'.repeat(bytes));
  return [artifacts, log, source];
}

async function age(paths: string[], ms: number): Promise<void> {
  const when = new Date(Date.now() - ms);
  for (const path of paths) await utimes(path, when, when);
}

test("removes a deleted run's artifacts, log and frozen source and counts their bytes", async () => {
  const paths = await writeRunFiles(projectRoot, id(1), 100);
  const kept = await writeRunFiles(projectRoot, id(2));
  const report = await removeRunFiles(
    [{ id: id(1), output_root: projectRoot, codebase_id: null }],
    noCodebase
  );
  for (const path of paths) expect(existsSync(path)).toBe(false);
  for (const path of kept) expect(existsSync(path)).toBe(true);
  expect(report.failed).toEqual([]);
  expect(report.unlocated).toEqual([]);
  // Three files of 100 bytes, plus the directory entries the walk counts.
  expect(report.removedBytes).toBeGreaterThanOrEqual(300);
});

test('a source captured for a recorded start is found and removed with its run, and is no orphan while the run exists', async () => {
  const host = await createFileWorkflowHost(join(process.env.ARCHON_HOME ?? '', 'store'));
  const run = await host.deps.store.createWorkflowRun({ workflow_name: 'w', user_message: '' });
  const captures = [run.id, id(1)].map(runId =>
    getCaptureSourceDir(getRunWorkflowSourceDirForRoot(projectRoot, runId), id(9))
  );
  for (const capture of captures) {
    await mkdir(capture, { recursive: true });
    await writeFile(join(capture, 'workflow.yaml'), 'b');
  }
  await age(captures, ORPHAN_MIN_AGE_MS + 60_000);
  const [ofRun = '', ofNone = ''] = captures;
  const { orphans } = await findOrphanRunFiles(host.deps.store);
  expect(orphans.map(({ path }) => path)).toEqual([ofNone]);

  const report = await removeRunFiles(
    [{ id: run.id, output_root: projectRoot, codebase_id: null }],
    noCodebase
  );
  expect(report.failed).toEqual([]);
  expect([ofRun, ofNone].map(path => existsSync(path))).toEqual([false, true]);
});

test('the files of a start that waits are no orphans, and those of a withdrawn start are', async () => {
  const host = await createFileWorkflowHost(join(process.env.ARCHON_HOME ?? '', 'store'));
  const { store } = host.deps;
  const bindingId = 'b';
  const starts = [id(1), id(2)].map(startId => ({ startId, receiptId: crypto.randomUUID() }));
  const artifacts: string[] = [];
  for (const { startId, receiptId } of starts) {
    const [path = ''] = await writeRunFiles(projectRoot, startId);
    artifacts.push(path);
    await store.acceptStartReceipt({
      receipt: {
        id: receiptId,
        sourceInstanceId: 'source',
        deliveryId: null,
        contentDigest: 'digest',
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: null,
      },
      outcome: 'matched',
      startIds: { [bindingId]: startId },
      bindings: [
        {
          bindingId,
          bindingRevision: null,
          hostId: 'host',
          runAsUserId: 'operator',
          resource: 'r',
          overlap: 'queue',
          launch: { cwd: '/p', workflowName: 'w', inputs: {}, isolation: { kind: 'in-place' } },
        },
      ],
    });
  }
  await age(artifacts, ORPHAN_MIN_AGE_MS + 60_000);
  const [, withdrawn] = starts;
  await store.withdrawStartBinding({
    receiptId: withdrawn?.receiptId ?? '',
    bindingId,
    from: 'unprepared',
    act: { via: 'cli', by: null, byProof: null, fromRun: null },
  });

  const { orphans } = await findOrphanRunFiles(store);
  expect(orphans.map(({ path }) => path)).toEqual(artifacts.slice(1));
});

test("locates a run without a recorded root through its project, and reports one it can't", async () => {
  const paths = await writeRunFiles(projectRoot, id(1));
  const report = await removeRunFiles(
    [
      { id: id(1), output_root: null, codebase_id: 'cb' },
      { id: id(2), output_root: null, codebase_id: null },
    ],
    {
      getCodebase: async () => ({
        id: 'cb',
        name: 'owner/repo',
        repository_url: 'https://github.com/owner/repo',
        default_cwd: join(projectRoot, 'source'),
        storage_key: null,
        kind: 'repo',
      }),
    }
  );
  for (const path of paths) expect(existsSync(path)).toBe(false);
  expect(report.unlocated).toEqual([id(2)]);
});

test('builds no path from an id that is not a run id', async () => {
  const removed: string[] = [];
  const report = await removeRunFiles(
    [{ id: '../repo', output_root: projectRoot, codebase_id: null }],
    noCodebase,
    async path => {
      removed.push(path);
    }
  );
  expect(removed).toEqual([]);
  expect(report.unlocated).toEqual(['../repo']);
});

test('a failed removal is reported with its path and the other paths are still removed', async () => {
  const paths = await writeRunFiles(projectRoot, id(1));
  const other = await writeRunFiles(projectRoot, id(2));
  const [artifacts] = paths;
  const { rm } = await import('node:fs/promises');
  const report = await removeRunFiles(
    [
      { id: id(1), output_root: projectRoot, codebase_id: null },
      { id: id(2), output_root: projectRoot, codebase_id: null },
    ],
    noCodebase,
    async path => {
      if (path === artifacts)
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      await rm(path, { recursive: true, force: true });
    }
  );
  expect(report.failed).toEqual([{ path: artifacts ?? '', error: 'EACCES: permission denied' }]);
  expect(existsSync(artifacts ?? '')).toBe(true);
  for (const path of [...paths.slice(1), ...other]) expect(existsSync(path)).toBe(false);
});

test('removal refuses a tree it cannot fully read and reports the run path', async () => {
  const [artifacts = ''] = await writeRunFiles(projectRoot, id(1));
  const removed: string[] = [];
  // Not a refused access, which removal answers by opening the run's locked folders.
  const list = spyOn(fsPromises, 'readdir').mockRejectedValueOnce(
    Object.assign(new Error('i/o error'), { code: 'EIO' })
  );
  try {
    const report = await removeRunPaths([artifacts], async path => {
      removed.push(path);
    });
    expect(removed).toEqual([]);
    expect(report.failed).toEqual([{ path: artifacts, error: 'EIO: i/o error' }]);
    expect(report.removedBytes).toBe(0);
  } finally {
    list.mockRestore();
  }
});

test('the orphan sweep lists only old run-id paths without a row, and removes only those', async () => {
  const host = await createFileWorkflowHost(join(process.env.ARCHON_HOME ?? '', 'store'));
  const live = await host.deps.store.createWorkflowRun({ workflow_name: 'w', user_message: '' });
  const day = 24 * 60 * 60 * 1000;
  const orphan = await writeRunFiles(projectRoot, id(1), 50);
  const withRow = await writeRunFiles(projectRoot, live.id);
  const young = await writeRunFiles(projectRoot, id(2));
  const foreign = join(projectRoot, 'artifacts', 'runs', 'not-a-run');
  await mkdir(foreign, { recursive: true });
  await age([...orphan, ...withRow, foreign], day);
  await age(young, ORPHAN_MIN_AGE_MS - 60_000);

  const { orphans: listed, linked, deferred } = await findOrphanRunFiles(host.deps.store);
  expect(linked).toEqual([]);
  // The young paths with no row are counted, with when the newest becomes old enough.
  expect(deferred.paths.map(({ path }) => path).sort()).toEqual([...young].sort());
  expect(Date.parse(deferred.readyAt ?? '')).toBeGreaterThan(Date.now());
  expect(listed.map(entry => entry.path).sort()).toEqual([...orphan].sort());
  expect(listed.every(entry => entry.bytes >= 50)).toBe(true);
  for (const path of [...orphan, ...withRow, ...young, foreign])
    expect(existsSync(path)).toBe(true);

  const report = await removeOrphanRunFiles(listed);
  expect(report.failed).toEqual([]);
  for (const path of orphan) expect(existsSync(path)).toBe(false);
  for (const path of [...withRow, ...young, foreign]) expect(existsSync(path)).toBe(true);
});

test('a run directory linked outside the workspace is neither scanned nor removed from', async () => {
  const outside = roots(await mkdtemp(join(tmpdir(), 'run-files-outside-')));
  const external = join(outside, `${id(1)}.jsonl`);
  await writeFile(external, 'not the workspace');
  await mkdir(projectRoot, { recursive: true });
  await symlink(outside, join(projectRoot, 'logs'), 'dir');
  const day = 24 * 60 * 60 * 1000;
  await age([external], day);

  const report = await removeRunFiles(
    [{ id: id(1), output_root: projectRoot, codebase_id: null }],
    noCodebase
  );
  expect(existsSync(external)).toBe(true);
  expect(report.failed).toEqual([
    {
      path: getRunLogPathForRoot(projectRoot, id(1)),
      error: expect.stringContaining('outside the project workspace'),
    },
  ]);

  const host = await createFileWorkflowHost(join(process.env.ARCHON_HOME ?? '', 'store'));
  const { orphans, linked } = await findOrphanRunFiles(host.deps.store);
  expect(orphans).toEqual([]);
  expect(linked.map(entry => entry.path)).toEqual([join(projectRoot, 'logs')]);
  expect(existsSync(external)).toBe(true);
});

test('a run directory holding a link out of the workspace is listed as linked and never as an orphan, with or without a row', async () => {
  const outside = roots(await realpath(await mkdtemp(join(tmpdir(), 'run-files-outside-'))));
  await mkdir(join(outside, 'shared'));
  const host = await createFileWorkflowHost(join(process.env.ARCHON_HOME ?? '', 'store'));
  const live = await host.deps.store.createWorkflowRun({ workflow_name: 'w', user_message: '' });
  const [rowless] = await writeRunFiles(projectRoot, id(1));
  const [withRow] = await writeRunFiles(projectRoot, live.id);
  const dirLink = process.platform === 'win32' ? 'junction' : 'dir';
  // The rowless run's only outside link has a missing target, reached through a project
  // directory the operator relocated and linked back; spelled through the real home.
  await symlink(join(outside, 'shared'), join(projectRoot, 'shared'), dirLink);
  const dangling = join(rowless ?? '', 'nested', 'gone');
  await symlink(join(await realpath(projectRoot), 'shared', 'gone'), dangling);
  const nested = join(withRow ?? '', 'nested', 'out');
  await symlink(outside, nested, dirLink);
  await age([rowless ?? '', withRow ?? ''], DAY);

  const { orphans, linked, deferred } = await findOrphanRunFiles(host.deps.store);
  const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path);
  expect([...linked].sort(byPath)).toEqual(
    [
      { path: dangling, linksTo: join(outside, 'shared', 'gone') },
      { path: nested, linksTo: outside },
    ].sort(byPath)
  );
  // The home report's orphan and recent figures are these two lists.
  const listed = [...orphans, ...deferred.paths].map(entry => entry.path);
  expect(listed).not.toContain(rowless);
  expect(listed).not.toContain(withRow);
});

test('a recorded run whose link runs through a file is not outside, and the scan goes on', async () => {
  const host = await createFileWorkflowHost(join(process.env.ARCHON_HOME ?? '', 'store'));
  const live = await host.deps.store.createWorkflowRun({ workflow_name: 'w', user_message: '' });
  const [withRow] = await writeRunFiles(projectRoot, live.id);
  // A directory the link names was replaced by a file: resolving it fails with ENOTDIR.
  await writeFile(join(projectRoot, 'was-a-dir'), 'now a file');
  await symlink(
    join(await realpath(projectRoot), 'was-a-dir', 'x'),
    join(withRow ?? '', 'nested', 'stale')
  );
  const orphan = await writeRunFiles(projectRoot, id(1));
  await age([...orphan, withRow ?? ''], DAY);

  const { orphans, linked } = await findOrphanRunFiles(host.deps.store);
  expect(linked).toEqual([]);
  expect(orphans.map(entry => entry.path).sort()).toEqual([...orphan].sort());
});

test('a recorded run whose link cannot be resolved is reported, and the scan goes on', async () => {
  const host = await createFileWorkflowHost(join(process.env.ARCHON_HOME ?? '', 'store'));
  const live = await host.deps.store.createWorkflowRun({ workflow_name: 'w', user_message: '' });
  const [withRow] = await writeRunFiles(projectRoot, live.id);
  // A project link that names itself: resolving through it fails with ELOOP.
  const realRoot = await realpath(projectRoot);
  await symlink(join(realRoot, 'loop'), join(projectRoot, 'loop'));
  await symlink(join(realRoot, 'loop', 'x'), join(withRow ?? '', 'nested', 'cycle'));
  const orphan = await writeRunFiles(projectRoot, id(1));
  await age([...orphan, withRow ?? ''], DAY);

  const { orphans, failed } = await findOrphanRunFiles(host.deps.store);
  expect(failed).toEqual([
    { path: withRow, file: 'artifacts', error: expect.stringContaining('ELOOP') },
  ]);
  expect(orphans.map(entry => entry.path).sort()).toEqual([...orphan].sort());
});

/** A folder of mode 0600 with a file, inside a run's artifacts. */
async function lockFolder(artifacts: string): Promise<string> {
  const locked = join(artifacts, 'locked');
  await mkdir(locked);
  await writeFile(join(locked, 'inside.txt'), 'x');
  await chmod(locked, 0o600);
  return locked;
}

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a deleted run that locked a folder in its files is removed whole',
  async () => {
    const paths = await writeRunFiles(projectRoot, id(1));
    await lockFolder(paths[0] ?? '');
    const report = await removeRunFiles(
      [{ id: id(1), output_root: projectRoot, codebase_id: null }],
      noCodebase
    );
    expect(report.failed).toEqual([]);
    for (const path of paths) expect(existsSync(path)).toBe(false);
  }
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'the orphan sweep looks into a locked folder of an old orphan only, never of a run that may be live',
  async () => {
    const host = await createFileWorkflowHost(join(process.env.ARCHON_HOME ?? '', 'store'));
    const live = await host.deps.store.createWorkflowRun({ workflow_name: 'w', user_message: '' });
    const [orphan = ''] = await writeRunFiles(projectRoot, id(1));
    const [recent = ''] = await writeRunFiles(projectRoot, id(2));
    const [recorded = ''] = await writeRunFiles(projectRoot, live.id);
    for (const artifacts of [orphan, recent, recorded]) await lockFolder(artifacts);
    await age([orphan, recorded], DAY);

    const { orphans, failed } = await findOrphanRunFiles(host.deps.store);
    expect(orphans.map(({ path }) => path)).toEqual([orphan]);
    expect(failed.map(({ path }) => path).sort()).toEqual([recent, recorded].sort());

    const report = await removeOrphanRunFiles(orphans);
    expect(report.failed).toEqual([]);
    expect(existsSync(orphan)).toBe(false);
  }
);

test('a link out of the workspace placed in an orphan after it was listed is not removed', async () => {
  const outside = roots(await mkdtemp(join(tmpdir(), 'run-files-outside-')));
  const external = join(outside, 'kept.txt');
  await writeFile(external, 'not the workspace');
  const paths = await writeRunFiles(projectRoot, id(1));
  const [artifacts] = paths;
  await age(paths, DAY);
  const host = await createFileWorkflowHost(join(process.env.ARCHON_HOME ?? '', 'store'));
  const { orphans } = await findOrphanRunFiles(host.deps.store);
  expect(orphans.map(entry => entry.path)).toContain(artifacts);

  const late = join(artifacts ?? '', 'late');
  await symlink(outside, late, process.platform === 'win32' ? 'junction' : 'dir');
  const report = await removeOrphanRunFiles(orphans);
  expect(report.failed).toEqual([
    { path: artifacts, error: expect.stringContaining('outside the project workspace') },
  ]);
  expect((await lstat(late)).isSymbolicLink()).toBe(true);
  expect(existsSync(external)).toBe(true);
});

test('cleanup keeps a run that a live run adopted, and its files', async () => {
  const host = await createFileWorkflowHost(join(process.env.ARCHON_HOME ?? '', 'store'));
  const store = host.deps.store;
  const source = await store.createWorkflowRun({ workflow_name: 'w', user_message: '' });
  await store.updateWorkflowRun(source.id, { output_root: projectRoot });
  await store.claimPendingWorkflowRun(source.id);
  await store.completeWorkflowRun(source.id, { duration_ms: 1 });
  const paths = await writeRunFiles(projectRoot, source.id);
  const adopter = await store.createWorkflowRun({
    workflow_name: 'w',
    user_message: '',
    adopted_from_run_id: source.id,
  });
  await store.claimPendingWorkflowRun(adopter.id);

  expect((await store.deleteOldWorkflowRuns(0, { limit: 100 })).runs).toEqual([]);
  expect(await store.getWorkflowRunStatus(source.id)).toBe('completed');
  for (const path of paths) expect(existsSync(path)).toBe(true);
});

/**
 * A shared store entry named `key`, holding `bytes` bytes of content, sealed read-only as a
 * current build publishes it: a sweep's default remover must still take it.
 */
async function writeStoreEntry(root: string, key: string, bytes = 10): Promise<string> {
  const entry = join(getWorkflowSourceStoreDirForRoot(root), key);
  await mkdir(entry, { recursive: true });
  await writeFile(join(entry, 'workflow.yaml'), 'b'.repeat(bytes));
  await chmod(join(entry, 'workflow.yaml'), 0o444);
  await chmod(entry, 0o555);
  return entry;
}

/** A run whose frozen source is a link to `entry`, as a current build publishes it. */
async function linkRunSource(root: string, runId: string, entry: string): Promise<string> {
  const link = getRunWorkflowSourceDirForRoot(root, runId);
  await mkdir(dirname(link), { recursive: true });
  await symlink(
    relative(dirname(link), entry),
    link,
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  return link;
}

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const DAY = 24 * 60 * 60 * 1000;

test('a shared source entry is removed with the last run that links to it, and counted', async () => {
  const entry = await writeStoreEntry(projectRoot, KEY_A, 100);
  const first = await linkRunSource(projectRoot, id(1), entry);
  const second = await linkRunSource(projectRoot, id(2), entry);

  const one = await removeRunFiles(
    [{ id: id(1), output_root: projectRoot, codebase_id: null }],
    noCodebase
  );
  expect(existsSync(first)).toBe(false);
  expect(existsSync(entry)).toBe(true);
  expect((await lstat(second)).isSymbolicLink()).toBe(true);
  expect(one.removedSourceEntries).toBe(0);
  expect(one.failed).toEqual([]);

  const both = await removeRunFiles(
    [{ id: id(2), output_root: projectRoot, codebase_id: null }],
    noCodebase
  );
  expect(existsSync(entry)).toBe(false);
  expect(both.removedSourceEntries).toBe(1);
  expect(both.removedBytes).toBeGreaterThanOrEqual(100);
  expect(both.failed).toEqual([]);
});

test('the orphan sweep lists rowless source links and unused entries, and frees what they held', async () => {
  // Entries are not aged: an entry no run links to is removed however recent it is.
  const host = await createFileWorkflowHost(join(process.env.ARCHON_HOME ?? '', 'store'));
  const live = await host.deps.store.createWorkflowRun({ workflow_name: 'w', user_message: '' });
  const held = await writeStoreEntry(projectRoot, KEY_A, 50);
  const unused = await writeStoreEntry(projectRoot, KEY_B, 50);
  const orphanLink = await linkRunSource(projectRoot, id(1), held);
  const keptEntry = await writeStoreEntry(projectRoot, 'c'.repeat(64));
  const liveLink = await linkRunSource(projectRoot, live.id, keptEntry);
  const old = new Date(Date.now() - DAY);
  for (const link of [orphanLink, liveLink]) await lutimes(link, old, old);

  const { orphans } = await findOrphanRunFiles(host.deps.store);
  expect(orphans.map(orphan => [orphan.path, orphan.kind]).sort()).toEqual(
    [
      [orphanLink, 'run'],
      [held, 'source-entry'],
      [unused, 'source-entry'],
    ].sort()
  );

  // A run that starts after the listing links an entry the listing named.
  const started = await host.deps.store.createWorkflowRun({ workflow_name: 'w', user_message: '' });
  const startedLink = await linkRunSource(projectRoot, started.id, unused);

  const report = await removeOrphanRunFiles(orphans);
  expect(report.failed).toEqual([]);
  expect(report.removedSourceEntries).toBe(1);
  expect(existsSync(held)).toBe(false);
  expect(existsSync(unused)).toBe(true);
  expect(existsSync(keptEntry)).toBe(true);
  for (const link of [liveLink, startedLink])
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
});

test('cleanup removes no shared entry while the run links cannot be read', async () => {
  // The project's runs directory is relocated to a volume that is offline during cleanup.
  const entry = await writeStoreEntry(projectRoot, KEY_A);
  const runsDir = dirname(getRunWorkflowSourceDirForRoot(projectRoot, id(1)));
  const volume = join(process.env.ARCHON_HOME ?? '', 'volume');
  await mkdir(join(volume, 'runs'), { recursive: true });
  await symlink(join(volume, 'runs'), runsDir, process.platform === 'win32' ? 'junction' : 'dir');
  const link = getRunWorkflowSourceDirForRoot(projectRoot, id(1));
  await symlink(entry, link, process.platform === 'win32' ? 'junction' : 'dir');
  await rename(volume, `${volume}-offline`);

  const host = await createFileWorkflowHost(join(process.env.ARCHON_HOME ?? '', 'store'));
  await expect(findOrphanRunFiles(host.deps.store)).rejects.toThrow(runsDir);
  const report = await removeRunFiles(
    [{ id: id(2), output_root: projectRoot, codebase_id: null }],
    noCodebase
  );
  expect(report.removedSourceEntries).toBe(0);
  expect(report.failed).toContainEqual({
    path: getWorkflowSourceStoreDirForRoot(projectRoot),
    error: expect.stringContaining(`not swept: Cannot read the run links in ${runsDir}`),
  });
  expect(existsSync(entry)).toBe(true);

  await rename(`${volume}-offline`, volume);
  expect(existsSync(join(link, 'workflow.yaml'))).toBe(true);
});
