import { afterEach, beforeEach, expect, test } from 'bun:test';
import { lstat, lutimes, mkdir, mkdtemp, readdir, symlink, writeFile } from 'node:fs/promises';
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
import { pathBytes } from '@archon/paths/path-bytes';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { DeletedWorkflowRun, RunFilesRetention } from '@archon/workflows/store';
import { readHomeReport } from './home-report';
import { ORPHAN_MIN_AGE_MS } from './run-files';
import { runRetentionPass } from './run-retention';

const roots = trackTempRoots();
const prior = Object.fromEntries(
  ['ARCHON_HOME', 'ARCHON_DOCKER', 'WORKSPACE_PATH', 'DATABASE_URL'].map(key => [
    key,
    process.env[key],
  ])
);
let home: string;
let projectRoot: string;
let linkedRoot: string;

beforeEach(async () => {
  home = roots(await mkdtemp(join(tmpdir(), 'home-report-')));
  process.env.ARCHON_HOME = home;
  process.env.ARCHON_DOCKER = '';
  process.env.WORKSPACE_PATH = '';
  // SQLite, whatever the shell has: the pass decides ownership by the database kind.
  process.env.DATABASE_URL = '';
  projectRoot = join(getArchonWorkspacesPath(), 'owner', 'repo');
  linkedRoot = join(getArchonWorkspacesPath(), 'owner', 'linked');
  await writeFile(getArchonConfigPath(), 'retention:\n  days: 14\n');
});
afterEach(() => {
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const run = (n: number, root = projectRoot): DeletedWorkflowRun => ({
  id: id(n),
  output_root: root,
  codebase_id: null,
});
const old = new Date(Date.now() - 2 * ORPHAN_MIN_AGE_MS);

async function file(path: string, bytes: number): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, 'x'.repeat(bytes));
  await lutimes(path, old, old);
  return path;
}

async function linkSource(n: number, entry: string): Promise<string> {
  const path = getRunWorkflowSourceDirForRoot(projectRoot, id(n));
  await mkdir(dirname(path), { recursive: true });
  await symlink(relative(dirname(path), entry), path);
  await lutimes(path, old, old);
  return path;
}

/** Paths, sizes and change times of every entry under `dir`, without following links. */
async function tree(dir: string): Promise<string[]> {
  const info = await lstat(dir);
  const line = `${dir} ${String(info.size)} ${String(info.mtimeMs)}`;
  if (!info.isDirectory()) return [line];
  const lines = [line];
  for (const name of (await readdir(dir)).sort()) lines.push(...(await tree(join(dir, name))));
  return lines;
}

/**
 * The store's guards already ran: runs 1 and 5 are eligible, run 4 is past the window but
 * kept by an open ask, run 2 is inside the window. Runs 1 to 5 have rows; 8 and 9 do not.
 */
function storeOf(retention: RunFilesRetention) {
  const claims: string[][] = [];
  return {
    claims,
    store: {
      listRunFilesRetention: async () => structuredClone(retention),
      retireRunFiles: async (ids: readonly string[]) => {
        claims.push([...ids]);
        return { runs: retention.eligible.filter(r => ids.includes(r.id)) };
      },
      getCodebase: async () => null,
      getWorkflowRun: async (runId: string) =>
        [1, 2, 3, 4, 5].map(id).includes(runId) ? ({ id: runId } as never) : null,
      measureStorage: async () => ({ bytes: 1234, events: 7 }),
    },
  };
}

test('the report splits each category of each project into eligible, orphan, recent and held, and the pass then frees what it said', async () => {
  const storeDir = getWorkflowSourceStoreDirForRoot(projectRoot);
  const shared = join(storeDir, 'a'.repeat(64));
  const own = join(storeDir, 'b'.repeat(64));
  const unlinked = join(storeDir, 'c'.repeat(64));
  await file(join(shared, 'workflow.yaml'), 1000);
  await file(join(own, 'workflow.yaml'), 500);
  await file(join(unlinked, 'workflow.yaml'), 40);
  // Run 1 (eligible) shares an entry with run 2 (held); run 5 (eligible) has its own.
  const artifacts1 = await file(getRunArtifactsDirForRoot(projectRoot, id(1)), 100);
  const log1 = await file(getRunLogPathForRoot(projectRoot, id(1)), 200);
  const link1 = await linkSource(1, shared);
  await file(getRunArtifactsDirForRoot(projectRoot, id(2)), 300);
  await file(getRunLogPathForRoot(projectRoot, id(2)), 400);
  await linkSource(2, shared);
  await file(getRunLogPathForRoot(projectRoot, id(4)), 50);
  const link5 = await linkSource(5, own);
  // No row: an old log is an orphan, a fresh artifact may be a run being created.
  const orphanLog = await file(getRunLogPathForRoot(projectRoot, id(9)), 70);
  const recent = getRunArtifactsDirForRoot(projectRoot, id(8));
  await mkdir(dirname(recent), { recursive: true });
  await writeFile(recent, 'y'.repeat(30));
  await file(join(projectRoot, 'worktrees', 'task', 'file.ts'), 600);
  await file(join(projectRoot, 'state', 'doc.json'), 20);
  // Another project's logs were moved elsewhere and linked back.
  const outside = roots(await mkdtemp(join(tmpdir(), 'home-report-outside-')));
  await file(join(outside, 'logs', `${id(7)}.jsonl`), 900);
  await mkdir(linkedRoot, { recursive: true });
  await symlink(join(outside, 'logs'), join(linkedRoot, 'logs'));
  await file(join(home, 'worktrees', 'legacy', 'file.ts'), 25);
  // The database the stub store stands for, and a file of the home's own.
  await file(join(home, 'archon.db'), 1234);

  const { store, claims } = storeOf({
    eligible: [run(1), run(5)],
    kept: [{ run: run(4), reason: 'open_asks_or_waits' }],
  });
  const before = await tree(home);
  const report = await readHomeReport(store);

  // Read-only: nothing on disk changed and no run was claimed.
  expect(await tree(home)).toEqual(before);
  expect(claims).toEqual([]);

  expect(report.days).toBe(14);
  expect(report.store).toEqual({ kind: 'sqlite', bytes: 1234, events: 7 });
  expect(report.kept).toEqual([{ runId: id(4), reason: 'open_asks_or_waits' }]);
  expect(report.failed).toEqual([]);
  expect(report.measuredWhileChanging).toBe(false);
  expect(report.projects.map(project => project.key)).toEqual(['owner/linked', 'owner/repo']);

  const [linked, project] = report.projects;
  expect(linked?.outside).toEqual([
    { path: join(linkedRoot, 'logs'), linksTo: expect.stringContaining('home-report-outside-') },
  ]);
  expect(linked?.categories.logs.total).toBe(0);

  expect(project?.eligibleRuns).toBe(2);
  expect(project?.total).toBe(await pathBytes(projectRoot));
  const categories = project?.categories;
  // The unlinked entry is listed by the orphan scan too, but the pass's sweep frees it.
  const sourceEligible =
    (await pathBytes(link1)) +
    (await pathBytes(link5)) +
    (await pathBytes(own)) +
    (await pathBytes(unlinked));
  expect(categories?.source).toMatchObject({ eligible: sourceEligible, orphan: 0, recent: 0 });
  expect(categories?.artifacts).toMatchObject({
    eligible: await pathBytes(artifacts1),
    orphan: 0,
    recent: 30,
  });
  expect(categories?.logs).toMatchObject({
    eligible: await pathBytes(log1),
    orphan: await pathBytes(orphanLog),
    recent: 0,
  });
  expect(categories?.worktrees).toMatchObject({
    total: await pathBytes(join(projectRoot, 'worktrees')),
    eligible: 0,
  });
  for (const bytes of Object.values(categories ?? {})) {
    expect(bytes.eligible + bytes.orphan + bytes.recent + bytes.held).toBe(bytes.total);
    expect(bytes.held).toBeGreaterThan(0);
  }
  expect(report.globalWorktrees).toBe(await pathBytes(join(home, 'worktrees')));
  expect(report.total).toBe(await pathBytes(home));
  expect(report.other).toBe(
    report.total - report.globalWorktrees - 1234 - (linked?.total ?? 0) - (project?.total ?? 0)
  );

  // The pass, applied right after, frees what the report called eligible, kind by kind.
  const applied = await runRetentionPass(store, { days: 14, apply: true });
  expect(applied.failed).toEqual([]);
  expect(applied.projects).toEqual([
    {
      root: projectRoot,
      runs: 2,
      bytes:
        sourceEligible + (categories?.artifacts.eligible ?? 0) + (categories?.logs.eligible ?? 0),
      byKind: {
        source: categories?.source.eligible,
        artifacts: categories?.artifacts.eligible,
        logs: categories?.logs.eligible,
      },
    },
  ]);
});

test('with retention off nothing is eligible, and orphans are still shown', async () => {
  await writeFile(getArchonConfigPath(), 'retention:\n  days: false\n');
  await file(getRunLogPathForRoot(projectRoot, id(1)), 200);
  const orphanLog = await file(getRunLogPathForRoot(projectRoot, id(9)), 70);
  const { store } = storeOf({ eligible: [run(1)], kept: [] });

  const report = await readHomeReport(store);
  expect(report.days).toBe(false);
  expect(report.kept).toEqual([]);
  expect(report.totals.logs).toMatchObject({ eligible: 0, orphan: await pathBytes(orphanLog) });
  expect(report.totals.logs.held).toBe(report.totals.logs.total - report.totals.logs.orphan);
});
