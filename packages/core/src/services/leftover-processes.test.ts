// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentProcessOwner } from '@archon/paths/process-owner';
import {
  processTableSupported,
  readOwnProcesses,
  type ProcessEntry,
} from '@archon/paths/process-table';
import { trackTempRoots } from '@archon/paths/test-utils';
import { writeServerRecord } from '@archon/paths/server-discovery';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import {
  currentLeftovers,
  findLeftovers,
  LEFTOVER_STAYS_MS,
  leftoverProcessesPath,
  readLeftovers,
  searchLeftovers,
  type LeftoverStore,
} from './leftover-processes';

const ENDED = '11111111-1111-4111-8111-111111111111';
const OTHER_ENDED = '22222222-2222-4222-8222-222222222222';
const LIVE = '33333333-3333-4333-8333-333333333333';
const BOXED = '44444444-4444-4444-8444-444444444444';
const UNKNOWN = '55555555-5555-4555-8555-555555555555';
/** Long enough ago that attention names what still runs. */
const ENDED_AT = new Date('2026-01-01T00:00:00.000Z');

const run = (
  id: string,
  status: WorkflowRun['status'],
  metadata: WorkflowRun['metadata'] = {}
): WorkflowRun => ({ id, status, metadata, completed_at: ENDED_AT }) as WorkflowRun;

const RUNS = [
  run(ENDED, 'completed'),
  run(OTHER_ENDED, 'failed'),
  run(LIVE, 'paused'),
  run(BOXED, 'completed', { isolation: 'container' }),
];

const entry = (
  pid: number,
  runId: string | undefined,
  rest: Partial<ProcessEntry> = {}
): ProcessEntry => ({
  pid,
  start: `start-${String(pid)}`,
  parentPid: 1,
  startedAt: '2027-01-01T00:00:00.000Z',
  args: ['node', 'server.js'],
  env: runId === undefined ? {} : { WORKFLOW_ID: runId },
  cwd: '/work',
  ...rest,
});

const store = (unfinished: WorkflowRun[] = []): LeftoverStore => ({
  getWorkflowRunsByIds: async ids => RUNS.filter(({ id }) => ids.includes(id)),
  listUnfinishedRuns: async () => unfinished,
});

const trackTempRoot = trackTempRoots();
const savedHome = process.env.ARCHON_HOME;
beforeEach(() => {
  process.env.ARCHON_HOME = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-leftovers-')));
});
afterEach(() => {
  process.env.ARCHON_HOME = savedHome;
  setSystemTime();
});

describe('which processes are leftovers', () => {
  const found = (entries: ProcessEntry[], recorded: number[] = []): number[] =>
    findLeftovers(entries, RUNS, new Set(recorded)).map(({ process }) => process.pid);

  test('only one that carries the id of a run that has ended, and ran in no container', () => {
    const ids = [ENDED, OTHER_ENDED, undefined, UNKNOWN, LIVE, BOXED];
    expect(found(ids.map((id, index) => entry(index + 10, id)))).toEqual([10, 11]);
  });

  test('not a recorded process, nor what got the id from one', () => {
    const entries = [
      entry(10, ENDED),
      entry(11, ENDED, { parentPid: 10 }),
      entry(12, ENDED, { parentPid: 11 }),
      entry(13, ENDED),
    ];
    expect(found(entries, [10])).toEqual([13]);
  });

  test("one below a server, when it carries another run's id than the server", () => {
    const entries = [entry(10, OTHER_ENDED), entry(11, ENDED, { parentPid: 10 })];
    expect(found(entries, [10])).toEqual([11]);
  });
});

test('the executor of an unfinished run and a live server are recorded processes', async () => {
  // The paused run's owner sleeps through a wait and answers on no endpoint: its row names it.
  const owner = { host: currentProcessOwner.host, pid: 20 };
  const unfinished = [
    run(LIVE, 'paused', { execution_owner: owner }),
    run(UNKNOWN, 'pending', { start_executor: { ...owner, kind: 'handed_off', pid: 21 } }),
  ];
  // A record counts only while its process lives; this one's parent does.
  writeServerRecord({
    pid: process.ppid,
    port: 1,
    host: '127.0.0.1',
    version: 'test',
    startedAt: '2027-01-01T00:00:00.000Z',
    storeId: 'test',
  });
  const entries = [20, 21, 22, process.pid, process.ppid].map(pid => entry(pid, ENDED));
  const left = await currentLeftovers(store(unfinished), () => entries);
  expect(left.map(({ process }) => process.pid)).toEqual([22]);
});

describe.skipIf(!processTableSupported)('the stored listing', () => {
  /** This test's own process, as if an ended run had left it: it runs, so attention shows it. */
  const own = (): ProcessEntry => {
    const self = readOwnProcesses().find(({ pid }) => pid === process.ppid);
    if (self === undefined) throw new Error('The parent process is not listed');
    return { ...self, env: { WORKFLOW_ID: ENDED } };
  };

  test('masks a credential in a command line, and drops a process once it is gone', async () => {
    const parent = own();
    const args = ['serve', '--token', 'hunter2hunter2'];
    await searchLeftovers(store(), () => [
      { ...parent, args, env: { ...parent.env, API_TOKEN: 'hunter2hunter2' } },
      { ...parent, start: 'the process this PID had before' },
    ]);
    const { left, failure } = await readLeftovers(store());
    expect(failure).toBeUndefined();
    expect(left).toMatchObject([
      { run: { id: ENDED }, processes: [{ pid: parent.pid, command: 'serve --token [REDACTED]' }] },
    ]);
    expect(left[0]?.processes).toHaveLength(1);
    expect(await Bun.file(leftoverProcessesPath()).text()).not.toContain('hunter2');
  });

  test('names a process once it has outlived its run for the set time, and a failed search at once', async () => {
    await searchLeftovers(store(), () => [own()]);
    await searchLeftovers(store(), () => {
      throw new Error('no table today');
    });
    const after = (ms: number) => readLeftovers(store(), new Date(ENDED_AT.getTime() + ms));
    const early = await after(LEFTOVER_STAYS_MS - 1);
    expect(early.left).toEqual([]);
    expect(early.failure?.reason).toContain('no table today');
    expect((await after(LEFTOVER_STAYS_MS)).left).toMatchObject([{ run: { id: ENDED } }]);
  });

  test('a search that fails keeps what was listed and says why, until one succeeds', async () => {
    const parent = own();
    await searchLeftovers(store(), () => [parent]);
    const broken = () => {
      throw new Error('no table today');
    };
    await searchLeftovers(store(), broken);
    const failed = await readLeftovers(store());
    expect(failed.left).toHaveLength(1);
    expect(failed.failure?.reason).toContain('no table today');
    // A later failure, so that taking its time for the first one's shows.
    setSystemTime(Date.now() + 60_000);
    await searchLeftovers(store(), broken);
    expect((await readLeftovers(store())).failure?.at).toBe(failed.failure?.at ?? '');
    await searchLeftovers(store(), () => []);
    expect(await readLeftovers(store())).toEqual({ left: [], failure: undefined });
  });

  test('a search does not replace the listing of one that began after it', async () => {
    const newer = {
      host: currentProcessOwner.host,
      searchedAt: new Date(Date.now() + 60_000).toISOString(),
      processes: [],
    };
    writeFileSync(leftoverProcessesPath(), JSON.stringify(newer));
    await searchLeftovers(store(), () => [own()]);
    expect((await readLeftovers(store())).left).toEqual([]);
  });

  test('a listing that does not read is a reason, not an error', async () => {
    writeFileSync(leftoverProcessesPath(), '{');
    const { left, failure } = await readLeftovers(store());
    expect(left).toEqual([]);
    expect(failure?.reason).toContain(leftoverProcessesPath());
  });
});
