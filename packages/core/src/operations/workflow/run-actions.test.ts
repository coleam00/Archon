// @archon-test-isolated
import { describe, test, expect, beforeEach } from 'bun:test';
import { chmodSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { resumeRefusalOf } from './resume-refusal';
import { hostname } from 'node:os';
import {
  probeRunOwnerEndpoint,
  runLiveOwnerPath,
  startRunLiveOwner,
} from '../../services/run-live-owner';
import { unprovenOwnerAdvice } from '../../services/run-owner-endpoint';
import { createWorkflowOperations } from '../workflow-operations';
import { runFailedItems, type RunFailedItemStore } from '@archon/workflows/queue-items-without-run';
import {
  operator,
  operationsDeps,
  mockGetWorkflowRun,
  EMPTY_COUNTS,
  mockListWorkflowRuns,
  makePausedRun,
  makeDashboardRun,
  mockFindChildRuns,
  mockFailWorkflowRun,
  mockUpdateWorkflowRun,
  ResumeRefusedError,
  getWorkflowStatus,
  resumeWorkflow,
} from './test-harness';

describe('getWorkflowStatus', () => {
  beforeEach(() => {
    mockListWorkflowRuns.mockClear();
  });

  test('returns running and paused runs', async () => {
    const runs = [
      makeDashboardRun({ status: 'running', active_nodes: ['plan', 'implement'] }),
      makeDashboardRun({ id: 'run-2', status: 'paused' }),
    ];
    mockListWorkflowRuns.mockResolvedValueOnce({
      runs,
      total: 2,
      counts: { ...EMPTY_COUNTS, all: 2, running: 1, paused: 1 },
    });

    const result = await getWorkflowStatus();

    expect(result.runs).toHaveLength(2);
    expect(result.runs[0]?.active_nodes).toEqual(['plan', 'implement']);
    expect(mockListWorkflowRuns).toHaveBeenCalledWith({
      status: ['running', 'paused'],
      limit: 50,
    });
  });

  test('walks every page when asked for every active run, and stops at a short page', async () => {
    mockListWorkflowRuns
      .mockResolvedValueOnce({
        runs: Array.from({ length: 50 }, (_, index) =>
          makeDashboardRun({ id: `run-${String(index)}`, status: 'running' })
        ),
        total: 51,
        counts: EMPTY_COUNTS,
      })
      .mockResolvedValueOnce({
        runs: [makeDashboardRun({ id: 'run-50', status: 'paused' })],
        total: 51,
        counts: EMPTY_COUNTS,
      });

    const result = await getWorkflowStatus({ every: true, codebaseId: 'cb-project-a' });

    expect(result.runs.map(run => run.id)).toHaveLength(51);
    expect(result.runs[50]?.id).toBe('run-50');
    expect(mockListWorkflowRuns).toHaveBeenCalledTimes(2);
    expect(mockListWorkflowRuns).toHaveBeenNthCalledWith(1, {
      status: ['running', 'paused'],
      limit: 50,
      offset: 0,
      codebaseId: 'cb-project-a',
    });
    expect(mockListWorkflowRuns).toHaveBeenNthCalledWith(2, {
      status: ['running', 'paused'],
      limit: 50,
      offset: 50,
      codebaseId: 'cb-project-a',
    });
  });

  test('stops after one page when asked for every active run and the page is short', async () => {
    mockListWorkflowRuns.mockResolvedValueOnce({
      runs: [],
      total: 0,
      counts: EMPTY_COUNTS,
    });

    await getWorkflowStatus({ every: true });

    expect(mockListWorkflowRuns).toHaveBeenCalledTimes(1);
    expect(mockListWorkflowRuns).toHaveBeenCalledWith({
      status: ['running', 'paused'],
      limit: 50,
      offset: 0,
    });
  });

  test('passes an explicit codebase scope to the active-run query', async () => {
    mockListWorkflowRuns.mockResolvedValueOnce({
      runs: [],
      total: 0,
      counts: EMPTY_COUNTS,
    });

    await getWorkflowStatus({ codebaseId: 'cb-project-a' });

    expect(mockListWorkflowRuns).toHaveBeenCalledWith({
      status: ['running', 'paused'],
      limit: 50,
      codebaseId: 'cb-project-a',
    });
  });
});

describe('resumeWorkflow', () => {
  beforeEach(() => {
    mockGetWorkflowRun.mockClear();
  });

  test('returns run when status is resumable', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status: 'failed' }));

    const run = await resumeWorkflow('run-1', operator);
    expect(run.id).toBe('run-1');
  });

  // Attention offers these runs only abandon; resume reads the same rule and agrees.
  test.each([
    ['an old approval gate', { approval: { nodeId: 'review', message: 'ok?', type: 'approval' } }],
    [
      'an event wait without a pause id',
      {
        wait: {
          owner: 'node',
          nodeId: 'checks',
          kind: 'event',
          event: 'checks.complete',
          waitingSince: '2026-01-01T00:00:00.000Z',
          resumeAt: '2026-01-02T00:00:00.000Z',
        },
      },
    ],
    [
      'a message wait without a pause id',
      {
        wait: {
          owner: 'node',
          nodeId: 'ask',
          kind: 'attention',
          form: 'message',
          waitingSince: '2026-01-01T00:00:00.000Z',
          message: 'Anything?',
        },
      },
    ],
  ])('refuses a run an older version paused at %s, naming abandon', async (_, metadata) => {
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ metadata }));

    const refused = resumeWorkflow('run-1', operator);
    await expect(refused).rejects.toBeInstanceOf(ResumeRefusedError);
    await expect(refused).rejects.toThrow(
      /^Run run-1 takes only abandon: it was paused by an older version .*Abandon it with runAbandon \(on the CLI: `archon workflow abandon --run run-1`\)\.$/
    );
  });

  test('throws on non-resumable status', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status: 'completed' }));

    await expect(resumeWorkflow('run-1', operator)).rejects.toThrow(
      "Cannot resume run with status 'completed'"
    );
  });

  test('a run that failed before its checkout was prepared is refused with the line that restarts it', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(
      makePausedRun({
        status: 'failed',
        working_path: null,
        workflow_name: "@it's $pack",
        metadata: { inputs: { item: 'secret-value' } },
      })
    );

    const error = await resumeWorkflow('run-1', operator).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ResumeRefusedError);
    const refusal = error as InstanceType<typeof ResumeRefusedError>;
    expect(refusal.refusal.kind).toBe('not_resumable');
    // Only the run id: nothing in the line needs quoting in any shell.
    expect(refusal.message).toEndWith(
      'Start it again with runRestart (on the CLI: `archon workflow restart --run run-1`).'
    );
    expect(refusal.message).not.toContain('secret-value');
  });

  test('a cancelled run is refused with the line that restarts it, but a child whose parent was deleted gets none', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status: 'cancelled' }));
    const top = (await resumeWorkflow('run-1', operator).catch((e: unknown) => e)) as InstanceType<
      typeof ResumeRefusedError
    >;
    expect(top.refusal).toEqual({
      kind: 'not_resumable',
      message: expect.any(String),
      restartCommand: 'archon workflow restart --run run-1',
    });
    expect(top.message).toEndWith(
      'with runRestart (on the CLI: `archon workflow restart --run run-1`).'
    );

    // Deleting the parent clears parent_run_id; the spawning node's id stays.
    mockGetWorkflowRun.mockResolvedValueOnce(
      makePausedRun({
        status: 'cancelled',
        parent_run_id: null,
        metadata: { parent_node_id: 'child-node' },
      })
    );
    const orphan = (await resumeWorkflow('run-1', operator).catch(
      (e: unknown) => e
    )) as InstanceType<typeof ResumeRefusedError>;
    expect(orphan).toBeInstanceOf(ResumeRefusedError);
    expect('restartCommand' in orphan.refusal).toBe(false);
    expect(orphan.message).not.toContain('restart --run');
  });

  test('a run whose files retention removed is refused, naming retention and the restart', async () => {
    const retiredAt = new Date('2026-11-01T00:00:00.000Z');
    mockGetWorkflowRun.mockResolvedValueOnce(
      makePausedRun({ status: 'failed', files_retired_at: retiredAt })
    );

    const error = (await resumeWorkflow('run-1', operator).catch(
      (e: unknown) => e
    )) as InstanceType<typeof ResumeRefusedError>;

    expect(error).toBeInstanceOf(ResumeRefusedError);
    expect(error.refusal.kind).toBe('not_resumable');
    expect(error.message).toContain('retention');
    expect(error.refusal).toEqual({
      kind: 'not_resumable',
      message: expect.stringContaining('archon workflow restart --run run-1'),
      restartCommand: 'archon workflow restart --run run-1',
    });
  });

  test('attention and resume read one rule: a launch failure whose files retention retired is not resumable', async () => {
    // A launch failure that recorded its checkout before it failed, whose files were then retired.
    const run = makePausedRun({
      status: 'failed',
      codebase_id: null,
      working_path: '/workspace/worktree',
      files_retired_at: new Date('2026-11-01T00:00:00.000Z'),
      metadata: { error: 'remote could not be read', stop_reason: { reason: 'launch_failed' } },
    });
    const [entry] = await runFailedItems({
      listRunFailures: async () => [{ run }],
      listEventsForRuns: async () => new Map(),
      getItem: async () => null,
      getItemPriority: async () => null,
      getProjectIdentity: async () => null,
      getWorkflowRunForAttention: async () => null,
      getItemMerge: async () => null,
      getHoldingItemEnd: async () => null,
      listItemStarts: async () => [],
      readCheckoutRefusal: async () => undefined,
      getWorkflowRunsByIds: async () => [],
      getWorkflowRunItemIds: async () => [],
      listItemLinks: async () => [],
    } satisfies RunFailedItemStore);
    expect(entry).toMatchObject({
      kind: 'run_failed',
      failed: { resumeRefusal: 'files_retired' },
    });

    mockGetWorkflowRun.mockResolvedValueOnce(run);
    const error = (await resumeWorkflow('run-1', operator).catch(
      (e: unknown) => e
    )) as InstanceType<typeof ResumeRefusedError>;
    expect(error).toBeInstanceOf(ResumeRefusedError);
    expect(error.message).toContain('retention');
  });

  test('a run that failed because its workflow source could not be used is refused from its record, with no write', async () => {
    // Its checkout is kept and it records no source: only the stop reason refuses it.
    const run = makePausedRun({
      status: 'failed',
      working_path: '/workspace/worktree',
      metadata: { error: 'source gone', stop_reason: { reason: 'source_unavailable' } },
    });
    mockFailWorkflowRun.mockClear();
    mockUpdateWorkflowRun.mockClear();
    mockGetWorkflowRun.mockResolvedValueOnce(run);

    const error = (await resumeWorkflow('run-1', operator).catch(
      (e: unknown) => e
    )) as InstanceType<typeof ResumeRefusedError>;

    expect(error).toBeInstanceOf(ResumeRefusedError);
    expect(error.refusal).toMatchObject({
      kind: 'source_unavailable',
      restartCommand: 'archon workflow restart --run run-1',
    });
    expect(mockFailWorkflowRun).not.toHaveBeenCalled();
    expect(mockUpdateWorkflowRun).not.toHaveBeenCalled();
  });

  test('throws wrapped message when DB throws', async () => {
    mockGetWorkflowRun.mockRejectedValueOnce(new Error('connection reset'));

    await expect(resumeWorkflow('run-1', operator)).rejects.toThrow(
      'Failed to look up workflow run run-1: connection reset'
    );
  });
});

describe('resumeWorkflow on a running run', () => {
  beforeEach(() => {
    mockGetWorkflowRun.mockClear();
  });

  const thisOwner = { host: hostname(), pid: 4242, uid: process.getuid?.() };
  const runningRun = (overrides: Parameters<typeof makePausedRun>[0] = {}) =>
    makePausedRun({
      id: `resume-running-${crypto.randomUUID()}`,
      status: 'running',
      metadata: { execution_owner: thisOwner },
      ...overrides,
    });

  async function refusal(id: string): Promise<InstanceType<typeof ResumeRefusedError>> {
    const error = await resumeWorkflow(id, operator).then(
      () => undefined,
      (rejection: unknown) => rejection
    );
    expect(error).toBeInstanceOf(ResumeRefusedError);
    return error as InstanceType<typeof ResumeRefusedError>;
  }

  test('returns a running run when no owner answers for it', async () => {
    const run = runningRun();
    mockGetWorkflowRun.mockResolvedValueOnce(run);
    expect(await resumeWorkflow(run.id, operator)).toBe(run);
  });

  test('refuses a running run whose owner answers, naming that owner', async () => {
    const run = runningRun();
    const owner = await startRunLiveOwner(run.id);
    try {
      mockGetWorkflowRun.mockResolvedValueOnce(run);
      const error = await refusal(run.id);
      expect(error.refusal.kind).toBe('live_owner');
      expect(error.message).toContain(`host ${thisOwner.host}, pid 4242`);
      expect(error.message).toContain(`no longer answers at run ${run.id}`);
    } finally {
      await owner.close();
    }
  });

  // A gate pauses the row while a node beside it still runs, so the process is asked, not the row.
  test('resumes a paused run asked to stop only once no owner answers for it', async () => {
    const run = runningRun({
      status: 'paused',
      metadata: {
        execution_owner: thisOwner,
        stop_requested: { at: '2026-12-07T04:00:00.000Z', by: null },
        wait: {
          owner: 'node',
          nodeId: 'gate',
          kind: 'attention',
          form: 'approval',
          pauseId: 'gate-1',
          waitingSince: '2026-12-07T03:00:00.000Z',
          message: 'ok?',
        },
      },
    });
    const owner = await startRunLiveOwner(run.id);
    try {
      mockGetWorkflowRun.mockResolvedValueOnce(run);
      const error = await refusal(run.id);
      expect(error.refusal.kind).toBe('live_owner');
      expect(error.message).toContain('is still paused, stopping since 2026-12-07T04:00:00.000Z');
    } finally {
      await owner.close();
    }
    mockGetWorkflowRun.mockResolvedValueOnce(run);
    expect(await resumeWorkflow(run.id, operator)).toBe(run);
  });

  // A sub-run can run in the process driving any of its ancestors: the root, or an
  // intermediate sub-run resumed on its own after the root's process died.
  for (const live of ['parent', 'root'] as const) {
    test(`refuses a sub-run whose ${live} run's owner answers`, async () => {
      const parentRunId = `resume-parent-${crypto.randomUUID()}`;
      const rootRunId = `resume-root-${crypto.randomUUID()}`;
      const liveRunId = live === 'parent' ? parentRunId : rootRunId;
      const liveOwner = await startRunLiveOwner(liveRunId);
      try {
        const run = runningRun({ parent_run_id: parentRunId });
        mockGetWorkflowRun
          .mockResolvedValueOnce(run)
          .mockResolvedValueOnce(runningRun({ id: parentRunId, parent_run_id: rootRunId }))
          .mockResolvedValueOnce(runningRun({ id: rootRunId }));
        const error = await refusal(run.id);
        expect(error.refusal.kind).toBe('live_owner');
        expect(error.message).toContain(`no longer answers at run ${liveRunId}`);
      } finally {
        await liveOwner.close();
      }
    });
  }

  test("returns a sub-run whose own process is gone while its parent's answers", async () => {
    const parent = runningRun({ metadata: { execution_owner: { ...thisOwner, pid: 4343 } } });
    const run = runningRun({ parent_run_id: parent.id });
    const owner = await startRunLiveOwner(parent.id);
    try {
      mockGetWorkflowRun.mockResolvedValueOnce(run).mockResolvedValueOnce(parent);
      expect(await resumeWorkflow(run.id, operator)).toBe(run);
    } finally {
      await owner.close();
    }
  });

  // The process answered a sub-run, finished it and went on with the parent, so its one
  // endpoint is the finished sub-run's. Resuming the parent would execute it twice.
  test('refuses a parent its finished sub-run continued', async () => {
    const run = runningRun();
    const child = runningRun({ parent_run_id: run.id, status: 'completed' });
    const owner = await startRunLiveOwner(child.id);
    try {
      mockGetWorkflowRun.mockResolvedValueOnce(run);
      mockFindChildRuns.mockResolvedValueOnce([child]);
      const error = await refusal(run.id);
      expect(error.refusal.kind).toBe('live_owner');
      expect(error.message).toContain(child.id);
    } finally {
      await owner.close();
    }
  });

  // A socket this user may not open is a live listener that cannot be asked, like one too busy
  // to answer in time: neither proves the process gone. Root bypasses the permission check.
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses a running run whose owner could not be asked, naming the process to stop',
    async () => {
      const run = runningRun();
      const owner = await startRunLiveOwner(run.id);
      chmodSync(runLiveOwnerPath(run.id), 0o000);
      try {
        mockGetWorkflowRun.mockResolvedValueOnce(run);
        // Not this process's own endpoint, as the operator's command sees it.
        const error = await createWorkflowOperations({
          ...operationsDeps,
          probeRunOwner: probeRunOwnerEndpoint,
        })
          .resumeWorkflow(run.id, operator)
          .catch((rejection: unknown) => rejection);
        expect(error).toBeInstanceOf(ResumeRefusedError);
        const refused = error as InstanceType<typeof ResumeRefusedError>;
        expect(refused.refusal.kind).toBe('owner_unreachable');
        expect(refused.message).toContain('pid 4242');
        expect(refused.message).toContain(unprovenOwnerAdvice(run.id));
      } finally {
        await owner.close();
      }
    }
  );

  test('refuses a run with no record of its own whose parent ran on another host', async () => {
    const parent = runningRun({ metadata: { execution_owner: { host: 'build-box', pid: 7 } } });
    const run = runningRun({ parent_run_id: parent.id, metadata: {} });
    mockGetWorkflowRun.mockResolvedValueOnce(run).mockResolvedValueOnce(parent);
    const error = await refusal(run.id);
    expect(error.refusal.kind).toBe('owner_unreachable');
    expect(error.message).toContain('build-box');
  });

  test('refuses a running run whose recorded owner is on another host', async () => {
    const run = runningRun({ metadata: { execution_owner: { host: 'build-box', pid: 7 } } });
    mockGetWorkflowRun.mockResolvedValueOnce(run);
    const error = await refusal(run.id);
    expect(error.refusal.kind).toBe('owner_unreachable');
    expect(error.message).toContain('build-box');
  });

  test.skipIf(process.getuid === undefined)(
    'refuses a running run whose recorded owner ran as another user',
    async () => {
      const uid = (process.getuid?.() ?? 0) + 1;
      const run = runningRun({ metadata: { execution_owner: { ...thisOwner, uid } } });
      mockGetWorkflowRun.mockResolvedValueOnce(run);
      expect((await refusal(run.id)).refusal.kind).toBe('owner_unreachable');
    }
  );
});

describe('resumeWorkflow on a run whose stored source is gone', () => {
  const trackTempRoot = trackTempRoots();
  const KEY = 'a'.repeat(64);

  beforeEach(() => {
    mockGetWorkflowRun.mockClear();
    mockFailWorkflowRun.mockClear();
    mockUpdateWorkflowRun.mockClear();
  });

  /** A keyed run whose `runs/<id>` link points at its `store/<key>` entry, as publication leaves it. */
  async function keyedRun(overrides: Partial<WorkflowRun> = {}) {
    const home = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-resume-source-')));
    const entry = join(home, 'workflow-source', 'store', KEY);
    const link = join(home, 'workflow-source', 'runs', 'run-1');
    await mkdir(entry, { recursive: true });
    await mkdir(join(link, '..'), { recursive: true });
    await symlink(entry, link, process.platform === 'win32' ? 'junction' : 'dir');
    const run = makePausedRun({
      ...overrides,
      metadata: {
        execution_claim: 'claim-1',
        workflow_source: {
          version: 1,
          root: link,
          origin: '/authoring',
          captured_at: '2026-01-01T00:00:00.000Z',
          digest: 'digest',
          store_key: KEY,
          file_count: 0,
          byte_count: 0,
        },
        ...overrides.metadata,
      },
    });
    mockGetWorkflowRun.mockResolvedValueOnce(run);
    return { run, entry, link };
  }

  async function refusal(): Promise<InstanceType<typeof ResumeRefusedError>> {
    const error = await resumeWorkflow('run-1', operator).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ResumeRefusedError);
    return error as InstanceType<typeof ResumeRefusedError>;
  }

  test.each([
    ['its link', 'link'],
    ['its store entry', 'entry'],
  ] as const)(
    'fails a paused run under its claim when %s is gone, naming the path',
    async (_, removed) => {
      const paths = await keyedRun();
      await rm(paths[removed], { recursive: true, force: true });

      const error = await refusal();

      expect(error.refusal).toMatchObject({
        kind: 'source_unavailable',
        restartCommand: 'archon workflow restart --run run-1',
      });
      expect(error.message).toContain(`Run run-1 failed: its stored workflow source is gone`);
      expect(error.message).toContain(paths[removed]);
      expect(mockFailWorkflowRun).toHaveBeenCalledTimes(1);
      const [id, message, options] = mockFailWorkflowRun.mock.calls[0];
      expect(id).toBe('run-1');
      expect(message).toContain(`captured workflow source at ${paths.link} is missing or altered`);
      expect(options).toEqual({
        exitReason: 'source_unavailable',
        expectedExecutionClaim: 'claim-1',
        pausedUnderClaim: true,
      });
    }
  );

  test('fails a paused run with no checkout when its source is gone, rather than refusing the checkout', async () => {
    const { link } = await keyedRun({ working_path: null });
    await rm(link, { force: true });

    const error = await refusal();

    expect(error.refusal.kind).toBe('source_unavailable');
    expect(mockFailWorkflowRun).toHaveBeenCalledTimes(1);
    expect(mockFailWorkflowRun.mock.calls[0][2]).toEqual({
      exitReason: 'source_unavailable',
      expectedExecutionClaim: 'claim-1',
      pausedUnderClaim: true,
    });
  });

  test('a paused run with no checkout whose source is present is refused for the checkout, with no write', async () => {
    await keyedRun({ working_path: null });

    const error = await refusal();

    expect(error.refusal.kind).toBe('not_resumable');
    expect(error.message).toContain('failed before its checkout was prepared');
    expect(mockFailWorkflowRun).not.toHaveBeenCalled();
    expect(mockUpdateWorkflowRun).not.toHaveBeenCalled();
  });

  test('a run whose source is present resumes with no write', async () => {
    const { run } = await keyedRun();

    expect(await resumeWorkflow('run-1', operator)).toBe(run);
    expect(mockFailWorkflowRun).not.toHaveBeenCalled();
    expect(mockUpdateWorkflowRun).not.toHaveBeenCalled();
  });

  test('a failed run keeps its status and loses its scheduled resume', async () => {
    const { link } = await keyedRun({
      status: 'failed',
      metadata: {
        scheduled_resume: {
          reason: 'quota',
          resumeAt: '2026-01-01T00:00:00.000Z',
          deadlineAt: '2026-01-02T00:00:00.000Z',
          attempt: 1,
          maxAttempts: 3,
        },
      },
    });
    await rm(link, { force: true });

    const error = await refusal();

    expect(error.refusal.kind).toBe('source_unavailable');
    expect(error.message).toContain('Run run-1 stays failed');
    expect(mockFailWorkflowRun).not.toHaveBeenCalled();
    expect(mockUpdateWorkflowRun).toHaveBeenCalledWith('run-1', {
      metadata: { scheduled_resume: null },
    });
  });

  test('records nothing when another process moved the run first', async () => {
    const { run, link } = await keyedRun();
    await rm(link, { force: true });
    mockFailWorkflowRun.mockResolvedValueOnce({ failed: false });
    // The read after the lost write finds another process running it.
    mockGetWorkflowRun.mockResolvedValueOnce({ ...run, status: 'running' });

    const error = await resumeWorkflow('run-1', operator).catch((e: unknown) => e);

    expect(resumeRefusalOf(error)?.kind).toBe('already_continuing');
    expect(mockUpdateWorkflowRun).not.toHaveBeenCalled();
  });
});
