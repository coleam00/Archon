import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  chmod,
  lstat,
  lutimes,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import {
  getArchonConfigPath,
  getArchonWorkspacesPath,
  getRunArtifactsDirForRoot,
  getRunLogPathForRoot,
  getRunWorkflowSourceDirForRoot,
  getWorkflowSourceStoreDirForRoot,
} from '@archon/paths/archon-paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { DeletedWorkflowRun } from '@archon/workflows/store';
import { readHomeReport } from './home-report';
import { ORPHAN_MIN_AGE_MS, findOrphanRunFiles } from './run-files';
import { runRetentionPass } from './run-retention';
import type { StoreInspection } from './store-inspection';

const roots = trackTempRoots();
const prior = Object.fromEntries(
  ['ARCHON_HOME', 'ARCHON_DOCKER', 'WORKSPACE_PATH', 'DATABASE_URL'].map(key => [
    key,
    process.env[key],
  ])
);
let home: string;
let repo: string;
let other: string;

beforeEach(async () => {
  home = roots(await mkdtemp(join(tmpdir(), 'home-report-')));
  process.env.ARCHON_HOME = home;
  process.env.ARCHON_DOCKER = '';
  process.env.WORKSPACE_PATH = '';
  // SQLite, whatever the shell has: the pass decides ownership by the database kind.
  process.env.DATABASE_URL = '';
  repo = join(getArchonWorkspacesPath(), 'owner', 'repo');
  other = join(getArchonWorkspacesPath(), 'owner', 'other');
  await writeFile(getArchonConfigPath(), 'retention:\n  days: 14\n');
});
afterEach(() => {
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const old = new Date(Date.now() - 2 * ORPHAN_MIN_AGE_MS);

async function file(path: string, bytes: number): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, 'x'.repeat(bytes));
  await lutimes(path, old, old);
  return path;
}

async function link(path: string, target: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await symlink(relative(dirname(path), target), path);
  await lutimes(path, old, old);
  return path;
}

/** Every entry's own size under `path`, links not followed: what `du` by lstat would say. */
async function lstatSum(path: string): Promise<number> {
  const info = await lstat(path);
  if (!info.isDirectory()) return info.size;
  let total = info.size;
  for (const name of await readdir(path)) total += await lstatSum(join(path, name));
  return total;
}

/** Paths, sizes and change times of every entry under `dir`, without following links. */
async function tree(dir: string): Promise<string[]> {
  const info = await lstat(dir);
  const lines = [`${dir} ${String(info.size)} ${String(info.mtimeMs)}`];
  if (info.isDirectory())
    for (const name of (await readdir(dir)).sort()) lines.push(...(await tree(join(dir, name))));
  return lines;
}

interface StubRun {
  n: number;
  root: string;
  /** Days since it ended; the stub's selection applies the window to it. */
  ended: number;
  keptBy?: 'open_asks_or_waits';
}

/**
 * A store whose guards already ran: `listRunFilesRetention(days)` lists the runs that ended
 * more than `days` days ago, as the stores do. Runs 1 to 20 have rows.
 */
function inspectionOf(runs: StubRun[], events: Map<string, number> = new Map()) {
  const claims: string[][] = [];
  const owner = (run: StubRun): DeletedWorkflowRun => ({
    id: id(run.n),
    output_root: run.root,
    codebase_id: null,
  });
  const inspection: StoreInspection = {
    kind: 'sqlite',
    store: {
      getProjectByKey: async () => null,
      listRunFilesRetention: async days => {
        const past = runs.filter(run => run.ended > days);
        return {
          eligible: past.filter(run => !run.keptBy).map(owner),
          kept: past.flatMap(run => (run.keptBy ? [{ run: owner(run), reason: run.keptBy }] : [])),
        };
      },
      retireRunFiles: async ids => {
        claims.push([...ids]);
        const past = runs.filter(run => run.ended > 14 && !run.keptBy).map(run => id(run.n));
        return { runIds: past.filter(runId => ids.includes(runId)) };
      },
      // Nine disposable event rows past the window, removed in one batch.
      countRunEventsPastRetention: async () => ({ kind: 'events', events: 9 }),
      deleteRunEventsPastRetention: async () => ({ kind: 'events', events: 9, next: null }),
      getCodebase: async () => null,
      findStart: async () => null,
      getStartReceipt: async () => null,
      getResourceStartRequest: async () => null,
      getWorkflowRun: async runId =>
        Array.from({ length: 20 }, (_, n) => id(n + 1)).includes(runId)
          ? ({ id: runId } as never)
          : null,
    },
    measure: async () => ({
      paths: [join(home, 'archon.db')],
      bytes: 1234,
      events: [...events.values()].reduce((sum, count) => sum + count, 0) + 5,
      eventsByOwner: [
        ...[...events].map(([root, count]) => ({
          output_root: root,
          codebase_id: null,
          events: count,
        })),
        // A run with no row and no location.
        { output_root: null, codebase_id: null, events: 5 },
      ],
    }),
  };
  return { inspection, claims };
}

test('each category of each project splits into eligible, orphan, recent and held, the home adds up, and the pass then frees what the report said', async () => {
  const storeDir = getWorkflowSourceStoreDirForRoot(repo);
  const shared = join(storeDir, 'a'.repeat(64));
  const own = join(storeDir, 'b'.repeat(64));
  const unlinked = join(storeDir, 'c'.repeat(64));
  await file(join(shared, 'workflow.yaml'), 1000);
  await file(join(own, 'workflow.yaml'), 500);
  await file(join(unlinked, 'workflow.yaml'), 40);
  // Run 1 (ended 20 days ago) shares an entry with run 2 (10 days ago, inside the window);
  // run 5 (30 days ago) has its own entry; run 4 is past the window but kept by an open ask.
  await file(getRunArtifactsDirForRoot(repo, id(1)), 100);
  await file(getRunLogPathForRoot(repo, id(1)), 200);
  const link1 = await link(getRunWorkflowSourceDirForRoot(repo, id(1)), shared);
  await file(getRunArtifactsDirForRoot(repo, id(2)), 300);
  await file(getRunLogPathForRoot(repo, id(2)), 400);
  await link(getRunWorkflowSourceDirForRoot(repo, id(2)), shared);
  await file(getRunLogPathForRoot(repo, id(4)), 50);
  const link5 = await link(getRunWorkflowSourceDirForRoot(repo, id(5)), own);
  // No row: an old log is an orphan, a fresh artifact may be a run being created.
  await file(getRunLogPathForRoot(repo, id(39)), 70);
  const recent = getRunArtifactsDirForRoot(repo, id(38));
  await mkdir(dirname(recent), { recursive: true });
  await writeFile(recent, 'y'.repeat(30));
  // A worktree holding a link to a large file elsewhere, which is not measured through.
  const elsewhere = roots(await mkdtemp(join(tmpdir(), 'home-report-elsewhere-')));
  await file(join(elsewhere, 'big.bin'), 100_000);
  await file(join(repo, 'worktrees', 'task', 'file.ts'), 600);
  const worktreeLink = await link(
    join(repo, 'worktrees', 'task', 'big.bin'),
    join(elsewhere, 'big.bin')
  );
  // A shared capture moved out of the home and linked back at its digest entry. No run
  // links it, so a sweep would take it if it judged entries by name alone.
  const capture = join(elsewhere, 'capture');
  await file(join(capture, 'workflow.yaml'), 3000);
  const relocatedEntry = await link(join(storeDir, 'd'.repeat(64)), capture);
  // An expired, recorded run whose artifacts hold a link to a file outside: removing its
  // artifacts would unlink it, so the pass keeps the run and the report lists the link.
  await file(join(getRunArtifactsDirForRoot(repo, id(7)), 'report.md'), 64);
  const nestedLink = await link(
    join(getRunArtifactsDirForRoot(repo, id(7)), 'external.bin'),
    join(elsewhere, 'big.bin')
  );
  await file(join(repo, 'state', 'doc.json'), 20);
  // A log with no row that is itself a link, which removal never follows.
  const linkedLog = await link(getRunLogPathForRoot(repo, id(37)), join(elsewhere, 'big.bin'));
  // An ended, recorded run whose frozen-source link leads out of the workspace, not into
  // the store: the pass keeps it, and nothing counts or removes what it names.
  const outsideSource = await link(
    getRunWorkflowSourceDirForRoot(repo, id(6)),
    join(elsewhere, 'big.bin')
  );
  // Another project with a run that ended 20 days ago, and a third whose logs were moved
  // elsewhere and linked back.
  await file(getRunArtifactsDirForRoot(other, id(3)), 900);
  await file(join(other, 'worktrees', 'w', 'file.ts'), 700);
  const linked = join(getArchonWorkspacesPath(), 'owner', 'linked');
  await mkdir(join(elsewhere, 'logs'), { recursive: true });
  await link(join(linked, 'logs'), join(elsewhere, 'logs'));
  // A project moved elsewhere and linked back, with a worktree there and recorded events,
  // and legacy worktrees.
  const moved = join(getArchonWorkspacesPath(), 'owner', 'moved');
  await file(join(elsewhere, 'worktrees', 'w', 'file.bin'), 65_536);
  await link(moved, elsewhere);
  // An owner directory moved elsewhere and linked back, with a project and a worktree there.
  const relocatedTree = roots(await mkdtemp(join(tmpdir(), 'home-report-owner-')));
  await file(join(relocatedTree, 'proj', 'worktrees', 'w', 'file.bin'), 65_536);
  const relocated = join(getArchonWorkspacesPath(), 'relocated');
  await link(relocated, relocatedTree);
  await file(join(home, 'worktrees', 'legacy', 'file.ts'), 25);
  await file(join(home, 'archon.db'), 1234);

  const { inspection, claims } = inspectionOf(
    [
      { n: 1, root: repo, ended: 20 },
      { n: 2, root: repo, ended: 10 },
      { n: 4, root: repo, ended: 20, keptBy: 'open_asks_or_waits' },
      { n: 5, root: repo, ended: 30 },
      { n: 6, root: repo, ended: 30 },
      { n: 7, root: repo, ended: 30 },
      { n: 3, root: other, ended: 20 },
    ],
    new Map([
      [repo, 40],
      [other, 2],
      [moved, 3],
    ])
  );
  const before = await tree(home);
  const report = await readHomeReport(inspection);

  // Read-only: nothing on disk changed and no run was claimed.
  expect(await tree(home)).toEqual(before);
  expect(claims).toEqual([]);

  expect(report.failed).toEqual([]);
  expect(report.complete).toBe(true);
  expect(report.days).toBe(14);
  expect(report.kept).toEqual([
    { runId: id(4), reason: 'open_asks_or_waits' },
    { runId: id(6), reason: 'outside_workspace', detail: expect.stringContaining(outsideSource) },
    { runId: id(7), reason: 'outside_workspace', detail: expect.stringContaining(nestedLink) },
  ]);
  expect(report.store).toMatchObject({
    bytes: 1234,
    events: 50,
    inHome: true,
    // The run with no row, and the moved project's, which is not measured.
    unattributedEvents: 8,
    nextPass: { removed: 9 },
  });
  // Directory listing order differs by filesystem, so the list is compared as a set.
  const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path);
  expect([...report.outside].sort(byPath)).toEqual(
    [
      { path: moved, linksTo: await realpath(elsewhere) },
      { path: relocated, linksTo: await realpath(relocatedTree) },
    ].sort(byPath)
  );
  const byKey = Object.fromEntries(report.projects.map(project => [project.key, project]));
  expect(Object.keys(byKey).sort()).toEqual(['owner/linked', 'owner/other', 'owner/repo']);
  expect(byKey['owner/linked']?.outside).toEqual([
    { path: join(linked, 'logs'), linksTo: expect.any(String) },
  ]);
  // The link counts as itself, not the directory it names.
  expect(byKey['owner/linked']?.categories.logs.total).toBe(
    (await lstat(join(linked, 'logs'))).size
  );
  const [r, o] = [byKey['owner/repo'], byKey['owner/other']];

  expect(r?.events).toBe(40);
  expect(r?.eligibleRuns).toBe(2);
  expect(r?.total).toBe(await lstatSum(repo));
  // Eligible source: the two eligible runs' links, the entry only run 5 used, and the
  // entry no link names (the orphan scan lists it too; it is counted once, as eligible).
  const linkBytes = (await lstat(link1)).size + (await lstat(link5)).size;
  const ownBytes = await lstatSum(own);
  const unlinkedBytes = await lstatSum(unlinked);
  expect(r?.categories.source).toMatchObject({
    total: await lstatSum(join(repo, 'workflow-source')),
    eligible: linkBytes + ownBytes + unlinkedBytes,
    orphan: 0,
    recent: 0,
  });
  expect(r?.categories.artifacts).toMatchObject({ eligible: 100, orphan: 0, recent: 30 });
  expect(r?.categories.logs).toMatchObject({ eligible: 200, orphan: 70, recent: 0 });
  // The worktree's link counts as the link, not the 100 KB file it names.
  const worktrees = await lstatSum(join(repo, 'worktrees'));
  expect(worktrees).toBeLessThan(100_000);
  expect(r?.categories.worktrees).toEqual({
    total: worktrees,
    eligible: 0,
    orphan: 0,
    recent: 0,
    held: worktrees,
    complete: true,
  });
  // Listed with where it leads, and neither eligible (above) nor an orphan.
  expect(r?.outside).toContainEqual({
    path: outsideSource,
    linksTo: await realpath(join(elsewhere, 'big.bin')),
  });
  expect(r?.categories.source.orphan).toBe(0);
  // The relocated capture and the worktree's link are listed with where they lead; the
  // capture's link is in neither the eligible nor the orphan figures above.
  expect(r?.outside).toContainEqual({ path: relocatedEntry, linksTo: await realpath(capture) });
  expect(r?.outside).toContainEqual({
    path: nestedLink,
    linksTo: await realpath(join(elsewhere, 'big.bin')),
  });
  // The orphan scan itself names the relocated capture, not only the report's walk.
  expect((await findOrphanRunFiles(inspection.store)).linked).toContainEqual({
    path: relocatedEntry,
    linksTo: await realpath(capture),
  });
  expect(r?.outside).toContainEqual({
    path: worktreeLink,
    linksTo: await realpath(join(elsewhere, 'big.bin')),
  });
  expect(r?.outside).toContainEqual({
    path: linkedLog,
    linksTo: await realpath(join(elsewhere, 'big.bin')),
  });
  for (const bytes of Object.values(r?.categories ?? {}))
    expect(bytes.eligible + bytes.orphan + bytes.recent + bytes.held).toBe(bytes.total);

  expect(o?.events).toBe(2);
  expect(o?.categories.artifacts).toMatchObject({ eligible: 900 });
  expect(o?.categories.worktrees.held).toBe(await lstatSum(join(other, 'worktrees')));

  for (const category of ['source', 'artifacts', 'logs', 'worktrees', 'other'] as const)
    for (const part of ['total', 'eligible', 'held'] as const)
      expect(report.totals[category][part]).toBe(
        report.projects.reduce((sum, project) => sum + project.categories[category][part], 0)
      );
  // The parts add up to the home on disk, with nothing behind a link counted.
  expect(report.globalWorktrees).toBe(await lstatSum(join(home, 'worktrees')));
  expect(report.total).toBe(await lstatSum(home));

  // The pass, applied right after, frees what the report called eligible, kind by kind,
  // and leaves the link that leads outside.
  const applied = await runRetentionPass(inspection.store, { days: 14, apply: true });
  expect(applied.failed).toEqual([]);
  const freed = Object.fromEntries(applied.projects.map(project => [project.root, project]));
  for (const project of [r, o])
    expect(freed[project?.root ?? '']?.byKind).toEqual({
      source: project?.categories.source.eligible,
      artifacts: project?.categories.artifacts.eligible,
      logs: project?.categories.logs.eligible,
    });
  expect((await lstat(outsideSource)).isSymbolicLink()).toBe(true);
  expect((await lstat(relocatedEntry)).isSymbolicLink()).toBe(true);
  expect((await lstat(nestedLink)).isSymbolicLink()).toBe(true);
});

test('with retention off nothing is eligible, and orphans are still shown', async () => {
  await writeFile(getArchonConfigPath(), 'retention:\n  days: false\n');
  await file(getRunLogPathForRoot(repo, id(1)), 200);
  await file(getRunLogPathForRoot(repo, id(39)), 70);
  const { inspection } = inspectionOf([{ n: 1, root: repo, ended: 30 }]);

  const report = await readHomeReport(inspection);
  expect(report.days).toBe(false);
  expect(report.kept).toEqual([]);
  expect(report.totals.logs).toMatchObject({ eligible: 0, orphan: 70 });
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a folder locked by a run the next pass frees is measured and not reported as unread; one of a run not yet due is',
  async () => {
    const locked = (run: string) => join(getRunArtifactsDirForRoot(repo, run), 'locked');
    await file(join(locked(id(1)), 'inside.txt'), 700);
    const due = await lstatSum(getRunArtifactsDirForRoot(repo, id(1)));
    const whole = await lstatSum(join(repo, 'artifacts'));
    await chmod(locked(id(1)), 0o600);
    const runs = [{ n: 1, root: repo, ended: 30 }];
    const { inspection } = inspectionOf(runs);

    const report = await readHomeReport(inspection);
    expect(report.failed).toEqual([]);
    expect(report.totals.artifacts).toMatchObject({ total: whole, eligible: due, complete: true });
    expect(report.projects.map(project => project.eligibleRuns)).toEqual([1]);

    await file(join(locked(id(2)), 'inside.txt'), 700);
    await chmod(locked(id(2)), 0o600);
    const later = await readHomeReport(
      inspectionOf([...runs, { n: 2, root: repo, ended: 1 }]).inspection
    );
    expect(later.failed.map(({ path }) => path).sort()).toEqual([
      getRunArtifactsDirForRoot(repo, id(2)),
      locked(id(2)),
    ]);
    expect(later.totals.artifacts).toMatchObject({ eligible: due, complete: false });
  }
);

for (const mode of [0o600, 0o000])
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    `a folder of mode ${mode.toString(8)} in a kept run or a worktree costs the report only its own files`,
    async () => {
      await file(join(getRunArtifactsDirForRoot(repo, id(1)), 'large.bin'), 50_000);
      await file(join(repo, 'worktrees', 'large', 'large.bin'), 30_000);
      const inRun = join(getRunArtifactsDirForRoot(repo, id(2)), 'locked');
      const inWorktree = join(repo, 'worktrees', 'task', 'locked');
      for (const name of ['a', 'b', 'c']) {
        await file(join(inRun, name), 10);
        await file(join(inWorktree, name), 20);
      }
      const artifacts = await lstatSum(join(repo, 'artifacts'));
      const worktrees = await lstatSum(join(repo, 'worktrees'));
      const { inspection } = inspectionOf([
        { n: 1, root: repo, ended: 1 },
        { n: 2, root: repo, ended: 1 },
      ]);
      const before = await readHomeReport(inspection);
      expect(before.complete).toBe(true);

      for (const folder of [inRun, inWorktree]) await chmod(folder, mode);
      try {
        const report = await readHomeReport(inspection);
        expect(report.totals.artifacts).toMatchObject({ total: artifacts - 30, complete: false });
        expect(report.totals.worktrees).toMatchObject({ total: worktrees - 60, complete: false });
        expect(report.total).toBe(before.total - 90);
        expect(report.complete).toBe(false);
        for (const folder of [inRun, inWorktree]) {
          expect(report.failed.filter(({ path }) => path === folder)).toEqual([
            { path: folder, error: expect.stringContaining('EACCES') },
          ]);
          expect((await lstat(folder)).mode & 0o777).toBe(mode);
        }
      } finally {
        for (const folder of [inRun, inWorktree]) await chmod(folder, 0o755);
      }
    }
  );

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a directory that cannot be read leaves the rest of the report, marked incomplete where it belongs',
  async () => {
    await file(getRunLogPathForRoot(repo, id(1)), 200);
    await file(getRunArtifactsDirForRoot(other, id(3)), 900);
    await chmod(join(repo, 'logs'), 0o000);
    try {
      const { inspection } = inspectionOf([
        { n: 1, root: repo, ended: 30 },
        { n: 3, root: other, ended: 30 },
      ]);
      const report = await readHomeReport(inspection);
      expect(report.complete).toBe(false);
      expect(report.failed.map(failure => failure.path)).toContain(join(repo, 'logs'));
      const byKey = Object.fromEntries(report.projects.map(project => [project.key, project]));
      expect(byKey['owner/repo']?.categories.logs.complete).toBe(false);
      expect(byKey['owner/other']?.categories.artifacts).toMatchObject({
        eligible: 900,
        complete: true,
      });
      expect(report.total).toBeGreaterThan(0);
    } finally {
      await chmod(join(repo, 'logs'), 0o755);
    }
  }
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'an owner directory and a project root that cannot be listed are each reported once, and the rest is still measured',
  async () => {
    await file(getRunLogPathForRoot(repo, id(1)), 200);
    const locked = join(getArchonWorkspacesPath(), 'locked');
    await mkdir(join(locked, 'project'), { recursive: true });
    // A file of the home's own, measured in `other` whatever discovery could not read.
    await file(join(home, 'notes.bin'), 1_000_000);
    await mkdir(other, { recursive: true });
    await chmod(locked, 0o000);
    await chmod(other, 0o000);
    try {
      const { inspection } = inspectionOf([{ n: 1, root: repo, ended: 30 }]);
      const report = await readHomeReport(inspection);
      expect(report.complete).toBe(false);
      expect(report.failed.map(failure => failure.path)).toEqual([locked, other]);
      expect(report.projects.map(project => project.key)).toContain('owner/repo');
      expect(report.totals.logs.eligible).toBe(200);
      expect(report.other).toBeGreaterThan(1_000_000);
    } finally {
      await chmod(locked, 0o755);
      await chmod(other, 0o755);
    }
  }
);
