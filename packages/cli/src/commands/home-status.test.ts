/**
 * `archon home status` renders the core home report: one row per category with its parts,
 * the kept runs by reason, and what the next pass and the orphan listing would free.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getArchonConfigPath,
  getArchonWorkspacesPath,
  getRunLogPathForRoot,
} from '@archon/paths/archon-paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { ORPHAN_MIN_AGE_MS } from '@archon/core/services/cleanup/run-files';
import { homeStatusCommand } from './home-status';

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

function hostOf(rows: readonly string[]) {
  return {
    deps: {
      store: {
        listRunFilesRetention: async () => ({
          eligible: [{ id: id(1), output_root: root, codebase_id: null }],
          kept: [
            {
              run: { id: id(2), output_root: root, codebase_id: null },
              reason: 'not_ended' as const,
            },
            {
              run: { id: id(3), output_root: root, codebase_id: null },
              reason: 'not_ended' as const,
            },
          ],
        }),
        retireRunFiles: async () => {
          throw new Error('a report never retires');
        },
        getCodebase: async () => null,
        getWorkflowRun: async (runId: string) => (rows.includes(runId) ? ({} as never) : null),
        measureStorage: async () => ({ bytes: 2048, events: 12345 }),
      },
    },
  };
}

test('prints each category with its parts, kept runs by reason, and what the next pass frees', async () => {
  await mkdir(join(root, 'logs'), { recursive: true });
  await writeFile(getRunLogPathForRoot(root, id(1)), 'x'.repeat(1000));
  const orphan = getRunLogPathForRoot(root, id(9));
  await writeFile(orphan, 'y'.repeat(500));
  const old = new Date(Date.now() - 2 * ORPHAN_MIN_AGE_MS);
  await utimes(orphan, old, old);

  expect(await homeStatusCommand(hostOf([id(1), id(2), id(3)]), { json: false })).toBe(0);
  const text = out.join('\n');
  expect(text).toContain('SQLite database 2.0 KB, 12,345 event rows');
  expect(text).toContain('runs that ended more than 14 days ago');
  expect(text).toContain('owner/repo:');
  expect(text).toMatch(/kind\s+total\s+held\s+eligible\s+orphan\s+recent/);
  expect(text).toMatch(/logs\s+\S+ \S+\s+\S+ \S+\s+1000 B\s+500 B\s+0 B/);
  expect(text).toContain('Kept 2 run(s) past the window: it has not ended.');
  expect(text).toContain('Next retention pass would free 1000 B');
  expect(text).toContain('Orphans: 500 B (`archon workflow cleanup --orphans` lists them).');
  expect(err).toEqual([]);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a path that cannot be measured is printed and exits 1; the rest of the report stands',
  async () => {
    const locked = join(root, 'worktrees', 'locked');
    await mkdir(join(locked, 'inner'), { recursive: true });
    await chmod(locked, 0o000);
    try {
      expect(await homeStatusCommand(hostOf([id(1)]), { json: false })).toBe(1);
    } finally {
      await chmod(locked, 0o755);
    }
    expect(out.join('\n')).toContain('owner/repo:');
    // The project's worktrees and the home's total both walk the locked directory.
    expect(err).toEqual([
      'Could not check or measure 2 path(s):',
      expect.stringContaining(`${join(root, 'worktrees')}: not measured: EACCES`),
      expect.stringContaining(`${process.env.ARCHON_HOME ?? ''}: not measured: EACCES`),
    ]);
  }
);
