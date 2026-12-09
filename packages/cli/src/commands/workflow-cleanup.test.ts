/**
 * `archon workflow cleanup`: the runs the store deleted lose their files, nothing else does,
 * and `--orphans` lists before it removes.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import {
  getArchonConfigPath,
  getArchonHome,
  getArchonWorkspacesPath,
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
import {
  formatBytes,
  workflowCleanupCommand,
  workflowOrphanCleanupCommand,
  workflowRetentionCommand,
} from './workflow-cleanup';

const roots = trackTempRoots();
const prior = Object.fromEntries(
  ['ARCHON_HOME', 'ARCHON_DOCKER', 'WORKSPACE_PATH'].map(key => [key, process.env[key]])
);
let out: string[];
let err: string[];
let spies: ReturnType<typeof spyOn>[];
let root: string;

beforeEach(async () => {
  process.env.ARCHON_HOME = roots(await mkdtemp(join(tmpdir(), 'workflow-cleanup-')));
  process.env.ARCHON_DOCKER = '';
  process.env.WORKSPACE_PATH = '';
  root = join(getArchonWorkspacesPath(), 'owner', 'repo');
  out = [];
  err = [];
  spies = [
    spyOn(console, 'log').mockImplementation((line: unknown) => void out.push(String(line))),
    spyOn(console, 'error').mockImplementation((line: unknown) => void err.push(String(line))),
  ];
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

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

/** A store whose age delete returns `deleted`, the rows it would have removed. */
function storeDeleting(deleted: DeletedWorkflowRun[], prune = async () => ({ count: 0 })) {
  return {
    deps: {
      store: {
        deleteOldWorkflowRuns: async () => ({ runs: deleted }),
        pruneStateRevisions: prune,
        getCodebase: async () => null,
      },
    },
  };
}

test('removes the files of the runs the store deleted and reports runs and bytes', async () => {
  const deleted = await writeRunFiles(id(1));
  // A run the store kept (recent, or a parent whose sub-run is live) is not in its result.
  const kept = await writeRunFiles(id(2));
  const code = await workflowCleanupCommand(
    storeDeleting([{ id: id(1), output_root: root, codebase_id: null }]),
    7
  );
  expect(code).toBe(0);
  for (const path of deleted) expect(existsSync(path)).toBe(false);
  for (const path of kept) expect(existsSync(path)).toBe(true);
  expect(out).toContainEqual(
    expect.stringMatching(
      /^Deleted 1 workflow run\(s\) older than 7 days and removed \d+\.\d KB of their files\.$/
    )
  );
  expect(err).toEqual([]);
});

/** A shared store entry, and run `runId`'s source as a link to it. */
async function writeSharedSource(runId: string): Promise<{ entry: string; link: string }> {
  const entry = join(getWorkflowSourceStoreDirForRoot(root), 'a'.repeat(64));
  await mkdir(entry, { recursive: true });
  await writeFile(join(entry, 'workflow.yaml'), 'y');
  const link = getRunWorkflowSourceDirForRoot(root, runId);
  await mkdir(dirname(link), { recursive: true });
  await symlink(
    relative(dirname(link), entry),
    link,
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  return { entry, link };
}

test('counts the shared workflow source entries the last deleted runs used', async () => {
  const { entry } = await writeSharedSource(id(1));

  const code = await workflowCleanupCommand(
    storeDeleting([{ id: id(1), output_root: root, codebase_id: null }]),
    7
  );
  expect(code).toBe(0);
  expect(existsSync(entry)).toBe(false);
  expect(out.join('\n')).toMatch(/\b1 shared workflow source entry\b/);
});

// A read-only directory stops neither root nor Windows from removing its entries.
const permissionsHold = process.platform !== 'win32' && process.getuid?.() !== 0;

test.skipIf(!permissionsHold)(
  'a path it cannot remove is printed, and the suggested retry says when it will list it',
  async () => {
    const [artifacts] = await writeRunFiles(id(1));
    // A run directory inside a read-only directory loses its contents but not itself.
    const { chmod } = await import('node:fs/promises');
    const parent = join(artifacts ?? '', '..');
    await chmod(parent, 0o500);
    try {
      const code = await workflowCleanupCommand(
        storeDeleting([{ id: id(1), output_root: root, codebase_id: null }]),
        7
      );
      expect(code).toBe(1);
      expect(err.join('\n')).toContain(artifacts ?? '');
      expect(err.join('\n')).toContain('--orphans --yes');
      expect(err.join('\n')).toContain('6 hours past its last change');
    } finally {
      await chmod(parent, 0o700);
    }

    // The cause is fixed; the retry runs at once and the path has just changed.
    out = [];
    const host = { deps: { store: { getWorkflowRun: async () => null } } };
    expect(await workflowOrphanCleanupCommand(host, { yes: true, storeKind: 'sqlite' })).toBe(0);
    expect(existsSync(artifacts ?? '')).toBe(true);
    expect(out.join('\n')).not.toContain('No files of deleted runs found.');
    expect(out).toContainEqual(expect.stringMatching(/^Left 1 path\(s\) .* Run again after /));

    const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await utimes(artifacts ?? '', old, old);
    expect(await workflowOrphanCleanupCommand(host, { yes: true, storeKind: 'sqlite' })).toBe(0);
    expect(existsSync(artifacts ?? '')).toBe(false);
  }
);

test('reports deleted rows when pruning state revisions fails', async () => {
  await expect(
    workflowCleanupCommand(
      storeDeleting([{ id: id(1), output_root: root, codebase_id: null }], async () => {
        throw new Error('state unavailable');
      }),
      7
    )
  ).rejects.toThrow(
    'Deleted 1 workflow run(s) older than 7 days, but failed to prune state revisions: state unavailable'
  );
});

test('--orphans --yes reclaims and counts a source entry an interrupted cleanup withdrew', async () => {
  // The only candidate: payload a stopped sweep moved out of the store but did not remove.
  const leftover = join(getWorkflowSourceStoreDirForRoot(root), '.removing-interrupted');
  await mkdir(leftover, { recursive: true });
  await writeFile(join(leftover, 'workflow.yaml'), 'y');
  const host = { deps: { store: { getWorkflowRun: async () => null } } };

  expect(await workflowOrphanCleanupCommand(host, { yes: true, storeKind: 'sqlite' })).toBe(0);
  expect(existsSync(leftover)).toBe(false);
  expect(out.join('\n')).toMatch(/\b1 shared workflow source entry\b/);
});

test('--orphans lists without removing, and --yes removes only what it listed', async () => {
  const orphan = await writeRunFiles(id(1));
  const withRow = await writeRunFiles(id(2));
  const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
  for (const path of [...orphan, ...withRow]) await utimes(path, old, old);
  const host = {
    deps: { store: { getWorkflowRun: async (runId: string) => (runId === id(2) ? {} : null) } },
  } as Parameters<typeof workflowOrphanCleanupCommand>[0];

  expect(await workflowOrphanCleanupCommand(host, { yes: false, storeKind: 'sqlite' })).toBe(0);
  for (const path of [...orphan, ...withRow]) expect(existsSync(path)).toBe(true);
  expect(out).toContainEqual(expect.stringMatching(/^Found 3 path\(s\), .* of runs this store/));
  for (const path of orphan) expect(out.join('\n')).toContain(path);

  expect(await workflowOrphanCleanupCommand(host, { yes: true, storeKind: 'sqlite' })).toBe(0);
  for (const path of orphan) expect(existsSync(path)).toBe(false);
  for (const path of withRow) expect(existsSync(path)).toBe(true);
});

test('--orphans --yes refuses while another store history is on this ARCHON_HOME', async () => {
  const orphan = await writeRunFiles(id(1));
  const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
  for (const path of orphan) await utimes(path, old, old);
  await writeFile(join(getArchonHome(), 'archon.db'), '');
  const host = { deps: { store: { getWorkflowRun: async () => null } } };

  expect(await workflowOrphanCleanupCommand(host, { yes: true, storeKind: 'files' })).toBe(1);
  for (const path of orphan) expect(existsSync(path)).toBe(true);
  expect(err.join('\n')).toContain('a SQLite database');
});

/**
 * A store whose guards already ran: `eligible` are past the window, retiring them once, and
 * `events` compactable event rows, removed in one batch.
 */
function storeRetaining(
  eligible: DeletedWorkflowRun[],
  kept: RunFilesRetention['kept'] = [],
  events = 0
) {
  const retired = new Set<string>();
  let remaining = events;
  return {
    deps: {
      store: {
        listRunFilesRetention: async () => ({
          eligible: eligible.filter(run => !retired.has(run.id)),
          kept,
        }),
        retireRunFiles: async (ids: readonly string[]) => {
          const runIds = eligible
            .map(run => run.id)
            .filter(runId => ids.includes(runId) && !retired.has(runId));
          for (const runId of runIds) retired.add(runId);
          return { runIds };
        },
        countRunEventsPastRetention: async (): Promise<RunEventRetention> => ({
          kind: 'events',
          events: remaining,
        }),
        deleteRunEventsPastRetention: async (): Promise<RunEventRetentionBatch> => {
          const events = remaining;
          remaining = 0;
          return { kind: 'events', events, next: null };
        },
        getCodebase: async () => null,
      },
    },
  };
}

test('--retention lists what it would free per project, and removes the same with --yes', async () => {
  const paths = await writeRunFiles(id(1));
  const kept = await writeRunFiles(id(2));
  const host = storeRetaining(
    [{ id: id(1), output_root: root, codebase_id: null }],
    [{ run: { id: id(2), output_root: root, codebase_id: null }, reason: 'live_sub_run' }]
  );
  // The project's line: its root, its run count and their size.
  const projectLine = () => out.find(line => line.startsWith(`${root}: `));

  expect(await workflowRetentionCommand(host, { yes: false })).toBe(0);
  for (const path of [...paths, ...kept]) expect(existsSync(path)).toBe(true);
  const listed = projectLine();
  expect(listed).toContain('1 run(s)');
  expect(out.find(line => line.includes(id(2)))).toContain('sub-run');

  out = [];
  expect(await workflowRetentionCommand(host, { yes: true })).toBe(0);
  for (const path of paths) expect(existsSync(path)).toBe(false);
  for (const path of kept) expect(existsSync(path)).toBe(true);
  expect(projectLine()).toBe(listed);

  out = [];
  expect(await workflowRetentionCommand(host, { yes: false })).toBe(0);
  expect(projectLine()).toBeUndefined();
  expect(err).toEqual([]);
});

test('--retention shows a run it keeps because a run directory links outside the workspace', async () => {
  // A neutral name, so the reason is checked apart from the path.
  const elsewhere = roots(await mkdtemp(join(tmpdir(), 'workflow-cleanup-linked-')));
  const paths = await writeRunFiles(id(1));
  await rename(join(root, 'logs'), join(elsewhere, 'logs'));
  await symlink(join(elsewhere, 'logs'), join(root, 'logs'));
  const code = await workflowRetentionCommand(
    storeRetaining([{ id: id(1), output_root: root, codebase_id: null }]),
    { yes: true }
  );
  expect(code).toBe(0);
  for (const path of paths) expect(existsSync(path)).toBe(true);
  const keptLine = out.find(line => line.includes(id(1))) ?? '';
  expect(keptLine).toContain(join(elsewhere, 'logs'));
  expect(keptLine.replaceAll(join(elsewhere, 'logs'), '')).toMatch(/outside/);
});

test.skipIf(!permissionsHold)('--retention exits 1 naming a path it could not remove', async () => {
  const [artifacts] = await writeRunFiles(id(1));
  const { chmod } = await import('node:fs/promises');
  const parent = join(artifacts ?? '', '..');
  await chmod(parent, 0o500);
  try {
    const code = await workflowRetentionCommand(
      storeRetaining([{ id: id(1), output_root: root, codebase_id: null }]),
      { yes: true }
    );
    expect(code).toBe(1);
    expect(err.join('\n')).toContain(artifacts ?? '');
    // The log and source went; the summary shows their bytes, not that nothing was there.
    expect(out.find(line => line.startsWith(`${root}: `))).toContain('0 run(s)');
    expect(out.join('\n')).not.toContain('have files to remove');
  } finally {
    await chmod(parent, 0o700);
  }
});

test('--retention says retention is off when retention.days is false, and removes nothing', async () => {
  const paths = await writeRunFiles(id(1));
  await writeFile(getArchonConfigPath(), 'retention:\n  days: false\n');
  const code = await workflowRetentionCommand(
    storeRetaining([{ id: id(1), output_root: root, codebase_id: null }]),
    { yes: true }
  );
  expect(code).toBe(0);
  for (const path of paths) expect(existsSync(path)).toBe(true);
  expect(out.join('\n')).toContain('retention.days');
});

test('--retention prints each project with the size of the files that go there', async () => {
  const other = join(getArchonWorkspacesPath(), 'owner', 'other');
  for (const [project, runId, size] of [
    [root, id(1), 2000],
    [other, id(2), 3000],
  ] as const) {
    await mkdir(join(project, 'logs'), { recursive: true });
    await writeFile(getRunLogPathForRoot(project, runId), 'x'.repeat(size));
  }
  const host = storeRetaining([
    { id: id(1), output_root: root, codebase_id: null },
    { id: id(2), output_root: other, codebase_id: null },
  ]);
  expect(await workflowRetentionCommand(host, { yes: false })).toBe(0);
  expect(out).toContain(`${root}: 1 run(s), ${formatBytes(2000)}`);
  expect(out).toContain(`${other}: 1 run(s), ${formatBytes(3000)}`);
});

test('--retention counts the event rows it would remove, and removes them with --yes', async () => {
  const host = storeRetaining([], [], 42);
  const eventLine = () => out.find(line => line.includes('event row(s)'));
  expect(await workflowRetentionCommand(host, { yes: false })).toBe(0);
  expect(eventLine()).toStartWith('Would remove 42 streamed provider event row(s)');
  out = [];
  expect(await workflowRetentionCommand(host, { yes: true })).toBe(0);
  expect(eventLine()).toStartWith('Removed 42 streamed provider event row(s)');
});
