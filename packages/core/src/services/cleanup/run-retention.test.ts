import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, readdirSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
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
import type { DeletedWorkflowRun, RunFilesRetention } from '@archon/workflows/store';
import type { RetentionReport } from './reports';
import { runConfiguredRetention, runRetentionPass } from './run-retention';

const roots = trackTempRoots();
const prior = Object.fromEntries(
  ['ARCHON_HOME', 'ARCHON_DOCKER', 'WORKSPACE_PATH', 'DATABASE_URL'].map(key => [
    key,
    process.env[key],
  ])
);
let projectRoot: string;
let otherRoot: string;

beforeEach(async () => {
  process.env.ARCHON_HOME = roots(await mkdtemp(join(tmpdir(), 'run-retention-')));
  process.env.ARCHON_DOCKER = '';
  process.env.WORKSPACE_PATH = '';
  // SQLite, whatever the shell has: the pass decides ownership by the database kind.
  process.env.DATABASE_URL = '';
  projectRoot = join(getArchonWorkspacesPath(), 'owner', 'repo');
  otherRoot = join(getArchonWorkspacesPath(), 'owner', 'other');
});
afterEach(() => {
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// The tests read what a pass did from the report it returns, never from the `cleanup`
// logger: `getLog()` is one logger cached for the whole test process, and passes in other
// tests log to it with these same run ids.
const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const run = (n: number, root = projectRoot): DeletedWorkflowRun => ({
  id: id(n),
  output_root: root,
  codebase_id: null,
});

/** The paths a pass looks for of run `n`, in its order. */
const pathsOf = (n: number) => [
  getRunArtifactsDirForRoot(projectRoot, id(n)),
  getRunLogPathForRoot(projectRoot, id(n)),
  getRunWorkflowSourceDirForRoot(projectRoot, id(n)),
];

async function writeRunFiles(root: string, runId: string): Promise<string[]> {
  const artifacts = getRunArtifactsDirForRoot(root, runId);
  const source = getRunWorkflowSourceDirForRoot(root, runId);
  const log = getRunLogPathForRoot(root, runId);
  await mkdir(artifacts, { recursive: true });
  await writeFile(join(artifacts, 'out.txt'), 'a'.repeat(100));
  await mkdir(source, { recursive: true });
  await writeFile(join(source, 'workflow.yaml'), 'b'.repeat(100));
  await mkdir(join(root, 'logs'), { recursive: true });
  await writeFile(log, 'c'.repeat(100));
  return [artifacts, log, source];
}

type RetentionStore = Parameters<typeof runRetentionPass>[0];

/**
 * A store whose guards already ran: it lists `retention`, claims all but `refuse`, and
 * holds `events` deletable event rows (the file store's answer when `append_only`). Like
 * the SQL store, a pass's first batch examines only kept rows and removes none, and every
 * batch must continue from the position the one before it returned.
 */
function storeOf(
  retention: RunFilesRetention,
  refuse: readonly string[] = [],
  events: number | 'append_only' = 0
) {
  const claims: string[][] = [];
  const windows: number[] = [];
  const eventWindows: number[] = [];
  const batches: number[] = [];
  let remaining = events;
  let position: string | null = null;
  const store: RetentionStore = {
    countRunEventsPastRetention: async days => {
      eventWindows.push(days);
      return remaining === 'append_only'
        ? { kind: 'append_only' }
        : { kind: 'events', events: remaining };
    },
    deleteRunEventsPastRetention: async (days, { after, limit }) => {
      eventWindows.push(days);
      if (remaining === 'append_only') return { kind: 'append_only' };
      if (after !== position)
        throw new Error(`batch from ${String(after)}, expected ${String(position)}`);
      const removed = after === null ? 0 : Math.min(limit, remaining);
      remaining -= removed;
      batches.push(removed);
      position = after === null || remaining > 0 ? `position-${String(batches.length)}` : null;
      return { kind: 'events', events: removed, next: position };
    },
    listRunFilesRetention: async days => {
      windows.push(days);
      return structuredClone(retention);
    },
    retireRunFiles: async ids => {
      claims.push([...ids]);
      return {
        runIds: retention.eligible
          .map(r => r.id)
          .filter(runId => ids.includes(runId) && !refuse.includes(runId)),
      };
    },
    getCodebase: async () => null,
  };
  return { store, claims, windows, eventWindows, batches };
}

test('a dry run reports per project what the pass frees, and the pass then frees it', async () => {
  const paths = [
    ...(await writeRunFiles(projectRoot, id(1))),
    ...(await writeRunFiles(projectRoot, id(2))),
    ...(await writeRunFiles(otherRoot, id(3))),
  ];
  const kept = await writeRunFiles(projectRoot, id(4));
  const { store, claims } = storeOf({
    eligible: [run(1), run(2), run(3, otherRoot)],
    kept: [{ run: run(4), reason: 'live_sub_run' }],
  });

  const dry = await runRetentionPass(store, { days: 14, apply: false });
  for (const path of [...paths, ...kept]) expect(existsSync(path)).toBe(true);
  expect(claims).toEqual([]);
  expect(dry.applied).toBe(false);
  expect(dry.kept).toEqual([{ runId: id(4), reason: 'live_sub_run' }]);
  expect(dry.projects.map(({ root, runs }) => ({ root, runs }))).toEqual([
    { root: projectRoot, runs: 2 },
    { root: otherRoot, runs: 1 },
  ]);
  expect(dry.projects.every(project => project.bytes >= project.runs * 300)).toBe(true);

  const applied = await runRetentionPass(store, { days: 14, apply: true });
  expect(claims).toEqual([[id(1), id(2), id(3)]]);
  for (const path of paths) expect(existsSync(path)).toBe(false);
  for (const path of kept) expect(existsSync(path)).toBe(true);
  expect(applied.projects).toEqual(dry.projects);
  expect(applied.failed).toEqual([]);
});

test('a run with a directory linked outside the workspace is kept whole and never claimed', async () => {
  const outside = roots(await mkdtemp(join(tmpdir(), 'run-retention-outside-')));
  const paths = await writeRunFiles(projectRoot, id(1));
  // The operator moved the project's logs elsewhere and linked them back.
  await rename(join(projectRoot, 'logs'), join(outside, 'logs'));
  await symlink(join(outside, 'logs'), join(projectRoot, 'logs'));
  const { store, claims } = storeOf({ eligible: [run(1)], kept: [] });
  const report = await runRetentionPass(store, { days: 14, apply: true });
  expect(claims).toEqual([]);
  for (const path of paths) expect(existsSync(path)).toBe(true);
  expect(report.projects).toEqual([]);
  expect(report.kept).toEqual([
    { runId: id(1), reason: 'outside_workspace', detail: expect.stringContaining(outside) },
  ]);
});

test('a run holding a link whose target is missing, through a directory relocated outside the workspace, is never eligible and the link survives', async () => {
  const outside = roots(await mkdtemp(join(tmpdir(), 'run-retention-outside-')));
  await writeRunFiles(projectRoot, id(1));
  await writeRunFiles(projectRoot, id(2));
  // Link targets are spelled through the real home (macOS's tmpdir is itself a link), so
  // only the relocated directory puts them outside.
  const realRoot = await realpath(projectRoot);
  // The operator moved a project directory elsewhere and linked it back; run 1 links to a
  // file in it that is gone, spelled through the in-workspace link.
  await mkdir(join(outside, 'shared'));
  await symlink(join(outside, 'shared'), join(projectRoot, 'shared'));
  const dangling = join(getRunArtifactsDirForRoot(projectRoot, id(1)), 'dangling');
  await symlink(join(realRoot, 'shared', 'gone'), dangling);
  // Run 2 links through an in-workspace link that is itself dangling and points outside.
  await symlink(join(outside, 'gone'), join(projectRoot, 'dl'));
  const chained = join(getRunArtifactsDirForRoot(projectRoot, id(2)), 'chained');
  await symlink(join(realRoot, 'dl', 'x'), chained);
  const links = [dangling, chained];
  // Runs 3 and 4 need POSIX `..`, which steps up from where a link really leads. Windows
  // applies `..` to the spelling, so there these targets really are in the repo.
  const posix = process.platform !== 'win32';
  if (posix) {
    // Run 3 steps up out of a directory link: `..` applies to where the link really leads,
    // so the missing `gone` is outside, though the spelling's `..` would put it back in the repo.
    await writeRunFiles(projectRoot, id(3));
    await mkdir(join(outside, 'sub'));
    await symlink(join(outside, 'sub'), join(projectRoot, 'hop'));
    const parentRelative = join(getRunArtifactsDirForRoot(projectRoot, id(3)), 'up');
    await symlink(`${join(realRoot, 'hop')}/../gone`, parentRelative);
    // Run 4 names a file as a directory: nothing past it exists, so a `..` after it cannot
    // step back, through `back`, into the repo.
    await writeRunFiles(projectRoot, id(4));
    await writeFile(join(outside, 'sub', 'file'), 'not a directory');
    await symlink(realRoot, join(outside, 'sub', 'back'));
    const blocked = join(getRunArtifactsDirForRoot(projectRoot, id(4)), 'blocked');
    await symlink(`${join(realRoot, 'hop', 'file')}/../back/gone`, blocked);
    links.push(parentRelative, blocked);
  }
  const runs = posix ? [1, 2, 3, 4] : [1, 2];
  const { store, claims } = storeOf({ eligible: runs.map(n => run(n)), kept: [] });

  const dry = await runRetentionPass(store, { days: 14, apply: false });
  expect(dry.projects).toEqual([]);
  expect(dry.kept.map(({ runId, reason }) => ({ runId, reason }))).toEqual(
    runs.map(n => ({ runId: id(n), reason: 'outside_workspace' }))
  );

  const applied = await runRetentionPass(store, { days: 14, apply: true });
  expect(claims).toEqual([]);
  expect(applied.projects).toEqual([]);
  for (const link of links) expect((await lstat(link)).isSymbolicLink()).toBe(true);
});

test('on PostgreSQL every run past the window, eligible or guarded, keeps its files and is reported as a shared database', async () => {
  // Only the env is read; no connection is made.
  process.env.DATABASE_URL = 'postgres://archon@localhost/archon';
  const paths = [
    ...(await writeRunFiles(projectRoot, id(1))),
    ...(await writeRunFiles(projectRoot, id(2))),
  ];
  const { store, claims } = storeOf(
    {
      eligible: [run(1)],
      kept: [
        { run: run(2), reason: 'open_asks_or_waits' },
        { run: run(3), reason: 'live_sub_run' },
      ],
    },
    [],
    3
  );
  // A guard's reason would say the files go once it clears; on PostgreSQL they never do.
  // The dry run is what `workflow cleanup --retention` without `--yes` and home status show.
  const sortedKept = (report: RetentionReport): RetentionReport['kept'] =>
    [...report.kept].sort((a, b) => a.runId.localeCompare(b.runId));
  const allShared = [1, 2, 3].map(n => ({ runId: id(n), reason: 'shared_database' as const }));
  expect(sortedKept(await runRetentionPass(store, { days: 14, apply: false }))).toEqual(allShared);
  const report = await runRetentionPass(store, { days: 14, apply: true });
  expect(claims).toEqual([]);
  for (const path of paths) expect(existsSync(path)).toBe(true);
  expect(report.projects).toEqual([]);
  expect(sortedKept(report)).toEqual(allShared);
  // Event rows live in the database every home reads, so they go on PostgreSQL too.
  expect(report.events).toEqual({ removed: 3 });
});

test('on SQLite a run whose files are already gone is claimed and counted at 0 bytes', async () => {
  const { store, claims } = storeOf({ eligible: [run(1)], kept: [] });
  const report = await runRetentionPass(store, { days: 14, apply: true });
  expect(claims).toEqual([[id(1)]]);
  expect(report.projects).toEqual([
    {
      root: projectRoot,
      runs: 1,
      bytes: 0,
      byKind: { artifacts: 0, logs: 0, source: 0 },
      runPaths: pathsOf(1),
      sourceEntries: [],
    },
  ]);
  expect(report.unlocated).toEqual([]);
});

test('a run whose removal fails part way is reported, not counted as freed, and the pass goes on', async () => {
  // Known sizes and no directories but the one that fails, so the bytes can be checked.
  await mkdir(join(projectRoot, 'logs'), { recursive: true });
  const artifacts = getRunArtifactsDirForRoot(projectRoot, id(1));
  await mkdir(artifacts, { recursive: true });
  await writeFile(join(artifacts, 'out.txt'), 'a'.repeat(1000));
  await writeFile(getRunLogPathForRoot(projectRoot, id(1)), 'b'.repeat(123));
  const freed = [getRunLogPathForRoot(projectRoot, id(2))];
  await writeFile(freed[0] ?? '', 'c'.repeat(456));
  const { store } = storeOf({ eligible: [run(1), run(2)], kept: [] });
  const report = await runRetentionPass(store, {
    days: 14,
    apply: true,
    remove: async path => {
      if (path === artifacts) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      await rm(path, { recursive: true, force: true });
    },
  });
  expect(report.failed).toEqual([
    { runId: id(1), path: artifacts, error: expect.stringContaining('EACCES') },
  ]);
  for (const path of freed) expect(existsSync(path)).toBe(false);
  expect(existsSync(artifacts)).toBe(true);
  // Only the run whose files all went counts, so the one run is id(2): id(1) is the one in
  // `failed`. The bytes are everything that went: the failing run's log and the other
  // run's log, not the artifacts that stayed.
  expect(report.projects).toEqual([
    {
      root: projectRoot,
      runs: 1,
      bytes: 123 + 456,
      byKind: { artifacts: 0, logs: 123 + 456, source: 0 },
      // Not the artifacts that stayed.
      runPaths: [...pathsOf(1).slice(1), ...pathsOf(2)],
      sourceEntries: [],
    },
  ]);
});

// A path through a file fails with ENOTDIR on POSIX only; Windows reports ENOENT, the same as a
// run with nothing to remove, so the damage this test needs cannot be built there.
test.skipIf(process.platform === 'win32')(
  'a project whose run directory cannot be checked fails its run alone; other projects are freed',
  async () => {
    const healthy = await writeRunFiles(otherRoot, id(2));
    // A file where the project's artifacts directory should be.
    await mkdir(projectRoot, { recursive: true });
    await writeFile(join(projectRoot, 'artifacts'), 'not a directory');
    const { store, claims } = storeOf({ eligible: [run(1), run(2, otherRoot)], kept: [] });

    const report = await runRetentionPass(store, { days: 14, apply: true });
    expect(claims).toEqual([[id(2)]]);
    // The damaged path is named, so the operator knows what to fix.
    const damaged = getRunArtifactsDirForRoot(projectRoot, id(1));
    expect(report.failed).toEqual([
      { runId: id(1), path: damaged, error: expect.stringContaining('ENOTDIR') },
    ]);
    for (const path of healthy) expect(existsSync(path)).toBe(false);
    expect(report.projects.map(({ root, runs }) => ({ root, runs }))).toEqual([
      { root: otherRoot, runs: 1 },
    ]);
  }
);

test('the bytes reported are the sizes of the files that go, by kind, dry run and applied alike', async () => {
  // Plain files only: their own sizes, with no directory entries to count.
  await mkdir(join(projectRoot, 'logs'), { recursive: true });
  await writeFile(getRunLogPathForRoot(projectRoot, id(1)), 'x'.repeat(123));
  await writeFile(getRunLogPathForRoot(projectRoot, id(2)), 'y'.repeat(456));
  await mkdir(dirname(getRunArtifactsDirForRoot(projectRoot, id(1))), { recursive: true });
  await writeFile(getRunArtifactsDirForRoot(projectRoot, id(1)), 'z'.repeat(77));
  await mkdir(dirname(getRunWorkflowSourceDirForRoot(projectRoot, id(2))), { recursive: true });
  await writeFile(getRunWorkflowSourceDirForRoot(projectRoot, id(2)), 'w'.repeat(11));
  const { store } = storeOf({ eligible: [run(1), run(2)], kept: [] });
  const expected = [
    {
      root: projectRoot,
      runs: 2,
      bytes: 579 + 77 + 11,
      byKind: { artifacts: 77, logs: 579, source: 11 },
      runPaths: [...pathsOf(1), ...pathsOf(2)],
      sourceEntries: [],
    },
  ];
  expect((await runRetentionPass(store, { days: 14, apply: false })).projects).toEqual(expected);
  expect((await runRetentionPass(store, { days: 14, apply: true })).projects).toEqual(expected);
});

test('the unattended pass uses retention.days from the config, and builds no store when it is false', async () => {
  const paths = await writeRunFiles(projectRoot, id(1));
  const { store, windows, eventWindows } = storeOf({ eligible: [run(1)], kept: [] });
  let built = 0;
  const factory = async () => {
    built++;
    return store;
  };
  await mkdir(process.env.ARCHON_HOME ?? '', { recursive: true });
  await writeFile(getArchonConfigPath(), 'retention:\n  days: false\n');
  expect(await runConfiguredRetention(factory, { apply: true })).toBeUndefined();
  expect(built).toBe(0);
  for (const path of paths) expect(existsSync(path)).toBe(true);

  await writeFile(getArchonConfigPath(), 'retention:\n  days: 30\n');
  const report = await runConfiguredRetention(factory, { apply: true });
  expect(windows).toEqual([30]);
  expect(new Set(eventWindows)).toEqual(new Set([30]));
  expect(report?.applied).toBe(true);
  for (const path of paths) expect(existsSync(path)).toBe(false);
});

test('a run the claim refuses, resumed since it was listed, keeps its files', async () => {
  const paths = await writeRunFiles(projectRoot, id(1));
  const { store } = storeOf({ eligible: [run(1)], kept: [] }, [id(1)]);
  const report = await runRetentionPass(store, { days: 14, apply: true });
  for (const path of paths) expect(existsSync(path)).toBe(true);
  expect(report.projects).toEqual([]);
});

test('a shared source entry is measured by a dry run without being touched, and freed when no run links it', async () => {
  // Two runs link one store entry; a third run's link is the only one to another entry.
  const store = getWorkflowSourceStoreDirForRoot(projectRoot);
  const shared = join(store, 'a'.repeat(64));
  const own = join(store, 'b'.repeat(64));
  // Sealed read-only, as a current build publishes them.
  for (const entry of [shared, own]) {
    await mkdir(entry, { recursive: true });
    await writeFile(join(entry, 'workflow.yaml'), 'x'.repeat(1000));
    await chmod(join(entry, 'workflow.yaml'), 0o444);
    await chmod(entry, 0o555);
  }
  const runsDir = dirname(getRunWorkflowSourceDirForRoot(projectRoot, id(1)));
  await mkdir(runsDir, { recursive: true });
  const link = async (n: number, entry: string) =>
    symlink(relative(runsDir, entry), getRunWorkflowSourceDirForRoot(projectRoot, id(n)));
  await link(1, own);
  await link(2, shared);
  await link(3, shared);
  // Runs 1 and 2 are past the window; run 3 still links the shared entry.
  const { store: runs } = storeOf({ eligible: [run(1), run(2)], kept: [] });

  const dry = await runRetentionPass(runs, { days: 14, apply: false });
  for (const entry of [shared, own]) expect(existsSync(entry)).toBe(true);
  expect(readdirSync(store).sort()).toEqual(['a'.repeat(64), 'b'.repeat(64)]);

  const applied = await runRetentionPass(runs, { days: 14, apply: true });
  expect(existsSync(own)).toBe(false);
  expect(existsSync(shared)).toBe(true);
  // The dry run counted the entry the pass then freed, and not the one run 3 still links.
  expect(dry.failed).toEqual([]);
  expect(applied.failed).toEqual([]);
  expect(dry.projects.map(project => project.sourceEntries)).toEqual([[own]]);
  expect(applied.projects).toEqual(
    dry.projects.map(project => ({ ...project, sourceEntries: [] }))
  );
  // Directory sizes differ by filesystem, so only that something was freed is fixed here.
  expect(applied.projects[0]?.bytes).toBeGreaterThan(0);
  // Links and the store entries they free are all frozen source.
  expect(applied.projects[0]?.byKind).toEqual({
    artifacts: 0,
    logs: 0,
    source: applied.projects[0]?.bytes ?? -1,
  });
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a dry run counts no bytes a removal would be refused, and reports the path as the pass would',
  async () => {
    const artifacts = getRunArtifactsDirForRoot(projectRoot, id(1));
    await mkdir(artifacts, { recursive: true });
    await writeFile(join(artifacts, 'out.bin'), 'x'.repeat(65_536));
    await mkdir(join(projectRoot, 'logs'), { recursive: true });
    await writeFile(getRunLogPathForRoot(projectRoot, id(1)), 'y'.repeat(123));
    // The folder that holds the run's artifacts refuses to let go of them.
    const parent = dirname(artifacts);
    await chmod(parent, 0o555);
    try {
      const { store } = storeOf({ eligible: [run(1)], kept: [] });
      const dry = await runRetentionPass(store, { days: 14, apply: false });
      expect(dry.failed).toEqual([
        { runId: id(1), path: artifacts, error: expect.stringContaining('EACCES') },
      ]);
      expect(dry.projects).toMatchObject([
        { runs: 0, byKind: { artifacts: 0, logs: 123, source: 0 } },
      ]);
      const applied = await runRetentionPass(store, { days: 14, apply: true });
      expect(applied.failed.map(({ runId, path }) => ({ runId, path }))).toEqual([
        { runId: id(1), path: artifacts },
      ]);
      expect(applied.projects).toMatchObject([{ runs: 0, byKind: { artifacts: 0, logs: 123 } }]);
    } finally {
      await chmod(parent, 0o755);
    }
  }
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a run that locked folders in its files is removed, and a dry run before it leaves their modes',
  async () => {
    const paths = await writeRunFiles(projectRoot, id(1));
    const artifacts = getRunArtifactsDirForRoot(projectRoot, id(1));
    const modes = [0o600, 0o000];
    const locked = modes.map(mode => join(artifacts, `locked-${mode}`));
    for (const [at, folder] of locked.entries()) {
      await mkdir(folder);
      await writeFile(join(folder, 'inside.txt'), 'x'.repeat(1000));
      await chmod(folder, modes[at] ?? 0);
    }
    const { store } = storeOf({ eligible: [run(1)], kept: [] });

    const dry = await runRetentionPass(store, { days: 14, apply: false });
    expect(dry.failed).toEqual([]);
    expect(dry.projects).toMatchObject([{ runs: 1 }]);
    for (const [at, folder] of locked.entries())
      expect((await lstat(folder)).mode & 0o777).toBe(modes[at] ?? -1);

    const applied = await runRetentionPass(store, { days: 14, apply: true });
    expect(applied.failed).toEqual([]);
    expect(applied.projects).toEqual(dry.projects);
    for (const path of paths) expect(existsSync(path)).toBe(false);
  }
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a run kept for a link inside a folder it locked is not claimed, and the folder keeps its mode',
  async () => {
    const outside = roots(await mkdtemp(join(tmpdir(), 'run-retention-outside-')));
    await writeRunFiles(projectRoot, id(1));
    const locked = join(getRunArtifactsDirForRoot(projectRoot, id(1)), 'locked');
    await mkdir(locked);
    await symlink(outside, join(locked, 'out'));
    await chmod(locked, 0o600);
    const { store, claims } = storeOf({ eligible: [run(1)], kept: [] });

    const report = await runRetentionPass(store, { days: 14, apply: true });
    expect(report.failed).toEqual([]);
    expect(report.kept).toMatchObject([{ runId: id(1), reason: 'outside_workspace' }]);
    expect(claims).toEqual([]);
    expect((await lstat(locked)).mode & 0o777).toBe(0o600);
  }
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a source link the dry run cannot remove still holds its store entry, as it does in the pass',
  async () => {
    const store = getWorkflowSourceStoreDirForRoot(projectRoot);
    const entry = join(store, 'a'.repeat(64));
    await mkdir(entry, { recursive: true });
    await writeFile(join(entry, 'workflow.yaml'), 'x'.repeat(65_536));
    const runsDir = dirname(getRunWorkflowSourceDirForRoot(projectRoot, id(1)));
    await mkdir(runsDir, { recursive: true });
    await symlink(relative(runsDir, entry), getRunWorkflowSourceDirForRoot(projectRoot, id(1)));
    // The run's only link sits in a directory nothing can be unlinked from.
    await chmod(runsDir, 0o555);
    try {
      const { store: runs } = storeOf({ eligible: [run(1)], kept: [] });
      const dry = await runRetentionPass(runs, { days: 14, apply: false });
      const applied = await runRetentionPass(runs, { days: 14, apply: true });
      expect(existsSync(entry)).toBe(true);
      expect(dry.projects).toMatchObject([{ byKind: { source: 0 }, sourceEntries: [] }]);
      expect(applied.projects).toMatchObject([{ byKind: { source: 0 } }]);
    } finally {
      await chmod(runsDir, 0o755);
    }
  }
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'an empty read-only directory under a writable parent is freed by the dry run as by the pass',
  async () => {
    // Removing an empty directory needs only its parent's permission.
    const artifacts = getRunArtifactsDirForRoot(projectRoot, id(1));
    await mkdir(artifacts, { recursive: true });
    await mkdir(join(projectRoot, 'logs'), { recursive: true });
    await writeFile(getRunLogPathForRoot(projectRoot, id(1)), 'y'.repeat(500));
    await chmod(artifacts, 0o555);
    const directoryBytes = (await lstat(artifacts)).size;
    try {
      const { store } = storeOf({ eligible: [run(1)], kept: [] });
      const dry = await runRetentionPass(store, { days: 14, apply: false });
      expect(dry.failed).toEqual([]);
      expect(dry.projects).toMatchObject([
        { runs: 1, byKind: { artifacts: directoryBytes, logs: 500, source: 0 } },
      ]);
      const applied = await runRetentionPass(store, { days: 14, apply: true });
      expect(applied.failed).toEqual([]);
      expect(applied.projects).toEqual(dry.projects);
      expect(existsSync(artifacts)).toBe(false);
    } finally {
      if (existsSync(artifacts)) await chmod(artifacts, 0o755);
    }
  }
);

test('a dry run counts the event rows the pass would remove; the pass removes them in batches', async () => {
  const { store, batches, eventWindows } = storeOf({ eligible: [], kept: [] }, [], 4500);
  const dry = await runRetentionPass(store, { days: 14, apply: false });
  expect(dry.events).toEqual({ removed: 4500 });
  expect(batches).toEqual([]);
  const applied = await runRetentionPass(store, { days: 14, apply: true });
  expect(applied.events).toEqual({ removed: 4500 });
  // Bounded transactions, each from where the last stopped, past a batch that removed
  // nothing, until the store says the pass reached the end.
  expect(batches).toEqual([0, 2000, 2000, 500]);
  // The pass's window reaches the count and every batch.
  expect(new Set(eventWindows)).toEqual(new Set([14]));
  expect((await runRetentionPass(store, { days: 14, apply: true })).events).toEqual({
    removed: 0,
  });
});

test('the file store keeps every event, and reports why', async () => {
  const { store } = storeOf({ eligible: [], kept: [] }, [], 'append_only');
  for (const apply of [false, true])
    expect((await runRetentionPass(store, { days: 14, apply })).events).toEqual({
      kept: 'append_only_store',
    });
});

test('an event batch that fails is reported with what went before it, and the files still go', async () => {
  const paths = await writeRunFiles(projectRoot, id(1));
  const { store } = storeOf({ eligible: [run(1)], kept: [] });
  let calls = 0;
  store.deleteRunEventsPastRetention = async () => {
    calls++;
    if (calls === 1) return { kind: 'events', events: 2000, next: 'more' };
    throw new Error('database is locked');
  };

  const report = await runRetentionPass(store, { days: 14, apply: true });
  expect(report.events).toEqual({ removed: 2000 });
  expect(report.failed).toEqual([
    { path: 'events', error: expect.stringContaining('database is locked') },
  ]);
  for (const path of paths) expect(existsSync(path)).toBe(false);
});
