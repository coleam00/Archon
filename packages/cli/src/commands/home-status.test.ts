/**
 * `archon home status` renders the core home report: each category's parts per project and
 * summed, the paths it does not follow, and an exit code that says whether it is complete.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  getArchonConfigPath,
  getArchonWorkspacesPath,
  getRunArtifactsDirForRoot,
  getRunLogPathForRoot,
} from '@archon/paths/archon-paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { ORPHAN_MIN_AGE_MS } from '@archon/core/services/cleanup/run-files';
import type { StoreInspection } from '@archon/core/services/cleanup/store-inspection';
import { homeStatusCommand } from './home-status';
import { formatBytes } from './run-cleanup-operation-text';

const roots = trackTempRoots();
const prior = Object.fromEntries(
  ['ARCHON_HOME', 'ARCHON_DOCKER', 'WORKSPACE_PATH', 'DATABASE_URL'].map(key => [
    key,
    process.env[key],
  ])
);
let out: string[];
let err: string[];
let spies: ReturnType<typeof spyOn>[];
let root: string;

beforeEach(async () => {
  process.env.ARCHON_HOME = roots(await mkdtemp(join(tmpdir(), 'home-status-')));
  process.env.ARCHON_DOCKER = '';
  process.env.WORKSPACE_PATH = '';
  process.env.DATABASE_URL = '';
  root = join(getArchonWorkspacesPath(), 'owner', 'repo');
  await writeFile(getArchonConfigPath(), 'retention:\n  days: 14\n');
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

/** Run 1 ended past the window; runs 1 to 3 have rows. */
function inspection(): StoreInspection {
  return {
    kind: 'sqlite',
    store: {
      canBeShared: () => false,
      listRunFilesRetention: async () => ({
        eligible: [{ id: id(1), output_root: root, codebase_id: null }],
        kept: [],
      }),
      retireRunFiles: async () => {
        throw new Error('a report never retires');
      },
      countRunEventsPastRetention: async () => ({ kind: 'events', events: 7 }),
      deleteRunEventsPastRetention: async () => {
        throw new Error('a report never removes events');
      },
      getCodebase: async () => null,
      getProjectByKey: async key =>
        key === 'owner/repo' ? { id: 'cb-1', name: 'owner/renamed' } : null,
      findStart: async () => null,
      getStartReceipt: async () => null,
      getResourceStartRequest: async () => null,
      getWorkflowRun: async runId =>
        [id(1), id(2), id(3)].includes(runId) ? ({ id: runId } as never) : null,
    },
    measure: async () => ({
      paths: [],
      bytes: 2048,
      events: 12,
      eventsByOwner: [{ output_root: root, codebase_id: null, events: 12 }],
      orphanedArchivedEvents: 0,
    }),
  };
}

/** The table row of `category` printed under the line for `heading`. */
function row(heading: string, category: string): string[] {
  const start = out.findIndex(line => line.startsWith(heading));
  const line = out.slice(start).find(entry => entry.trim().startsWith(`${category} `)) ?? '';
  return line.trim().split(/\s{2,}/);
}

test('prints each category with its parts, the paths it does not follow, and what the next pass frees', async () => {
  await mkdir(join(root, 'logs'), { recursive: true });
  await writeFile(getRunLogPathForRoot(root, id(1)), 'x'.repeat(1000));
  const orphan = getRunLogPathForRoot(root, id(9));
  await writeFile(orphan, 'y'.repeat(500));
  const old = new Date(Date.now() - 2 * ORPHAN_MIN_AGE_MS);
  await utimes(orphan, old, old);
  await mkdir(join(root, 'worktrees', 'task'), { recursive: true });
  await writeFile(join(root, 'worktrees', 'task', 'file.ts'), 'z'.repeat(700));
  const elsewhere = roots(await mkdtemp(join(tmpdir(), 'home-status-elsewhere-')));
  await mkdir(dirname(getRunArtifactsDirForRoot(root, id(1))), { recursive: true });
  await symlink(elsewhere, join(root, 'artifacts', 'runs', id(8)));
  // An owner directory moved elsewhere and linked back.
  const relocated = join(getArchonWorkspacesPath(), 'relocated');
  await symlink(elsewhere, relocated);

  // A second project, so the summed table is printed.
  const other = join(getArchonWorkspacesPath(), 'owner', 'other');
  await mkdir(join(other, 'worktrees', 'w'), { recursive: true });
  await writeFile(join(other, 'worktrees', 'w', 'file.ts'), 'w'.repeat(300));

  expect(await homeStatusCommand(inspection(), { json: false })).toBe(0);
  expect(err).toEqual([]);
  expect(row('All projects', 'logs').slice(3, 6)).toEqual(row('owner/renamed', 'logs').slice(3, 6));
  expect(row('All projects', 'worktrees')[1]).not.toBe(row('owner/renamed', 'worktrees')[1]);
  // kind, total, held, eligible, orphan, recent
  expect(row('owner/renamed', 'logs').slice(3, 6)).toEqual([
    formatBytes(1000),
    formatBytes(500),
    formatBytes(0),
  ]);
  const worktrees = row('owner/renamed', 'worktrees');
  expect(worktrees[0]).toBe('worktrees');
  expect(worktrees[1]).toBe(worktrees[2]);
  expect(worktrees.slice(3, 6)).toEqual([formatBytes(0), formatBytes(0), formatBytes(0)]);
  expect(row('owner/renamed', 'source')[0]).toBe('source');
  const text = out.join('\n');
  expect(text).toContain(join(root, 'artifacts', 'runs', id(8)));
  expect(text).toContain(relocated);
  // The headline forecast, outside the tables, carries run 1's 1000 eligible bytes.
  expect(out.some(line => !line.startsWith(' ') && line.includes(formatBytes(1000)))).toBe(true);
  // The store line: its shared size and its 12 event rows; the project owns all 12.
  const storeLine = out.find(line => line.includes(formatBytes(2048))) ?? '';
  expect(storeLine).toMatch(/\b12\b/);
  // The next pass's event count, from its dry run.
  expect(storeLine).toMatch(/\b7\b/);
  expect(out.find(line => line.startsWith('owner/renamed:'))).toMatch(/\b12\b/);

  // When archived event rows of already-deleted runs remain, home status reports them truthfully.
  out = [];
  const withOrphans = inspection();
  withOrphans.measure = async () => ({
    paths: [],
    bytes: 2048,
    events: 27,
    eventsByOwner: [
      { output_root: root, codebase_id: null, events: 12 },
      { output_root: null, codebase_id: null, events: 15 },
    ],
    orphanedArchivedEvents: 15,
  });
  expect(await homeStatusCommand(withOrphans, { json: false })).toBe(0);
  expect(out.join('\n')).toContain(
    'Archived events of deleted runs: 15 row(s) (`archon workflow cleanup --days <n> --yes` removes them).'
  );
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a path that cannot be read is named with its error and exits 1; the rest of the report stands',
  async () => {
    await mkdir(join(root, 'logs'), { recursive: true });
    await writeFile(getRunLogPathForRoot(root, id(1)), 'x'.repeat(1000));
    const locked = join(root, 'worktrees', 'locked');
    await mkdir(join(locked, 'inner'), { recursive: true });
    await chmod(locked, 0o000);
    try {
      expect(await homeStatusCommand(inspection(), { json: false })).toBe(1);
    } finally {
      await chmod(locked, 0o755);
    }
    expect(row('owner/renamed', 'logs').slice(1, 4)).toContain(formatBytes(1000));
    expect(err.join('\n')).toContain(join(root, 'worktrees'));
    expect(err.join('\n')).toContain('EACCES');
  }
);
