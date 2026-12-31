import { runThroughput, throughputAcrossRuns } from '@archon/workflows/throughput';
import type { RunStartOrigin } from '@archon/workflows/schemas/resource-start';
import { startOriginText } from '@archon/workflows/schemas/start-origin-text';
import {
  printListedRunThroughput,
  printModelThroughput,
  printRunThroughput,
} from './workflow-throughput';

import { throughputEvents } from '../test-support/throughput-fixtures';
import {
  spyOnJsonStdout,
  firstJsonPayload,
  createTestWorkflowHost,
} from '../test-support/workflow-command-harness';
import { describe, it, expect, beforeEach, afterEach, spyOn, mock, type Mock } from 'bun:test';
import { workflowRunsCommand } from './workflow-query';
import { NODE_SUMMARY_EVENT_TYPES } from './workflow-node-summaries';
import { workflowResultCommand } from './workflow-result';
import { getLog } from './workflow-shared';

const EMPTY_COUNTS = {
  all: 0,
  running: 0,
  completed: 0,
  failed: 0,
  cancelled: 0,
  pending: 0,
  paused: 0,
};

describe('workflowRunsCommand', () => {
  let consoleSpy: Mock<(...args: unknown[]) => void>;
  let stdoutSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    stdoutSpy = spyOnJsonStdout();
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    stdoutSpy.mockRestore();
  });

  it.each([
    [false, false, false],
    [true, false, false],
    [true, true, false],
    [true, true, true],
  ])(
    'reports throughput across exactly the listed runs json=%s verbose=%s open=%s',
    async (json, verbose, open) => {
      const workflowDb = await import('@archon/core/db/workflows');
      const eventsDb = await import('@archon/core/db/workflow-events');
      const codebaseDb = await import('@archon/core/db/codebases');
      (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce({
        id: 'cb-throughput',
        name: 'project',
        default_cwd: '/test/path',
      });
      const runs = ['one', 'two'].map(id => ({
        id,
        workflow_name: 'work',
        status: 'failed',
        metadata: {},
        user_message: '',
        start_origin: null,
        started_at: new Date(),
        completed_at: new Date(),
        active_nodes: [],
        queued_nodes: [],
        item_id: null,
        parent_run_id: null,
      }));
      const list = (
        open ? workflowDb.findOpenWorkRuns : workflowDb.listDashboardRuns
      ) as ReturnType<typeof mock>;
      list.mockClear();
      list.mockResolvedValueOnce(open ? runs : { runs, total: 50, counts: EMPTY_COUNTS });
      const read = eventsDb.listEventsForRuns as ReturnType<typeof mock>;
      read.mockClear();
      read.mockResolvedValueOnce(
        new Map([
          ['one', throughputEvents('one')],
          ['two', throughputEvents('two', 900, 3000)],
        ])
      );
      expect(
        await workflowRunsCommand(createTestWorkflowHost(), '/test/path', {
          json,
          verbose,
          open,
          throughput: true,
          limit: 2,
        })
      ).toBe(0);
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({
          codebaseId: 'cb-throughput',
          limit: open ? null : 2,
        })
      );
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith(
        ['one', 'two'],
        verbose ? NODE_SUMMARY_EVENT_TYPES : ['node_completed', 'node_failed', 'node_suspended'],
        { strict: true }
      );
      if (json) {
        const result = JSON.parse(firstJsonPayload(stdoutSpy));
        expect(result.throughput.runIds).toEqual(['one', 'two']);
        expect(result.throughput.runCount).toBe(2);
        expect(result.throughput.models).toEqual([
          {
            provider: 'claude',
            requestedModel: 'large',
            outputTokens: 1000,
            durationMs: 4000,
            measuredExecutions: 2,
            nodesWithoutTokenData: 2,
            nodesWithoutDuration: 0,
            loopNodesNotMeasured: 0,
            effectiveTokensPerSecond: 250,
          },
          {
            provider: 'codex',
            requestedModel: 'small',
            outputTokens: 1800,
            durationMs: 18000,
            measuredExecutions: 2,
            nodesWithoutTokenData: 0,
            nodesWithoutDuration: 0,
            loopNodesNotMeasured: 0,
            effectiveTokensPerSecond: 100,
          },
        ]);
        expect(
          result.runs.map(
            (run: { throughput: { summary: { effectiveTokensPerSecond: number } } }) =>
              run.throughput.summary.effectiveTokensPerSecond
          )
        ).toEqual([100, 150]);
        if (verbose) expect(result.runs[0].nodes).toHaveLength(4);
        expect(result.scopeFallback).toBe(false);
      } else {
        const text = consoleSpy.mock.calls.map(call => String(call[0])).join('\n');
        expect(text).toContain(
          'one effective throughput: 100.00 tok/s; 1 nodes without token data'
        );
        expect(text).toContain(
          'two effective throughput: 150.00 tok/s; 1 nodes without token data'
        );
        expect(text).toContain(
          'Effective output throughput across listed runs (2 runs; recorded agent executions; not decode speed)'
        );
        expect(text).toContain('claude/large: 250.00 tok/s; 2 nodes without token data');
      }
    }
  );

  it('omits an ended item from --open before applying the limit', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const host = createTestWorkflowHost();
    const ended = {
      id: 'run-ended',
      workflow_name: 'work',
      status: 'failed',
      metadata: {},
      started_at: new Date(),
      completed_at: new Date(),
      item_id: 'item-ended',
      parent_run_id: null,
    };
    const withoutItem = { ...ended, id: 'run-without-item', item_id: null };
    (workflowDb.findOpenWorkRuns as ReturnType<typeof mock>).mockResolvedValueOnce([
      ended,
      withoutItem,
      { ...withoutItem, id: 'second-eligible' },
    ]);
    const endRead = spyOn(host.deps.store, 'getHoldingItemEnd').mockResolvedValue({
      kind: 'ended',
      id: 'end-1',
      reason: 'Done elsewhere.',
      at: new Date().toISOString(),
      via: 'cli',
      by: { declared: 'maintainer' },
      byProof: 'declared',
      fromRun: null,
    });
    const starts = spyOn(host.deps.store, 'listItemStarts').mockResolvedValue([]);

    try {
      expect(
        await workflowRunsCommand(host, '/test/path', {
          all: true,
          json: true,
          open: true,
          limit: 1,
        })
      ).toBe(0);
      const result = JSON.parse(firstJsonPayload(stdoutSpy)) as {
        runs: Array<{ id: string }>;
        total: number;
      };
      expect(result.runs.map(run => run.id)).toEqual(['run-without-item']);
      expect(result.total).toBe(1);
      expect(workflowDb.findOpenWorkRuns).toHaveBeenCalledWith({
        codebaseId: undefined,
        limit: null,
      });
      expect(endRead).toHaveBeenCalledWith('item-ended');
    } finally {
      endRead.mockRestore();
      starts.mockRestore();
    }
  });

  it('reads a large requested page in bounded batches and reuses them for verbose detail', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const eventsDb = await import('@archon/core/db/workflow-events');
    const runs = Array.from({ length: 21 }, (_, i) => ({
      id: `run-${i}`,
      status: 'completed',
      metadata: {},
      completed_at: new Date(),
    }));
    (workflowDb.listDashboardRuns as ReturnType<typeof mock>).mockResolvedValueOnce({
      runs,
      total: 21,
      counts: EMPTY_COUNTS,
    });
    const read = eventsDb.listEventsForRuns as ReturnType<typeof mock>;
    read.mockClear();
    read.mockResolvedValueOnce(new Map()).mockResolvedValueOnce(new Map());
    expect(
      await workflowRunsCommand(createTestWorkflowHost(), '/test/path', {
        json: true,
        all: true,
        verbose: true,
        throughput: true,
        limit: 21,
      })
    ).toBe(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenNthCalledWith(
      1,
      runs.slice(0, 20).map(run => run.id),
      NODE_SUMMARY_EVENT_TYPES,
      { strict: true }
    );
    expect(read).toHaveBeenNthCalledWith(2, ['run-20'], NODE_SUMMARY_EVENT_TYPES, { strict: true });
    const result = JSON.parse(firstJsonPayload(stdoutSpy));
    expect(result.throughput.runCount).toBe(21);
    expect(result.runs[20].throughput.summary.effectiveTokensPerSecond).toBeNull();
    expect(result.runs[20].nodes).toEqual([]);
  });

  it('reports an empty sample without reading events', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const eventsDb = await import('@archon/core/db/workflow-events');
    (workflowDb.listDashboardRuns as ReturnType<typeof mock>).mockResolvedValueOnce({
      runs: [],
      total: 0,
      counts: EMPTY_COUNTS,
    });
    const read = eventsDb.listEventsForRuns as ReturnType<typeof mock>;
    read.mockClear();
    await workflowRunsCommand(createTestWorkflowHost(), '/test/path', {
      json: true,
      all: true,
      throughput: true,
    });
    expect(read).not.toHaveBeenCalled();
    expect(JSON.parse(firstJsonPayload(stdoutSpy)).throughput).toEqual({
      runIds: [],
      runCount: 0,
      models: [],
    });
  });

  it.each([
    ['read', false],
    ['metadata', false],
    ['metadata', true],
  ] as const)(
    'fails the entire throughput listing on %s failure (verbose=%s)',
    async (failure, verbose) => {
      const workflowDb = await import('@archon/core/db/workflows');
      const eventsDb = await import('@archon/core/db/workflow-events');
      (workflowDb.listDashboardRuns as ReturnType<typeof mock>).mockResolvedValueOnce({
        runs: [{ id: 'one', metadata: {} }],
        total: 1,
        counts: EMPTY_COUNTS,
      });
      const read = eventsDb.listEventsForRuns as ReturnType<typeof mock>;
      if (failure === 'read') read.mockRejectedValueOnce(new Error('history unreadable'));
      else {
        const events = throughputEvents('one');
        delete events[0]!.data.invocation;
        read.mockResolvedValueOnce(new Map([['one', events]]));
      }
      expect(
        await workflowRunsCommand(createTestWorkflowHost(), '/test/path', {
          json: true,
          all: true,
          throughput: true,
          verbose,
        })
      ).toBe(1);
      expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
        ok: false,
        error: expect.stringContaining(
          failure === 'read'
            ? 'history unreadable'
            : 'run one: Node execution metadata is incomplete'
        ),
      });
    }
  );

  it('scopes to the cwd-resolved codebase id', async () => {
    const git = await import('@archon/git');
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    const canonicalSpy = git.getCanonicalRepoPath as ReturnType<typeof mock>;
    canonicalSpy.mockClear();
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'cb-proj',
      name: 'owner/repo',
      default_cwd: '/test/path',
    });
    const listSpy = workflowDb.listDashboardRuns as ReturnType<typeof mock>;
    listSpy.mockClear();
    listSpy.mockResolvedValueOnce({ runs: [], total: 0, counts: EMPTY_COUNTS });

    await workflowRunsCommand(createTestWorkflowHost(), '/test/path', {});

    expect(listSpy).toHaveBeenCalledWith(
      expect.objectContaining({ codebaseId: 'cb-proj', limit: 20 })
    );
    expect(canonicalSpy).not.toHaveBeenCalled();
  });

  it('scopes a linked worktree to its registered primary checkout', async () => {
    const git = await import('@archon/git');
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    (git.getCanonicalRepoPath as ReturnType<typeof mock>).mockResolvedValueOnce(
      '/registered/primary'
    );
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 'cb-primary',
        name: 'owner/repo',
        default_cwd: '/registered/primary',
        kind: 'repo',
      });
    const listSpy = workflowDb.listDashboardRuns as ReturnType<typeof mock>;
    listSpy.mockClear();
    listSpy.mockResolvedValueOnce({ runs: [], total: 0, counts: EMPTY_COUNTS });

    await workflowRunsCommand(createTestWorkflowHost(), '/workspace/sibling-worktree', {});

    expect(git.getCanonicalRepoPath).toHaveBeenCalledWith('/workspace/sibling-worktree');
    expect(codebaseDb.findCodebaseByDefaultCwd).toHaveBeenCalledWith('/registered/primary');
    expect(listSpy).toHaveBeenCalledWith(
      expect.objectContaining({ codebaseId: 'cb-primary', limit: 20 })
    );
    expect(consoleSpy).not.toHaveBeenCalledWith('(not a registered project — showing all runs)');
  });

  it('preserves a codebase registered at the exact linked-worktree path', async () => {
    const git = await import('@archon/git');
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    const canonicalSpy = git.getCanonicalRepoPath as ReturnType<typeof mock>;
    canonicalSpy.mockClear();
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'cb-worktree',
      name: 'owner/repo-worktree',
      default_cwd: '/workspace/registered-worktree',
    });
    const listSpy = workflowDb.listDashboardRuns as ReturnType<typeof mock>;
    listSpy.mockClear();
    listSpy.mockResolvedValueOnce({ runs: [], total: 0, counts: EMPTY_COUNTS });

    await workflowRunsCommand(createTestWorkflowHost(), '/workspace/registered-worktree', {});

    expect(canonicalSpy).not.toHaveBeenCalled();
    expect(listSpy).toHaveBeenCalledWith(
      expect.objectContaining({ codebaseId: 'cb-worktree', limit: 20 })
    );
  });

  it('scopes an external-git-dir worktree through its registered Git identity', async () => {
    const git = await import('@archon/git');
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    const cwd = '/workspace/external-linked';
    const commonGitDir = '/metadata/repository';
    const registered = {
      id: 'cb-external',
      name: 'owner/repo',
      default_cwd: '/workspace/primary',
      kind: 'repo',
    };
    (git.getCanonicalRepoPath as ReturnType<typeof mock>).mockRejectedValueOnce(
      new git.CanonicalRepoPathUnavailableError(cwd, commonGitDir)
    );
    (git.getGitCheckoutIdentity as ReturnType<typeof mock>)
      .mockResolvedValueOnce({
        gitDir: `${commonGitDir}/worktrees/linked`,
        commonGitDir,
        linkedWorktree: true,
      })
      .mockResolvedValueOnce({
        gitDir: commonGitDir,
        commonGitDir,
        linkedWorktree: false,
      });
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce(null);
    (codebaseDb.listCodebaseClaims as ReturnType<typeof mock>).mockResolvedValueOnce([registered]);
    const listSpy = workflowDb.listDashboardRuns as ReturnType<typeof mock>;
    listSpy.mockClear();
    listSpy.mockResolvedValueOnce({ runs: [], total: 0, counts: EMPTY_COUNTS });

    await workflowRunsCommand(createTestWorkflowHost(), cwd, {});

    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledWith(
      expect.objectContaining({ codebaseId: 'cb-external', limit: 20 })
    );
  });

  it.each([
    { open: false, json: false },
    { open: false, json: true },
    { open: true, json: false },
    { open: true, json: true },
  ])('refuses to widen scope after a claims lookup failure (%j)', async opts => {
    const git = await import('@archon/git');
    const codebaseDb = await import('@archon/core/db/codebases');
    const host = createTestWorkflowHost();
    const listRuns = spyOn(host.deps.store, 'listWorkflowRuns');
    const listOpen = spyOn(host.deps.store, 'findOpenWorkRuns');
    listRuns.mockClear();
    listOpen.mockClear();
    const failure = new Error('registration storage unavailable');
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce(null);
    (git.getCanonicalRepoPath as ReturnType<typeof mock>).mockRejectedValueOnce(
      new git.CanonicalRepoPathUnavailableError('/workspace/linked', '/metadata/repository')
    );
    (codebaseDb.listCodebaseClaims as ReturnType<typeof mock>).mockRejectedValueOnce(failure);

    try {
      const result = workflowRunsCommand(host, '/workspace/linked', opts);
      if (opts.json) {
        expect(await result).toBe(1);
        expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({
          ok: false,
          error: 'Failed to resolve workflow runs project: registration storage unavailable',
        });
      } else {
        await expect(result).rejects.toThrow('Failed to resolve workflow runs project');
        expect(stdoutSpy).not.toHaveBeenCalled();
      }
      expect(listRuns).not.toHaveBeenCalled();
      expect(listOpen).not.toHaveBeenCalled();
    } finally {
      listRuns.mockRestore();
      listOpen.mockRestore();
    }
  });

  it('prints the unregistered-cwd note and lists globally when no codebase resolves', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce(null);
    (workflowDb.listDashboardRuns as ReturnType<typeof mock>).mockResolvedValueOnce({
      runs: [],
      total: 0,
      counts: EMPTY_COUNTS,
    });

    await workflowRunsCommand(createTestWorkflowHost(), '/unregistered', {});

    expect(consoleSpy).toHaveBeenCalledWith('(not a registered project — showing all runs)');
  });

  it('emits the full dashboard result as JSON', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce(null);
    (workflowDb.listDashboardRuns as ReturnType<typeof mock>).mockResolvedValueOnce({
      runs: [
        {
          id: 'r1',
          workflow_name: 'assist',
          status: 'completed',
          outcome: 'failed',
          active_nodes: ['parallel-a', 'parallel-b'],
          queued_nodes: [],
          started_at: new Date(),
        },
      ],
      total: 1,
      counts: { ...EMPTY_COUNTS, all: 1, completed: 1 },
    });

    await workflowRunsCommand(createTestWorkflowHost(), '/test/path', { json: true });

    expect(stdoutSpy).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
      runs: Array<{ status: string; outcome: string | null; active_nodes: string[] }>;
      total: number;
      scopeFallback: boolean;
    };
    expect(parsed.total).toBe(1);
    expect(parsed.runs).toHaveLength(1);
    expect(parsed.runs[0]).toMatchObject({ status: 'completed', outcome: 'failed' });
    expect(parsed.runs[0]?.active_nodes).toEqual(['parallel-a', 'parallel-b']);
    // codebase did not resolve → result is a global fallback, flagged for agents
    expect(parsed.scopeFallback).toBe(true);
  });

  it('shows authored outcome separately in the human run list', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'cb-proj',
      name: 'owner/repo',
      default_cwd: '/test/path',
    });
    (workflowDb.listDashboardRuns as ReturnType<typeof mock>).mockResolvedValueOnce({
      runs: [
        {
          id: 'r1-contradictory',
          user_message: '',
          start_origin: null,
          workflow_name: 'review',
          status: 'completed',
          outcome: 'failed',
          active_nodes: ['parallel-a', 'parallel-b'],
          queued_nodes: [],
          started_at: new Date(),
        },
      ],
      total: 1,
      counts: { ...EMPTY_COUNTS, all: 1, completed: 1 },
    });

    await workflowRunsCommand(createTestWorkflowHost(), '/test/path');

    const output = consoleSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(output).toContain('completed');
    expect(output).toContain('authored outcome: failed');
    expect(output).toContain('active node(s): parallel-a, parallel-b');
  });

  it('names an active node that waits for a provider slot', async () => {
    const codebaseDb = await import('@archon/core/db/codebases');
    const workflowDb = await import('@archon/core/db/workflows');
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'cb-proj',
      name: 'owner/repo',
      default_cwd: '/test/path',
    });
    (workflowDb.listDashboardRuns as ReturnType<typeof mock>).mockResolvedValueOnce({
      runs: [
        {
          id: 'r1-queued',
          user_message: '',
          start_origin: null,
          workflow_name: 'review',
          status: 'running',
          active_nodes: ['plan', 'review'],
          queued_nodes: [{ node_id: 'review', provider: 'codex' }],
          started_at: new Date(),
        },
      ],
      total: 1,
      counts: { ...EMPTY_COUNTS, all: 1, running: 1 },
    });

    await workflowRunsCommand(createTestWorkflowHost(), '/test/path');

    const output = consoleSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(output).toContain('active node(s): plan, review (waiting for a codex slot)');
  });

  describe('the item a listed run is on', () => {
    const LONG_KEY = 'acme/a-repository-name-longer-than-forty-chars#138';
    const SHORT_KEY = 'acme/web#7';
    // The project is not the key's text before `#`, so `item.project` must come from the item.
    const ITEMS: Record<string, { id: string; projectKey: string; key: string }> = {
      'item-1': { id: 'item-1', projectKey: 'acme', key: LONG_KEY },
      'item-2': { id: 'item-2', projectKey: 'acme', key: SHORT_KEY },
    };

    function listedRun(
      id: string,
      workflow: string,
      itemId: string | null,
      extra: Record<string, unknown> = {}
    ): Record<string, unknown> {
      return {
        id,
        workflow_name: workflow,
        status: 'running',
        item_id: itemId,
        parent_run_id: null,
        user_message: '',
        start_origin: null,
        active_nodes: [],
        queued_nodes: [],
        started_at: new Date(),
        ...extra,
      };
    }

    async function listing(
      runs: Record<string, unknown>[],
      opts: { open?: boolean; json?: boolean } = {},
      failing: string[] = []
    ): Promise<{ rows: string[]; read: Mock<(id: string) => Promise<unknown>> }> {
      const workflowDb = await import('@archon/core/db/workflows');
      const codebaseDb = await import('@archon/core/db/codebases');
      (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce({
        id: 'cb-proj',
        name: 'owner/repo',
        default_cwd: '/test/path',
      });
      if (opts.open) {
        (workflowDb.findOpenWorkRuns as ReturnType<typeof mock>).mockResolvedValueOnce(runs);
      } else {
        (workflowDb.listDashboardRuns as ReturnType<typeof mock>).mockResolvedValueOnce({
          runs,
          total: runs.length,
          counts: { ...EMPTY_COUNTS, all: runs.length, running: runs.length },
        });
      }
      const host = createTestWorkflowHost();
      const read = mock(async (id: string) => {
        if (failing.includes(id)) throw new Error('item store unavailable');
        return ITEMS[id] ?? null;
      });
      host.deps.store.getItem = read as unknown as typeof host.deps.store.getItem;
      // `--open` drops a run whose item has an end that holds; none of these items has one.
      host.deps.store.getHoldingItemEnd = async () => null;
      expect(await workflowRunsCommand(host, '/test/path', opts)).toBe(0);
      return { rows: consoleSpy.mock.calls.map(call => String(call[0])), read };
    }

    const rowOf = (rows: string[], id: string): string =>
      rows.find(row => row.startsWith(`  ${id}`)) ?? '';

    const jsonRuns = (): Record<string, unknown>[] =>
      (JSON.parse(firstJsonPayload(stdoutSpy)) as { runs: Record<string, unknown>[] }).runs;

    it('prints each run its own whole key, a sub-run none, and keeps later columns aligned', async () => {
      const { rows, read } = await listing([
        listedRun('run-long', 'review', 'item-1'),
        listedRun('run-shrt', 'review', 'item-2'),
        // A `workflow:` sub-run stores no item_id; it must not borrow its parent's item.
        listedRun('run-chld', 'review', null, { parent_run_id: 'run-long' }),
      ]);

      expect(rowOf(rows, 'run-long')).toContain(`${LONG_KEY}  review`);
      expect(rowOf(rows, 'run-shrt')).toContain(SHORT_KEY);
      expect(rowOf(rows, 'run-chld')).not.toContain('#');
      const columns = ['run-long', 'run-shrt', 'run-chld'].map(id =>
        rowOf(rows, id).indexOf('review')
      );
      expect(new Set(columns).size).toBe(1);
      // One read per run with an item; the sub-run asks for nothing.
      expect(read.mock.calls.map(call => call[0]).sort()).toEqual(['item-1', 'item-2']);
    });

    it('prints no item column when no listed run is on an item', async () => {
      const { rows, read } = await listing([listedRun('run-none', 'assist', null)]);

      expect(rowOf(rows, 'run-none')).toContain(`${'running'.padEnd(9)}  assist  (`);
      expect(read).not.toHaveBeenCalled();
    });

    it('lists a run whose item read fails without its item, and warns naming that run', async () => {
      const warn = spyOn(getLog(), 'warn');
      try {
        const { rows } = await listing(
          [listedRun('run-fail', 'review', 'item-1'), listedRun('run-good', 'review', 'item-2')],
          {},
          ['item-1']
        );

        expect(rowOf(rows, 'run-fail')).not.toContain('#');
        expect(rowOf(rows, 'run-good')).toContain(SHORT_KEY);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]?.[0]).toMatchObject({ runId: 'run-fail' });
      } finally {
        warn.mockRestore();
      }
    });

    it('names why a binding started a run with no message, and a hand run by its message', async () => {
      const keys = Array.from({ length: 9 }, (_, n) => `acme/web#${String(n + 1)}`);
      for (const [n, key] of keys.entries())
        ITEMS[`lane-${String(n)}`] = { id: `lane-${String(n)}`, projectKey: 'acme', key };
      try {
        const lane = keys.map((_, n) =>
          listedRun(`lane-r${String(n)}`, 'wiz-lane-research', `lane-${String(n)}`, {
            start_origin: {
              bindingId: 'wiz-lane-research',
              cause: {
                kind: 'receipt',
                receiptId: `receipt-${String(n)}`,
                sourceInstanceId: 'wiz-lane-research',
              },
            },
          })
        );
        const { rows } = await listing([
          ...lane,
          listedRun('run-hand', 'assist', null, {
            user_message: 'Fix the login redirect\nwith more detail below',
          }),
          listedRun('run-both', 'review', null, {
            user_message: 'Retry the flaky build',
            start_origin: {
              bindingId: 'nightly',
              cause: { kind: 'receipt', receiptId: 'r-y', sourceInstanceId: 'cron-nightly' },
            },
          }),
          listedRun('run-noit', 'review', null, {
            start_origin: {
              bindingId: 'nightly',
              cause: { kind: 'receipt', receiptId: 'r-x', sourceInstanceId: 'cron-nightly' },
            },
          }),
          listedRun('run-next', 'review', null, {
            start_origin: {
              bindingId: 'after-plan',
              cause: { kind: 'run_ended', runId: '1a2b3c4d-ffff', sourceInstanceId: 'after-plan' },
            },
          }),
        ]);

        const laneRows = keys.map((_, n) => rowOf(rows, `lane-r${String(n)}`));
        expect(new Set(laneRows.map(row => row.replace(/\(.*\)$/, ''))).size).toBe(9);
        for (const [n, row] of laneRows.entries()) {
          expect(row).toContain(keys[n] ?? '');
          // A trigger named like its binding is not repeated.
          expect(row).toContain('wiz-lane-research · binding wiz-lane-research  (');
        }
        expect(rowOf(rows, 'run-hand')).toContain('assist · "Fix the login redirect"');
        // A run with a message shows it, even when a binding started it.
        expect(rowOf(rows, 'run-both')).toContain('review · "Retry the flaky build"');
        expect(rowOf(rows, 'run-both')).not.toContain('binding');
        expect(rowOf(rows, 'run-noit')).toContain(
          'review · binding nightly · trigger cron-nightly'
        );
        expect(rowOf(rows, 'run-next')).toContain(
          'review · binding after-plan · after run 1a2b3c4d ended'
        );
      } finally {
        for (const n of keys.keys()) delete ITEMS[`lane-${String(n)}`];
      }
    });

    it('words every cause kind as the shared formatter does, which the console is served', async () => {
      const run = '1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d';
      const origins: RunStartOrigin[] = [
        { bindingId: 'b', cause: { kind: 'run_ended', runId: run, sourceInstanceId: 'b' } },
        { bindingId: 'b', cause: { kind: 'run_failed', runId: run, sourceInstanceId: 'b' } },
        { bindingId: 'b', cause: { kind: 'asks_settled', runId: run } },
        { bindingId: 'b', cause: { kind: 'run_fired', runId: run, node: null } },
        { bindingId: 'b', cause: { kind: 'run_fired', runId: run, node: 'plan.fire' } },
        { bindingId: 'b', cause: { kind: 'receipt', receiptId: 'r', sourceInstanceId: 'cron' } },
      ];
      const { rows } = await listing(
        origins.map((origin, n) =>
          listedRun(`run-${String(n)}`, 'review', null, { start_origin: origin })
        )
      );
      for (const [n, origin] of origins.entries())
        expect(rowOf(rows, `run-${String(n)}`)).toContain(`review · ${startOriginText(origin)}  (`);
    });

    it('names the item in --json as `item` only, dropping the joined item_key', async () => {
      // Dashboard rows carry the joined `item_key`; echoing it beside `item` would leave a
      // run named after its item read failed.
      await listing(
        [
          listedRun('run-fail', 'review', 'item-1', { item_key: LONG_KEY }),
          listedRun('run-good', 'review', 'item-2', { item_key: SHORT_KEY }),
          listedRun('run-none', 'assist', null, { item_key: null }),
        ],
        { json: true },
        ['item-1']
      );

      const runs = jsonRuns();
      expect(runs.map(run => run.item)).toEqual([
        undefined,
        { project: 'acme', key: SHORT_KEY },
        undefined,
      ]);
      for (const run of runs) expect(run).not.toHaveProperty('item_key');
    });

    it('names the item on --open rows, in text and in --json', async () => {
      const runs = [
        listedRun('run-open', 'review', 'item-2'),
        listedRun('run-none', 'assist', null),
      ];
      const { rows } = await listing(runs, { open: true });
      expect(rowOf(rows, 'run-open')).toContain(`${SHORT_KEY}  review`);
      expect(rowOf(rows, 'run-none')).not.toContain('#');

      await listing(runs, { open: true, json: true });
      expect(jsonRuns().map(run => run.item)).toEqual([
        { project: 'acme', key: SHORT_KEY },
        undefined,
      ]);
    });
  });

  it('passes --all (no codebase scope) plus --status/--limit through to listDashboardRuns', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    const findSpy = codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>;
    findSpy.mockClear();
    const listSpy = workflowDb.listDashboardRuns as ReturnType<typeof mock>;
    listSpy.mockClear();
    listSpy.mockResolvedValueOnce({ runs: [], total: 0, counts: EMPTY_COUNTS });

    await workflowRunsCommand(createTestWorkflowHost(), '/test/path', {
      all: true,
      status: 'running',
      limit: 5,
    });

    // --all skips the codebase lookup entirely
    expect(findSpy).not.toHaveBeenCalled();
    const arg = listSpy.mock.calls[0][0] as { codebaseId?: string; status?: string; limit: number };
    expect(arg.codebaseId).toBeUndefined();
    expect(arg.status).toBe('running');
    expect(arg.limit).toBe(5);
  });

  it('throws on an invalid --status', async () => {
    await expect(
      workflowRunsCommand(createTestWorkflowHost(), '/test/path', { status: 'bogus' })
    ).rejects.toThrow(/Invalid --status 'bogus'/);
  });

  describe('--json --verbose', () => {
    const graph = { terminal_graph: { node_ids: ['plan', 'approve', 'ship'] } };
    const listed = {
      runs: [
        {
          id: 'run-gate',
          workflow_name: 'ship',
          status: 'paused',
          metadata: { ...graph, approval: { nodeId: 'approve', message: 'Ship it?' } },
          completed_at: null,
          active_nodes: [],
          queued_nodes: [],
          started_at: '2026-09-27T10:00:00.000Z',
        },
        {
          id: 'run-wait',
          workflow_name: 'ship',
          status: 'paused',
          metadata: {
            wait: {
              owner: 'node',
              nodeId: 'plan',
              kind: 'attention',
              waitingSince: '2026-09-27T09:00:01.000Z',
              message: 'Check the plan',
              pauseId: 'p1',
            },
          },
          completed_at: null,
          active_nodes: [],
          queued_nodes: [],
          started_at: '2026-09-27T09:00:00.000Z',
        },
      ],
      total: 2,
      counts: { ...EMPTY_COUNTS, all: 2, paused: 2 },
    };
    const planCompleted = {
      id: 'e1',
      workflow_run_id: 'run-gate',
      event_type: 'node_completed',
      step_name: 'plan',
      step_index: 0,
      data: {},
      created_at: '2026-09-27T10:00:01.000Z',
    };

    async function listOnce(): Promise<
      Mock<(ids: readonly string[], types: readonly string[]) => Promise<unknown>>
    > {
      const workflowDb = await import('@archon/core/db/workflows');
      const eventsDb = await import('@archon/core/db/workflow-events');
      (workflowDb.listDashboardRuns as ReturnType<typeof mock>).mockResolvedValueOnce(
        structuredClone(listed)
      );
      const eventsSpy = eventsDb.listEventsForRuns as unknown as Mock<
        (ids: readonly string[], types: readonly string[]) => Promise<unknown>
      >;
      eventsSpy.mockClear();
      return eventsSpy;
    }

    it('lists every declared node in order, unreached ones pending, from one events query', async () => {
      const eventsSpy = await listOnce();
      eventsSpy.mockResolvedValueOnce(
        new Map([
          ['run-gate', [planCompleted]],
          ['run-wait', []],
        ])
      );

      await workflowRunsCommand(createTestWorkflowHost(), '/test/path', {
        json: true,
        verbose: true,
      });

      expect(eventsSpy).toHaveBeenCalledTimes(1);
      expect(eventsSpy).toHaveBeenCalledWith(['run-gate', 'run-wait'], NODE_SUMMARY_EVENT_TYPES);
      const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
        runs: Array<{ id: string; nodes: Array<{ nodeId: string; state: string }> }>;
        total: number;
      };
      expect(parsed.total).toBe(2);
      expect(parsed.runs[0]?.nodes.map(node => [node.nodeId, node.state])).toEqual([
        ['plan', 'completed'],
        ['approve', 'pending'],
        ['ship', 'pending'],
      ]);
      // No terminal_graph recorded: only what the events reached, no seeding.
      expect(parsed.runs[1]?.nodes).toEqual([]);
    });

    it("carries each run's attention: an old gate needs the operator, an attention wait its answer", async () => {
      const eventsSpy = await listOnce();
      eventsSpy.mockResolvedValueOnce(new Map());

      await workflowRunsCommand(createTestWorkflowHost(), '/test/path', {
        json: true,
        verbose: true,
      });

      const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
        runs: Array<{ attention: Record<string, unknown> | null }>;
      };
      expect(parsed.runs[0]?.attention).toEqual({
        kind: 'unreadable',
        runId: 'run-gate',
        reason: 'removed_approval_gate',
        detail: expect.any(String),
      });
      expect(parsed.runs[1]?.attention).toEqual({
        kind: 'attention',
        runId: 'run-wait',
        nodeId: 'plan',
        occurrence: 'p1',
        ref: 'run-wait:p1',
        message: 'Check the plan',
        form: 'message',
        options: [],
      });
    });

    it('fails rather than emit runs without nodes when the events query fails', async () => {
      const eventsSpy = await listOnce();
      eventsSpy.mockRejectedValueOnce(new Error('database is locked'));

      await expect(
        workflowRunsCommand(createTestWorkflowHost(), '/test/path', { json: true, verbose: true })
      ).rejects.toThrow('database is locked');
      expect(stdoutSpy).not.toHaveBeenCalled();
    });

    it('fails the --open inbox the same way when the events query fails', async () => {
      const workflowDb = await import('@archon/core/db/workflows');
      const eventsDb = await import('@archon/core/db/workflow-events');
      (workflowDb.findOpenWorkRuns as ReturnType<typeof mock>).mockResolvedValueOnce([
        {
          id: 'run-open',
          status: 'failed',
          metadata: {},
          completed_at: null,
          item_id: null,
          parent_run_id: null,
        },
      ]);
      (eventsDb.listEventsForRuns as ReturnType<typeof mock>).mockRejectedValueOnce(
        new Error('database is locked')
      );

      await expect(
        workflowRunsCommand(createTestWorkflowHost(), '/test/path', {
          json: true,
          verbose: true,
          open: true,
        })
      ).rejects.toThrow('database is locked');
      expect(stdoutSpy).not.toHaveBeenCalled();
    });

    it('leaves --json without --verbose byte-identical and reads no events', async () => {
      const eventsSpy = await listOnce();

      await workflowRunsCommand(createTestWorkflowHost(), '/test/path', { json: true });

      expect(eventsSpy).not.toHaveBeenCalled();
      expect(firstJsonPayload(stdoutSpy).trimEnd()).toBe(
        JSON.stringify({ ...listed, scopeFallback: true }, null, 2)
      );
    });
  });

  it('reports a run-listing failure as the raw error in --json and a prefixed error otherwise', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const listSpy = workflowDb.listDashboardRuns as ReturnType<typeof mock>;
    listSpy.mockRejectedValueOnce(new Error('db down'));
    listSpy.mockRejectedValueOnce(new Error('db down'));

    const exitCode = await workflowRunsCommand(createTestWorkflowHost(), '/test/path', {
      all: true,
      json: true,
    });
    expect(exitCode).toBe(1);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({ ok: false, error: 'db down' });

    await expect(
      workflowRunsCommand(createTestWorkflowHost(), '/test/path', { all: true })
    ).rejects.toThrow('Failed to list workflow runs: db down');
  });

  it('emits {ok:false} JSON (never throws) on an invalid --status in --json mode', async () => {
    const exitCode = await workflowRunsCommand(createTestWorkflowHost(), '/test/path', {
      status: 'bogus',
      json: true,
    });

    expect(exitCode).toBe(1);
    const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
      ok: boolean;
      error: string;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("Invalid --status 'bogus'");
  });
});

it('shows loop exclusions on attempts, runs and model summaries without inventing a rate', () => {
  const report = runThroughput('one', [
    {
      workflow_run_id: 'one',
      step_name: 'implement',
      event_type: 'node_completed',
      data: {
        type: 'loop',
        provider: 'codex',
        model: 'large',
        duration_ms: 300000,
        tokens: { input: 1, output: 10000 },
      },
    },
  ]);
  const output = spyOn(console, 'log').mockImplementation(() => {});
  try {
    printRunThroughput(report);
    printListedRunThroughput('one', [{ id: 'one', throughput: report }]);
    printModelThroughput(throughputAcrossRuns([report]));
    const text = output.mock.calls.map(call => String(call[0])).join('\n');
    expect(text).toContain('Run: unavailable; 1 loop nodes not measured');
    expect(text).toContain('one effective throughput: unavailable; 1 loop nodes not measured');
    expect(text).toContain('codex/large: unavailable; 1 loop nodes not measured');
    expect(text).toContain('unavailable (loop duration may include approval pauses)');
    expect(text).not.toContain('0.00 tok/s');
    expect(text).not.toContain('without token data');
  } finally {
    output.mockRestore();
  }
});

describe('workflow result', () => {
  it('is refused when the run --project-of names is in no project', async () => {
    const run = { id: 'reader', codebase_id: null, output_root: null };
    const host = { deps: { store: { getWorkflowRun: async () => run } } };
    await expect(
      workflowResultCommand(
        host as unknown as Parameters<typeof workflowResultCommand>[0],
        'read',
        'reader',
        true
      )
    ).rejects.toMatchObject({
      refusal: {
        code: 'no_project',
        message: 'reader: the run --project-of names belongs to no project',
      },
      print: { beside: { runId: 'read' } },
    });
  });
});
