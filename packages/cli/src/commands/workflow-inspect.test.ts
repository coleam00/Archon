import { throughputEvents } from '../test-support/throughput-fixtures';
import { usageEvents } from '../test-support/usage-fixtures';
import { runUsageReportSchema } from '@archon/workflows/schemas/run-usage-report';
import {
  mockCanonicalPath,
  mockListDashboardRuns,
  statusRuns,
  spyOnJsonStdout,
  firstJsonPayload,
  captureError,
  createTestWorkflowHost,
} from '../test-support/workflow-command-harness';
import { PROVIDER_EVENT_ROW_TYPES } from '@archon/workflows/store';
import {
  finishNodeExecution,
  newNodeInvocation,
  startNodeExecution,
} from '@archon/workflows/node-execution';
import {
  serializeDeferredNodeUsage,
  serializeNodeStateRecord,
} from '@archon/workflows/node-record-serialization';
import { serializeRunUsage } from '@archon/workflows/schemas/run-usage';
import { describe, it, expect, beforeEach, afterEach, spyOn, mock, setSystemTime } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUN_ARTIFACTS_ENGINE_SUBDIR } from '@archon/paths';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';
import { EngineTablesLostError } from '@archon/core/db/postgres-tables';
import type { WorkflowEventRow } from '@archon/core/schemas/workflow-event';
import { answered } from '../test-support/answered';
import { QUEUED_START, queueStart } from '../test-support/queued-start-fixture';
import { type QueuedStart, queuedStartLines } from './queued-start-text';
import { workflowGetCommand, workflowStatusCommand } from './workflow-query';
import { buildNodeSummaries, formatFanOutOutcome } from './workflow-node-summaries';
import type { TerminalRecord } from '@archon/workflows/schemas/terminal-record';
import { fanOutOutcome, type FanOutSlot } from '@archon/workflows/schemas/fan-out-outcome';
import { EXECUTION_OWNER_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { mockWorkflowRun } from '@archon/core/test/mocks/workflow-run';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { rowNeeds } from '@archon/workflows/run-needs';
import { runNeedLines } from '@archon/workflows/run-needs-text';
import { CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';
import { RUN_ATTENTION_CASES } from '@archon/workflows/test-utils';

/** A running row whose stored execution owner is `owner`; the uid is this user's when known. */
function recordedOwnerRun(id: string, owner: { host: string; pid: number }) {
  const uid = process.getuid?.();
  return {
    id,
    workflow_name: 'owned',
    status: 'running' as const,
    started_at: new Date(),
    active_nodes: [],
    queued_nodes: [],
    metadata: {
      [EXECUTION_OWNER_METADATA_KEY]: { ...owner, ...(uid === undefined ? {} : { uid }) },
    },
  };
}

/** Queues the next `getWorkflowRun` answer: the shared run fixture with `fields` over it. */
async function queueRun(fields: Partial<WorkflowRun>): Promise<void> {
  const workflowDb = await import('@archon/core/db/workflows');
  (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
    ...mockWorkflowRun,
    codebase_id: null,
    ...fields,
  });
}

const trackStoreRoot = trackTempRoots();
const VERBOSE_EVENTS_FIXTURE: WorkflowEventRow[] = [
  {
    id: 'event-without-node',
    workflow_run_id: 'run-verbose-json',
    event_type: 'tool_completed',
    step_name: 'ignored-tool',
    step_index: null,
    data: {},
    created_at: '2026-08-03T10:00:00.000Z',
  },
  {
    id: 'zeta-started',
    workflow_run_id: 'run-verbose-json',
    event_type: 'node_started',
    step_name: 'zeta',
    step_index: 0,
    data: {},
    created_at: '2026-08-03T10:00:01.000Z',
  },
  {
    id: 'alpha-started',
    workflow_run_id: 'run-verbose-json',
    event_type: 'node_started',
    step_name: 'alpha',
    step_index: 1,
    data: {},
    created_at: '2026-08-03T10:00:02.000Z',
  },
  {
    id: 'middle-skipped',
    workflow_run_id: 'run-verbose-json',
    event_type: 'node_skipped_prior_success',
    step_name: 'middle',
    step_index: 2,
    data: {},
    created_at: '2026-08-03T10:00:03.000Z',
  },
  {
    id: 'zeta-completed',
    workflow_run_id: 'run-verbose-json',
    event_type: 'node_completed',
    step_name: 'zeta',
    step_index: 0,
    data: { node_output: 'x'.repeat(200) },
    created_at: '2026-08-03T10:00:04.000Z',
  },
  {
    id: 'alpha-failed',
    workflow_run_id: 'run-verbose-json',
    event_type: 'node_failed',
    step_name: 'alpha',
    step_index: 1,
    data: {},
    created_at: '2026-08-03T10:00:07.000Z',
  },
  {
    id: 'beta-started',
    workflow_run_id: 'run-verbose-json',
    event_type: 'node_started',
    step_name: 'beta',
    step_index: 3,
    data: {},
    created_at: '2026-08-03T10:00:08.000Z',
  },
  {
    id: 'orphan-completed',
    workflow_run_id: 'run-verbose-json',
    event_type: 'node_completed',
    step_name: 'orphan',
    step_index: 4,
    data: { node_output: 'y'.repeat(5_000), node_output_truncated: true },
    created_at: '2026-08-03T10:00:09.000Z',
  },
  {
    id: 'plain-skipped',
    workflow_run_id: 'run-verbose-json',
    event_type: 'node_skipped',
    step_name: 'skip-plain',
    step_index: 5,
    data: {},
    created_at: '2026-08-03T10:00:10.000Z',
  },
];

const EXPECTED_VERBOSE_NODES = JSON.parse(
  JSON.stringify(buildNodeSummaries(VERBOSE_EVENTS_FIXTURE))
) as Array<Record<string, unknown>>;

describe('workflowStatusCommand', () => {
  let consoleSpy: ReturnType<typeof spyOn>;
  let stdoutSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    stdoutSpy = spyOnJsonStdout();
    mockListDashboardRuns.mockClear();
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    stdoutSpy.mockRestore();
  });

  it.each([false, true])('shows tool attention without verbose mode (json=%s)', async json => {
    const engineMessage = (count: number): WorkflowEventRow => ({
      id: `stall-${String(count)}`,
      workflow_run_id: 'live',
      event_type: 'stall_message',
      step_name: 'implement',
      step_index: null,
      data: {
        sent: true,
        sender: 'engine',
        provider: 'codex',
        count,
        limit: 2,
        open: [],
        text: 'check-in',
      },
      created_at: new Date().toISOString(),
    });
    const host = createTestWorkflowHost();
    host.deps.store.listEventsForRuns = async () =>
      new Map([
        [
          'live',
          [
            engineMessage(1),
            engineMessage(2),
            { ...engineMessage(2), id: 'stall-done', step_name: 'completed-build' },
          ],
        ],
      ]);
    mockListDashboardRuns.mockResolvedValueOnce(
      statusRuns([
        {
          id: 'live',
          workflow_name: 'implement',
          working_path: '/repo',
          status: 'running',
          started_at: new Date(),
          active_nodes: ['implement'],
          queued_nodes: [],
          metadata: {
            tool_call_attention: [
              {
                streamId: 's',
                nodeId: 'implement',
                provider: 'codex',
                toolCallId: 'tool',
                name: 'bash',
                title: 'bun test',
                startedAt: '2026-10-01T00:00:00.000Z',
                lastProgressAt: '2026-10-01T00:00:00.000Z',
                raisedAt: '2026-10-01T00:30:00.000Z',
                thresholdMs: 1800000,
              },
            ],
          },
        },
      ])
    );
    await workflowStatusCommand(host, '/repo', { json, all: true });
    if (json)
      expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
        runs: [{ attention: { kind: 'stalled_tool_calls', status: 'running' } }],
      });
    else {
      const printed = consoleSpy.mock.calls.flat().join(' ');
      expect(printed).toContain('Tool calls need attention; work remains running.');
      expect(printed).toContain('bun test');
      expect(printed).toContain('archon workflow end-turn --run live');
      expect(printed).toContain(
        'Engine: [implement] engine sent the stalled session a message (2 of 2)'
      );
      expect(printed).not.toContain('(1 of 2)');
      expect(printed).not.toContain('completed-build');
      expect(printed).not.toContain('resume');
    }
  });

  it.each([false, true])('shows a usage-limit wait with its reset time (json=%s)', async json => {
    mockListDashboardRuns.mockResolvedValueOnce(
      statusRuns([
        {
          id: 'limited',
          workflow_name: 'implement',
          working_path: '/repo',
          status: 'paused',
          started_at: new Date(),
          active_nodes: [],
          queued_nodes: [],
          metadata: {
            wait: {
              owner: 'node',
              nodeId: 'implement',
              kind: 'quota',
              pauseId: 'limit-1',
              waitingSince: '2026-10-15T09:00:00.000Z',
              resumeAt: '2026-10-15T14:00:00.000Z',
            },
          },
        },
      ])
    );
    await workflowStatusCommand(createTestWorkflowHost(), '/repo', { json, all: true });
    if (json)
      expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
        runs: [
          {
            attention: {
              kind: 'usage_limit',
              nodeId: 'implement',
              resumeAt: '2026-10-15T14:00:00.000Z',
            },
          },
        ],
      });
    else
      expect(consoleSpy).toHaveBeenCalledWith(
        "  Waiting out a provider usage or rate limit at 'implement'; tries again by itself at 2026-10-15T14:00:00.000Z"
      );
  });

  it.each([false, true])('shows the ref of an event wait (json=%s)', async json => {
    const id = '0a63be1c-4c53-44d3-9126-e6db59d126fd';
    mockListDashboardRuns.mockResolvedValueOnce(
      statusRuns([
        {
          id,
          workflow_name: 'validate',
          working_path: '/repo',
          status: 'paused',
          started_at: new Date(),
          active_nodes: [],
          queued_nodes: [],
          metadata: {
            wait: {
              owner: 'node',
              nodeId: 'checks',
              kind: 'event',
              event: 'checks.complete',
              pauseId: 'checks-1',
              waitingSince: '2026-10-15T09:00:00.000Z',
              resumeAt: '2026-10-15T14:00:00.000Z',
            },
          },
        },
      ])
    );
    await workflowStatusCommand(createTestWorkflowHost(), '/repo', { json, all: true });
    if (json)
      expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
        runs: [{ event_wait_ref: `${id}:checks-1` }],
      });
    else
      expect(consoleSpy.mock.calls.flat().join('\n')).toContain(
        `archon workflow signal --ref ${id}:checks-1`
      );
  });

  it.each(RUN_ATTENTION_CASES)('shows the shared attention lines for %s', async (_, fields) => {
    const run = {
      ...mockWorkflowRun,
      id: 'run-att',
      codebase_id: null,
      workflow_name: 'implement',
      working_path: '/repo',
      started_at: new Date(),
      active_nodes: [],
      queued_nodes: [],
      ...fields,
    };
    mockListDashboardRuns.mockResolvedValueOnce(statusRuns([run]));
    await workflowStatusCommand(createTestWorkflowHost(), '/repo', { all: true });
    const printed = consoleSpy.mock.calls.flat().join('\n');
    const lines = runNeedLines(CLI_WORKFLOW_SURFACE, run, rowNeeds(run), {
      subRuns: 'when_quiet',
    });
    expect(lines.length).toBeGreaterThan(0);
    // Stall durations move with the clock; compare the call line up to them.
    for (const line of lines) expect(printed).toContain(`  ${line.replace(/ \(running .*$/u, '')}`);
  });

  it('scopes a Windows-spelled checkout to its canonical registration', async () => {
    const codebaseDb = await import('@archon/core/db/codebases');
    const gitSpelling = 'C:/workspace/project-a';
    const canonical = 'C:\\workspace\\project-a';
    const findExact = codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>;
    findExact.mockClear();
    findExact.mockImplementation(async (path: string) =>
      path === canonical
        ? {
            id: 'cb-project-a',
            name: 'owner/project-a',
            default_cwd: canonical,
            storage_key: null,
          }
        : null
    );
    mockCanonicalPath.mockImplementation(async (path: string) =>
      path === gitSpelling ? canonical : path
    );
    mockListDashboardRuns.mockResolvedValueOnce(statusRuns([]));
    try {
      await workflowStatusCommand(createTestWorkflowHost(), gitSpelling, { json: true });
      expect(findExact).toHaveBeenCalledWith(canonical);
      expect(findExact).not.toHaveBeenCalledWith(gitSpelling);
      expect(mockListDashboardRuns).toHaveBeenCalledWith(
        expect.objectContaining({ codebaseId: 'cb-project-a' })
      );
      expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({ scopeFallback: false });
    } finally {
      findExact.mockReset().mockResolvedValue(null);
      mockCanonicalPath.mockReset().mockImplementation(async (path: string) => path);
    }
  });

  it('scopes a linked worktree to its registered primary checkout', async () => {
    const git = await import('@archon/git');
    const codebaseDb = await import('@archon/core/db/codebases');
    (git.getCanonicalRepoPath as ReturnType<typeof mock>).mockResolvedValueOnce(
      '/workspace/project-a'
    );
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 'cb-project-a',
        name: 'owner/project-a',
        default_cwd: '/workspace/project-a',
        storage_key: null,
        kind: 'repo',
      });
    mockListDashboardRuns.mockResolvedValueOnce(statusRuns([]));

    await workflowStatusCommand(createTestWorkflowHost(), '/workspace/project-a-worktree', {
      json: true,
    });

    expect(git.getCanonicalRepoPath).toHaveBeenCalledWith('/workspace/project-a-worktree');
    expect(codebaseDb.findCodebaseByDefaultCwd).toHaveBeenCalledWith('/workspace/project-a');
    expect(mockListDashboardRuns).toHaveBeenCalledWith(
      expect.objectContaining({ codebaseId: 'cb-project-a' })
    );
    const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as { scopeFallback: boolean };
    expect(parsed.scopeFallback).toBe(false);
  });

  it('fails instead of returning install-wide runs when project lookup fails', async () => {
    const codebaseDb = await import('@archon/core/db/codebases');
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockRejectedValueOnce(
      new Error('lookup unavailable')
    );

    const error = await captureError(
      workflowStatusCommand(createTestWorkflowHost(), '/workspace/project-a', { json: true })
    );

    expect(error.message).toBe('Failed to resolve workflow status project: lookup unavailable');
    expect(mockListDashboardRuns).not.toHaveBeenCalled();
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it('leaves provider events out of verbose node summaries, which never read them', async () => {
    const workflowEventsDb = await import('@archon/core/db/workflow-events');
    mockListDashboardRuns.mockResolvedValueOnce(
      statusRuns([
        {
          id: 'run-summary',
          workflow_name: 'implement',
          working_path: '/workspace/project-a',
          status: 'running',
          started_at: new Date(),
          active_nodes: [],
          queued_nodes: [],
        },
      ])
    );
    const eventsSpy = workflowEventsDb.listWorkflowEvents as ReturnType<typeof mock>;
    eventsSpy.mockClear();
    eventsSpy.mockResolvedValueOnce([]);

    await workflowStatusCommand(createTestWorkflowHost(), '/workspace/project-a', {
      json: true,
      verbose: true,
    });

    expect(eventsSpy).toHaveBeenCalledWith('run-summary', {
      excludeEventTypes: PROVIDER_EVENT_ROW_TYPES,
    });
  });

  it('fetches verbose raw events only for runs selected by the project scope', async () => {
    const workflowEventsDb = await import('@archon/core/db/workflow-events');
    const codebaseDb = await import('@archon/core/db/codebases');
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'cb-project-a',
      name: 'owner/project-a',
      default_cwd: '/workspace/project-a',
      storage_key: null,
    });
    mockListDashboardRuns.mockResolvedValueOnce(
      statusRuns([
        {
          id: 'run-project-a',
          workflow_name: 'implement',
          working_path: '/workspace/project-a-worktree',
          status: 'running',
          started_at: new Date(),
          active_nodes: [],
          queued_nodes: [],
        },
      ])
    );
    const eventsSpy = workflowEventsDb.listWorkflowEvents as ReturnType<typeof mock>;
    eventsSpy.mockClear();
    eventsSpy.mockResolvedValueOnce([]);

    await workflowStatusCommand(createTestWorkflowHost(), '/workspace/project-a', {
      json: true,
      verbose: true,
      rawEvents: true,
    });

    expect(mockListDashboardRuns).toHaveBeenCalledWith(
      expect.objectContaining({ codebaseId: 'cb-project-a' })
    );
    expect(eventsSpy).toHaveBeenCalledTimes(1);
    expect(eventsSpy).toHaveBeenCalledWith('run-project-a');
    const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
      scopeFallback: boolean;
      runs: Array<{ id: string; events: unknown[] }>;
    };
    expect(parsed.scopeFallback).toBe(false);
    expect(parsed.runs).toEqual([expect.objectContaining({ id: 'run-project-a', events: [] })]);
  });

  it('names the item an active run is on, right after its name', async () => {
    mockListDashboardRuns.mockResolvedValueOnce(
      statusRuns([
        {
          id: 'run-item',
          workflow_name: 'implement',
          working_path: '/path/to/worktree',
          status: 'running',
          started_at: new Date(),
          active_nodes: [],
          queued_nodes: [],
          item_key: 'acme/web#7',
        },
      ])
    );

    await workflowStatusCommand(createTestWorkflowHost(), '/test/path', { all: true });

    const lines = consoleSpy.mock.calls.map((call: unknown[]) => String(call[0]));
    const name = lines.findIndex((line: string) => /^\s*Name:\s+implement$/.test(line));
    expect(name).toBeGreaterThanOrEqual(0);
    expect(lines[name + 1]).toMatch(/^\s*Item:\s+acme\/web#7$/);
  });

  it('carries what this process sees of each owner, and never lists unknown as lost', async () => {
    mockListDashboardRuns.mockResolvedValueOnce(
      statusRuns([
        // A run with no recorded owner: unknown, which is not "gone".
        { id: 'run-no-owner', workflow_name: 'a', status: 'running', started_at: new Date() },
        // Recorded on another host: unknown there too, never unreachable here.
        recordedOwnerRun('run-other-host', { host: 'not-this-host', pid: 424242 }),
      ])
    );

    await workflowStatusCommand(createTestWorkflowHost(), '/test/path', {
      all: true,
      json: true,
    });
    const listed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
      runs: { id: string; owner: string | null }[];
      ownerFilter: string | null;
    };
    expect(listed.runs.map(run => [run.id, run.owner])).toEqual([
      ['run-no-owner', 'unknown'],
      ['run-other-host', 'unknown'],
    ]);
    expect(listed.ownerFilter).toBeNull();

    mockListDashboardRuns.mockResolvedValueOnce(
      statusRuns([
        { id: 'run-no-owner', workflow_name: 'a', status: 'running', started_at: new Date() },
      ])
    );
    await workflowStatusCommand(createTestWorkflowHost(), '/test/path', {
      all: true,
      lost: true,
    });
    const printed = consoleSpy.mock.calls.flat().join(' ');
    expect(printed).toContain('No active run has an unreachable owner.');
  });

  it('--lost keeps only runs reported unreachable, and names the moves', async () => {
    // The owner check re-reads the row once an attach fails, so the store must know the run.
    const orphan = recordedOwnerRun('run-orphan', { host: hostname(), pid: 424242 });
    const live = {
      id: 'run-live',
      workflow_name: 'b',
      status: 'running',
      started_at: new Date(),
      active_nodes: [],
      queued_nodes: [],
    };
    const host = createTestWorkflowHost();
    host.deps.store.getWorkflowRun = async id =>
      id === orphan.id ? { ...mockWorkflowRun, ...orphan } : null;
    mockListDashboardRuns.mockResolvedValueOnce(statusRuns([orphan, live]));

    await workflowStatusCommand(host, '/test/path', { all: true, lost: true });
    const printed = consoleSpy.mock.calls.flat().join('\n');
    // A recovery read is only honest if it checks every active run: it pages from offset 0.
    expect(mockListDashboardRuns).toHaveBeenNthCalledWith(1, {
      status: ['running', 'paused'],
      limit: 50,
      offset: 0,
    });
    expect(printed).toContain('run-orphan');
    expect(printed).toContain('Owner:  unreachable');
    expect(printed).toContain('continue it: archon workflow resume --run run-orphan');
    expect(printed).toContain('end it: archon workflow abandon --run run-orphan');
    expect(printed).not.toContain('run-live');
    // The read moved nothing: the row is exactly as the store gave it.
    expect((await host.deps.store.getWorkflowRun('run-orphan'))?.status).toBe('running');
  });

  it('names only abandon for a lost run asked to stop, and for the lost sub-run of a paused parent', async () => {
    const gone = { host: hostname(), pid: 424242 };
    const at = '2026-12-01T10:00:00.000Z';
    const lostRun = (id: string, metadata: Record<string, unknown> = {}) => {
      const run = recordedOwnerRun(id, gone);
      return { ...run, metadata: { ...run.metadata, ...metadata } };
    };
    const stopped = lostRun('run-stopped', { stop_requested: { at, by: null } });
    const parentOf = (childId: string) => ({
      ...lostRun(`parent-of-${childId}`, {
        wait: {
          owner: 'node',
          nodeId: 'sub',
          kind: 'children',
          pauseId: 'sub-1',
          waitingSince: at,
          childRunIds: [childId],
        },
      }),
      status: 'paused' as const,
    });
    const listed = [stopped, parentOf('child-stopped'), parentOf('child-pending')];
    const rows = [
      ...listed,
      {
        ...lostRun('child-stopped', { stop_requested: { at, by: null } }),
        parent_run_id: 'parent-of-child-stopped',
      },
      {
        ...lostRun('child-pending'),
        status: 'pending' as const,
        parent_run_id: 'parent-of-child-pending',
      },
    ];
    const host = createTestWorkflowHost();
    host.deps.store.getWorkflowRun = async id => {
      const row = rows.find(run => run.id === id);
      return row === undefined ? null : { ...mockWorkflowRun, ...row };
    };
    mockListDashboardRuns.mockResolvedValueOnce(statusRuns(listed));

    await workflowStatusCommand(host, '/test/path', { all: true });
    const printed = consoleSpy.mock.calls.flat().join('\n');
    expect(printed).toContain(`Status: running, stopping since ${at}`);
    expect(printed).toContain('archon workflow abandon --run run-stopped');
    expect(printed).toContain(
      'Owner:  unreachable — waits on its sub-run child-stopped, which is running; end it'
    );
    expect(printed).toContain('archon workflow abandon --run child-stopped');
    expect(printed).toContain('archon workflow abandon --run child-pending');
    expect(printed).not.toContain('archon workflow resume');
    expect(printed).not.toContain('abandon --run parent-of');
  });

  it('shows no outcome for an active run, even one an older binary wrote early', async () => {
    mockListDashboardRuns.mockResolvedValueOnce(
      statusRuns([
        {
          id: 'run-paused',
          workflow_name: 'review',
          working_path: '/path/to/worktree',
          status: 'paused',
          outcome: 'succeeded',
          started_at: new Date(),
          active_nodes: ['parallel-a', 'parallel-b'],
          queued_nodes: [],
        },
      ])
    );

    await workflowStatusCommand(createTestWorkflowHost(), '/test/path', { all: true });

    expect(consoleSpy).toHaveBeenCalledWith('  Status: paused');
    expect(consoleSpy.mock.calls.flat().join('\n')).not.toContain('Authored outcome');
  });

  it('keeps parallel active nodes in non-verbose JSON', async () => {
    mockListDashboardRuns.mockResolvedValueOnce(
      statusRuns([
        {
          id: 'run-parallel',
          workflow_name: 'implement',
          working_path: '/path/to/worktree',
          status: 'running',
          started_at: new Date(),
          active_nodes: ['parallel-a', 'parallel-b'],
          queued_nodes: [],
        },
      ])
    );

    await workflowStatusCommand(createTestWorkflowHost(), '/test/path', { json: true, all: true });

    const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
      runs: Array<{ active_nodes: string[] }>;
    };
    expect(parsed.runs[0]?.active_nodes).toEqual(['parallel-a', 'parallel-b']);
  });

  it('shows node results, output and errors in verbose mode, and no Nodes block without events', async () => {
    const workflowEventsDb = await import('@archon/core/db/workflow-events');
    const listEvents = workflowEventsDb.listWorkflowEvents as ReturnType<typeof mock>;
    const activeRun = (id: string) => ({
      id,
      workflow_name: 'implement',
      working_path: '/path/to/worktree',
      status: 'running',
      started_at: new Date(Date.now() - 30 * 1000),
      active_nodes: [],
      queued_nodes: [],
    });
    const event = (
      event_type: WorkflowEventRow['event_type'],
      step_name: string,
      data: Record<string, unknown>,
      secondsAgo: number
    ): WorkflowEventRow => ({
      id: `${step_name}-${event_type}`,
      workflow_run_id: 'run-verbose',
      event_type,
      step_name,
      step_index: null,
      data,
      created_at: new Date(Date.now() - secondsAgo * 1000).toISOString(),
    });
    mockListDashboardRuns.mockResolvedValueOnce(statusRuns([activeRun('run-verbose')]));
    listEvents.mockResolvedValueOnce([
      event('node_started', 'plan', {}, 25),
      event('node_completed', 'plan', { node_output: 'Plan output here' }, 15),
      event('node_started', 'build', {}, 20),
      event('node_failed', 'build', { error: 'Compilation failed' }, 10),
    ]);

    await workflowStatusCommand(createTestWorkflowHost(), '/test/path', {
      verbose: true,
      all: true,
    });

    const calls: string[] = consoleSpy.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(calls.some(c => c.includes('Nodes:'))).toBe(true);
    expect(calls.some(c => c.includes('✓') && c.includes('plan'))).toBe(true);
    expect(calls.some(c => c.includes('Plan output here'))).toBe(true);
    expect(calls.some(c => c.includes('✗') && c.includes('build'))).toBe(true);
    expect(calls.some(c => c.includes('Compilation failed'))).toBe(true);

    consoleSpy.mockClear();
    mockListDashboardRuns.mockResolvedValueOnce(statusRuns([activeRun('run-empty')]));
    listEvents.mockResolvedValueOnce([]);
    await workflowStatusCommand(createTestWorkflowHost(), '/test/path', {
      verbose: true,
      all: true,
    });
    const empty: string[] = consoleSpy.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(empty.some(c => c.includes('Nodes:'))).toBe(false);
  });

  it('emits the shared ordered node summaries in verbose JSON by default', async () => {
    const workflowEventsDb = await import('@archon/core/db/workflow-events');

    mockListDashboardRuns.mockResolvedValueOnce(
      statusRuns([
        {
          id: 'run-verbose-json',
          workflow_name: 'implement',
          working_path: '/path/to/worktree',
          status: 'running',
          started_at: new Date(),
          active_nodes: ['beta'],
          queued_nodes: [],
        },
      ])
    );
    (workflowEventsDb.listWorkflowEvents as ReturnType<typeof mock>).mockResolvedValueOnce(
      VERBOSE_EVENTS_FIXTURE
    );

    await workflowStatusCommand(createTestWorkflowHost(), '/test/path', {
      json: true,
      verbose: true,
      all: true,
    });

    const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
      runs: Array<{ nodes: Array<Record<string, unknown>>; events?: unknown[] }>;
    };
    expect(parsed.runs[0]?.nodes).toEqual(EXPECTED_VERBOSE_NODES);
    expect(parsed.runs[0]?.events).toBeUndefined();
    expect(parsed.runs[0]?.nodes.map(node => node.nodeId)).toEqual([
      'zeta',
      'alpha',
      'middle',
      'beta',
      'orphan',
      'skip-plain',
    ]);

    const [zeta, alpha, middle, beta, orphan] = parsed.runs[0]?.nodes ?? [];
    expect(zeta).toMatchObject({
      state: 'completed',
      startedAt: '2026-08-03T10:00:01.000Z',
      durationMs: 3_000,
      outputPreview: 'x'.repeat(200),
    });
    expect(alpha).toMatchObject({
      state: 'failed',
      startedAt: '2026-08-03T10:00:02.000Z',
      durationMs: 5_000,
      error: 'Unknown error',
    });
    // A prior-success replay reports the success it describes, with no start
    // time to derive a duration from (#2973).
    expect(middle?.state).toBe('completed');
    expect(middle?.startedAt).toBeUndefined();
    expect(middle?.durationMs).toBeUndefined();
    expect(beta).toMatchObject({
      state: 'running',
      startedAt: '2026-08-03T10:00:08.000Z',
    });
    expect(beta?.durationMs).toBeUndefined();
    expect(orphan?.startedAt).toBeUndefined();
    expect(orphan?.durationMs).toBeUndefined();
    expect(orphan?.outputPreview).toBe(`${'y'.repeat(200)}...`);
    expect(String(orphan?.outputPreview)).not.toContain('…');
  });

  it('emits raw events in verbose JSON when events=true', async () => {
    const workflowEventsDb = await import('@archon/core/db/workflow-events');
    mockListDashboardRuns.mockResolvedValueOnce(
      statusRuns([
        {
          id: 'run-verbose-json',
          workflow_name: 'implement',
          working_path: '/path/to/worktree',
          status: 'running',
          started_at: new Date(),
          active_nodes: ['beta'],
          queued_nodes: [],
        },
      ])
    );
    (workflowEventsDb.listWorkflowEvents as ReturnType<typeof mock>).mockResolvedValueOnce(
      VERBOSE_EVENTS_FIXTURE
    );

    await workflowStatusCommand(createTestWorkflowHost(), '/test/path', {
      json: true,
      verbose: true,
      rawEvents: true,
      all: true,
    });

    const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
      runs: Array<{ events: WorkflowEventRow[]; nodes?: unknown[] }>;
    };
    expect(parsed.runs[0]?.events).toEqual(VERBOSE_EVENTS_FIXTURE);
    expect(parsed.runs[0]?.nodes).toBeUndefined();
  });

  it.each([false, true])(
    'fails verbose JSON when a later run event query fails (rawEvents=%s)',
    async rawEvents => {
      const workflowEventsDb = await import('@archon/core/db/workflow-events');
      mockListDashboardRuns.mockResolvedValueOnce(
        statusRuns([
          {
            id: 'run-available',
            workflow_name: 'implement',
            working_path: '/path/to/first-worktree',
            status: 'running',
            started_at: new Date(),
            active_nodes: ['alpha'],
            queued_nodes: [],
          },
          {
            id: 'run-unavailable',
            workflow_name: 'implement',
            working_path: '/path/to/worktree',
            status: 'running',
            started_at: new Date(),
            active_nodes: ['beta'],
            queued_nodes: [],
          },
        ])
      );
      (workflowEventsDb.listWorkflowEvents as ReturnType<typeof mock>)
        .mockResolvedValueOnce(VERBOSE_EVENTS_FIXTURE)
        .mockRejectedValueOnce(new Error('events unavailable'));

      await expect(
        workflowStatusCommand(createTestWorkflowHost(), '/test/path', {
          json: true,
          verbose: true,
          rawEvents,
          all: true,
        })
      ).rejects.toThrow('Failed to fetch workflow events');
      expect(stdoutSpy).not.toHaveBeenCalled();
    }
  );
});

describe('workflowGetCommand', () => {
  let consoleSpy: ReturnType<typeof spyOn>;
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
    ['default', false, false],
    ['verbose', true, false],
    ['raw events', true, true],
  ])('adds recorded coverage to JSON in the %s mode', async (_mode, verbose, rawEvents) => {
    const { createScratchWorkflowStore } = await import('../test-support/workflow-store');
    const store = await createScratchWorkflowStore(trackStoreRoot);
    const run = await store.createWorkflowRun({
      workflow_name: 'usage',
      user_message: '',
      metadata: { total_cost_usd: 0.5, total_tokens_in: 8, total_tokens_out: 4 },
    });
    await store.claimPendingWorkflowRun(run.id, '/tmp/usage-fixture');
    for (const event of usageEvents(run.id)) await store.persistWorkflowEvent(event);
    await store.completeWorkflowRun(run.id, { duration_ms: 1 });
    const host = createTestWorkflowHost();
    host.deps.store = store;
    stdoutSpy.mockClear();
    expect(await workflowGetCommand(host, run.id, true, verbose, undefined, rawEvents)).toBe(0);
    const body = JSON.parse(firstJsonPayload(stdoutSpy));
    if (rawEvents) expect(Array.isArray(body.events)).toBe(true);
    const usage = runUsageReportSchema.parse(body.usage);
    expect(usage.totals).toEqual({ usd: 0.5, inputTokens: 8, outputTokens: 4 });
    expect(usage.coverage.inputTokens).toEqual({
      state: 'complete',
      recordedNodes: 2,
      expectedNodes: 2,
      gaps: [],
    });
    expect(usage.coverage.usd).toEqual({
      state: 'complete',
      recordedNodes: 2,
      expectedNodes: 2,
      gaps: [],
    });
    expect(body.metadata.total_cost_usd).toBe(0.5);
    expect(body.terminal_record).toBeDefined();
    for (const marker of ['PRIVATE_PROMPT', 'PRIVATE_SESSION', 'PRIVATE_OUTPUT'])
      expect(JSON.stringify(body.usage)).not.toContain(marker);
  });

  it('shows what a paused run has spent so far, as not final', async () => {
    const { createScratchWorkflowStore } = await import('../test-support/workflow-store');
    const store = await createScratchWorkflowStore(trackStoreRoot);
    const run = await store.createWorkflowRun({ workflow_name: 'usage', user_message: '' });
    await store.claimPendingWorkflowRun(run.id, '/tmp/usage-fixture');
    const started = startNodeExecution({
      runId: run.id,
      path: 'refine',
      node: {
        id: 'refine',
        kind: 'loop',
        loop: { prompt: 'work', until_bash: 'true', max_iterations: 2, fresh_context: false },
      },
      invocation: newNodeInvocation(),
      provider: 'claude',
    });
    await store.persistWorkflowEvent(serializeNodeStateRecord(started));
    const suspended = finishNodeExecution(
      started,
      { status: 'suspended', point: 'wait' },
      { costUsd: 0.25, tokens: { input: 4, output: 2 } }
    );
    // An interrupted loop leaves its spend in this row, as the loop node writes it.
    await store.persistWorkflowEvent(serializeDeferredNodeUsage(suspended));
    await store.pauseWorkflowRunForWait(
      run.id,
      {
        owner: 'node',
        nodeId: 'refine',
        kind: 'attention',
        pauseId: 'refine-1',
        waitingSince: '2026-08-24T10:00:00.000Z',
        message: 'Review',
      },
      { kind: 'started', stepName: 'refine', nodeEvent: serializeNodeStateRecord(suspended) }
    );
    const host = createTestWorkflowHost();
    host.deps.store = store;

    expect(await workflowGetCommand(host, run.id, true)).toBe(0);
    const body = JSON.parse(firstJsonPayload(stdoutSpy));
    expect(body.status).toBe('paused');
    const usage = runUsageReportSchema.parse(body.usage);
    expect(usage.totals).toEqual({ usd: 0.25, inputTokens: 4, outputTokens: 2 });
    for (const metric of ['usd', 'inputTokens', 'outputTokens'] as const) {
      expect(usage.coverage[metric]).toEqual({
        state: 'partial',
        recordedNodes: 1,
        expectedNodes: 1,
        gaps: [{ reason: 'run_not_ended' }],
      });
    }
  });

  it('prints one usage line for a fully recorded run and a line per gap otherwise', async () => {
    const { createScratchWorkflowStore } = await import('../test-support/workflow-store');
    const store = await createScratchWorkflowStore(trackStoreRoot);
    for (const mixed of [false, true]) {
      const run = await store.createWorkflowRun({
        workflow_name: 'usage',
        user_message: '',
        metadata: { total_cost_usd: mixed ? 0.25 : 0.5, total_tokens_in: 8, total_tokens_out: 4 },
      });
      await store.claimPendingWorkflowRun(run.id, '/tmp/usage-fixture');
      for (const event of usageEvents(run.id, mixed)) await store.persistWorkflowEvent(event);
      await store.completeWorkflowRun(run.id, { duration_ms: 1 });
      const host = createTestWorkflowHost();
      host.deps.store = store;
      consoleSpy.mockClear();
      expect(await workflowGetCommand(host, run.id)).toBe(0);
      const usageLines = consoleSpy.mock.calls
        .map(([chunk]: readonly unknown[]) => String(chunk))
        .filter((line: string) => line.includes('Usage:') || /^    review:/.test(line));
      expect(usageLines).toEqual(
        mixed
          ? [
              '  Usage: cost $0.25 (partial; 1/2 AI nodes recorded), input tokens 8 (complete; 2/2 AI nodes recorded), output tokens 4 (complete; 2/2 AI nodes recorded).',
              '    review: cost not recorded (unsupported)',
            ]
          : ['  Usage: cost $0.5, input tokens 8, output tokens 4, recorded by all 2/2 AI nodes.']
      );
    }
  });

  it('treats a planned node that has not started as pending, not a usage gap', async () => {
    const { createScratchWorkflowStore } = await import('../test-support/workflow-store');
    const store = await createScratchWorkflowStore(trackStoreRoot);
    const run = await store.createWorkflowRun({
      workflow_name: 'bash-layers',
      user_message: '',
      metadata: { terminal_graph: { node_ids: ['layer-one', 'publish'] } },
    });
    await store.claimPendingWorkflowRun(run.id, '/tmp/usage-fixture');
    const started = startNodeExecution({
      runId: run.id,
      path: 'layer-one',
      node: { id: 'layer-one', kind: 'exec', runtime: 'sh', script: 'true' },
      invocation: newNodeInvocation(),
    });
    await store.persistWorkflowEvent(
      serializeNodeStateRecord(finishNodeExecution(started, { status: 'completed' }, {}))
    );
    const host = createTestWorkflowHost();
    host.deps.store = store;
    stdoutSpy.mockClear();
    expect(await workflowGetCommand(host, run.id, true)).toBe(0);
    const usage = runUsageReportSchema.parse(JSON.parse(firstJsonPayload(stdoutSpy)).usage);
    for (const metric of ['usd', 'inputTokens', 'outputTokens'] as const) {
      expect(usage.coverage[metric]).toEqual({
        state: 'unknown',
        recordedNodes: 0,
        expectedNodes: 0,
        gaps: [{ reason: 'run_not_ended' }],
      });
    }
  });

  it('prints no usage block for a persisted deterministic-only run', async () => {
    const { createScratchWorkflowStore } = await import('../test-support/workflow-store');
    const store = await createScratchWorkflowStore(trackStoreRoot);
    const run = await store.createWorkflowRun({
      workflow_name: 'bash-only',
      user_message: '',
    });
    await store.claimPendingWorkflowRun(run.id, '/tmp/usage-fixture');
    const started = startNodeExecution({
      runId: run.id,
      path: 'script',
      node: { id: 'script', kind: 'exec', runtime: 'sh', script: 'true' },
      invocation: newNodeInvocation(),
    });
    await store.persistWorkflowEvent(
      serializeNodeStateRecord(finishNodeExecution(started, { status: 'completed' }, {}))
    );
    await store.completeWorkflowRun(run.id, { duration_ms: 1 });
    const host = createTestWorkflowHost();
    host.deps.store = store;
    consoleSpy.mockClear();
    expect(await workflowGetCommand(host, run.id)).toBe(0);
    const text = consoleSpy.mock.calls
      .map(([chunk]: readonly unknown[]) => String(chunk))
      .join('\n');
    expect(text).not.toContain('Usage:');
  });

  it('shows a paused run asked to stop as stopping, without its question', async () => {
    const { createScratchWorkflowStore } = await import('../test-support/workflow-store');
    const store = await createScratchWorkflowStore(trackStoreRoot);
    const run = await store.createWorkflowRun({ workflow_name: 'gated', user_message: '' });
    await store.claimPendingWorkflowRun(run.id, '/tmp/usage-fixture');
    await store.pauseWorkflowRunForWait(
      run.id,
      {
        owner: 'node',
        nodeId: 'gate',
        kind: 'attention',
        form: 'approval',
        pauseId: 'gate-1',
        waitingSince: '2026-12-07T03:00:00.000Z',
        message: 'Ship it?',
      },
      { kind: 'started', stepName: 'gate' }
    );
    await store.requestRunStop(run.id, { at: '2026-12-07T04:00:00.000Z', by: null });
    const host = createTestWorkflowHost();
    host.deps.store = store;
    consoleSpy.mockClear();
    expect(await workflowGetCommand(host, run.id)).toBe(0);
    const text = consoleSpy.mock.calls
      .map(([chunk]: readonly unknown[]) => String(chunk))
      .join('\n');
    expect(text).toContain('paused, stopping since 2026-12-07T04:00:00.000Z');
    expect(text).not.toMatch(/Ship it\?|Wait:|Occurrence:|workflow answer/);
  });

  it('reports creation age and JSON creation time after an actual store resume', async () => {
    const { createScratchWorkflowStore } = await import('../test-support/workflow-store');
    const store = await createScratchWorkflowStore(trackStoreRoot);
    const creation = new Date(Date.now() - 4 * 3600_000);
    setSystemTime(creation);
    let run: Awaited<ReturnType<typeof store.createWorkflowRun>>;
    try {
      run = await store.createWorkflowRun({ workflow_name: 'age', user_message: '' });
    } finally {
      setSystemTime();
    }
    await store.failWorkflowRun(run.id, 'failed');
    await store.resumeWorkflowRun(run.id);
    const host = createTestWorkflowHost();
    host.deps.store = store;
    expect(await workflowGetCommand(host, run.id, false)).toBe(0);
    expect(consoleSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n')).toMatch(
      /Age:\s+4h/
    );
    expect(await workflowGetCommand(host, run.id, true)).toBe(0);
    expect(JSON.parse(firstJsonPayload(stdoutSpy)).started_at).toBe(creation.toISOString());
  });

  // An age that keeps growing after the end reads as a run still at work (#6667).
  it('reports when an ended run ended and how long it ran, not its age', async () => {
    const { createScratchWorkflowStore } = await import('../test-support/workflow-store');
    const store = await createScratchWorkflowStore(trackStoreRoot);
    const start = Date.now() - 4 * 3600_000;
    setSystemTime(new Date(start));
    let run: Awaited<ReturnType<typeof store.createWorkflowRun>>;
    try {
      run = await store.createWorkflowRun({ workflow_name: 'ended', user_message: '' });
      setSystemTime(new Date(start + 90_000));
      await store.failWorkflowRun(run.id, 'failed');
    } finally {
      setSystemTime();
    }
    const host = createTestWorkflowHost();
    host.deps.store = store;
    expect(await workflowGetCommand(host, run.id, false)).toBe(0);
    const text = consoleSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(text).toMatch(/Ended:\s+3h 58m ago \(ran 1m30s\)/);
    expect(text).not.toMatch(/Age:/);
  });

  it.each([
    [false, false, false],
    [true, true, true],
  ])(
    'shows effective throughput with json=%s verbose=%s events=%s',
    async (json, verbose, rawEvents) => {
      const eventsDb = await import('@archon/core/db/workflow-events');
      await queueRun({
        id: 'run-throughput',
        workflow_name: 'work',
        status: 'completed',
        metadata: {},
        started_at: new Date(),
      });
      (eventsDb.listWorkflowEvents as ReturnType<typeof mock>).mockResolvedValueOnce(
        throughputEvents('run-throughput')
      );
      expect(
        await workflowGetCommand(
          createTestWorkflowHost(),
          'run-throughput',
          json,
          verbose,
          undefined,
          rawEvents,
          true
        )
      ).toBe(0);
      if (json) {
        const result = JSON.parse(firstJsonPayload(stdoutSpy));
        expect(result.throughput.summary.effectiveTokensPerSecond).toBe(100);
        expect(result.throughput.summary.nodesWithoutTokenData).toBe(1);
        expect(
          result.throughput.nodes.map(
            (node: { effectiveTokensPerSecond: number | null }) => node.effectiveTokensPerSecond
          )
        ).toEqual([100, 100, null]);
        if (verbose) expect(rawEvents ? result.events : result.nodes).toHaveLength(4);
        expect(result.metadata).toEqual({});
      } else {
        const text = consoleSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
        expect(text).toContain('Run: 100.00 tok/s; 1 nodes without token data');
      }
    }
  );

  it('fails the throughput view with the run identity and malformed metadata diagnostic', async () => {
    const eventsDb = await import('@archon/core/db/workflow-events');
    await queueRun({
      id: 'run-invalid',
      workflow_name: 'work',
      status: 'running',
      metadata: {},
      started_at: new Date(),
    });
    const events = throughputEvents('run-invalid');
    delete events[0]!.data.invocation;
    (eventsDb.listWorkflowEvents as ReturnType<typeof mock>).mockResolvedValueOnce(events);
    expect(
      await workflowGetCommand(
        createTestWorkflowHost(),
        'run-invalid',
        true,
        false,
        undefined,
        false,
        true
      )
    ).toBe(1);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      ok: false,
      error: 'Cannot compute throughput for run run-invalid: Node execution metadata is incomplete',
    });
  });

  it.each([0, 20, 21])(
    'summarizes terminal artifact inventory with %s operator files without changing JSON',
    async fileCount => {
      const workflowDb = await import('@archon/core/db/workflows');
      const workflowEventsDb = await import('@archon/core/db/workflow-events');
      const operatorPaths = [
        `reports/${RUN_ARTIFACTS_ENGINE_SUBDIR}/report.md`,
        '.summary.md',
        ...Array.from({ length: 19 }, (_, index) => `report-${index}.md`),
      ].slice(0, fileCount);
      const internalPaths = [
        `${RUN_ARTIFACTS_ENGINE_SUBDIR}/typed-artifacts/internal.json`,
        `${RUN_ARTIFACTS_ENGINE_SUBDIR}/node-output-spills/output.txt`,
      ];
      const record: TerminalRecord = {
        run_id: 'run-terminal-artifacts',
        status: 'completed',
        outcome: null,
        error: null,
        first_failed_node: null,
        nodes: [],
        returns: { availability: 'unavailable', node_id: null, reason: 'not_declared' },
        artifacts: {
          root: null,
          files: [internalPaths[0], ...operatorPaths, internalPaths[1]].map(path => ({
            path,
            size: 42,
          })),
          limitations: [{ kind: 'unreadable', path: 'missing-report.md', code: 'EACCES' }],
        },
      };
      const run = {
        id: record.run_id,
        workflow_name: 'implement',
        status: record.status,
        started_at: new Date(),
        metadata: {},
        output_root: null,
        checkout_baseline: null,
        files_retired_at: null,
        codebase_id: null,
      };
      const events: WorkflowEventRow[] = [
        {
          id: 'terminal-event',
          workflow_run_id: record.run_id,
          event_type: 'workflow_completed',
          step_name: null,
          step_index: null,
          created_at: '2026-10-23T00:00:00.000Z',
          data: { terminal_record: record },
        },
      ];
      (workflowDb.getWorkflowRun as ReturnType<typeof mock>)
        .mockResolvedValueOnce(run)
        .mockResolvedValueOnce(run);
      (workflowEventsDb.listWorkflowEvents as ReturnType<typeof mock>)
        .mockResolvedValueOnce(events)
        .mockResolvedValueOnce(events);

      expect(await workflowGetCommand(createTestWorkflowHost(), record.run_id)).toBe(0);

      const lines: string[] = consoleSpy.mock.calls.map((call: unknown[]) => String(call[0]));
      expect(lines).toContain(`    Artifacts observed: ${fileCount + internalPaths.length}`);
      expect(lines).toContain('    Engine-internal artifact files (not listed): 2');
      expect(lines.filter(line => line.startsWith('      - '))).toEqual(
        operatorPaths.slice(0, 20).map(path => `      - ${path}`)
      );
      for (const path of internalPaths) expect(lines.join('\n')).not.toContain(path);
      expect(lines.includes('    Artifact list truncated at the display cap')).toBe(fileCount > 20);
      expect(lines).toContain('    Inventory limitation: unreadable EACCES (missing-report.md)');

      expect(await workflowGetCommand(createTestWorkflowHost(), record.run_id, true)).toBe(0);
      expect(JSON.parse(firstJsonPayload(stdoutSpy)).terminal_record).toEqual(record);
    }
  );

  it.each([
    ['quiet', 60, false],
    ['seen lately', 1, true],
  ])(
    'names every sub-run a parent waits for, with one on another host %s',
    async (_case, minutes, promises) => {
      const workflowDb = await import('@archon/core/db/workflows');
      const parentId = '11111111-0000-4000-8000-000000000001';
      const local = '11111111-0000-4000-8000-000000000002';
      const remote = '11111111-0000-4000-8000-000000000003';
      const subRun = (id: string, host: string): WorkflowRun => ({
        ...mockWorkflowRun,
        id,
        status: 'running',
        parent_run_id: parentId,
        started_at: new Date(Date.now() - 120 * 60_000),
        owner_seen_at: new Date(Date.now() - minutes * 60_000),
        metadata: { [EXECUTION_OWNER_METADATA_KEY]: { host, pid: 7 } },
      });
      await queueRun({
        id: parentId,
        status: 'paused',
        metadata: {
          wait: {
            owner: 'node',
            nodeId: 'each',
            kind: 'children',
            pauseId: 'p',
            waitingSince: '2026-12-30T00:00:00.000Z',
            childRunIds: [local, remote],
          },
        },
      });
      const children = workflowDb.findChildRuns as ReturnType<typeof mock>;
      children.mockImplementation(async (id: string) =>
        id === parentId ? [subRun(local, hostname()), subRun(remote, 'other-host')] : []
      );
      const host = createTestWorkflowHost();
      const read = host.deps.store.getWorkflowRun;
      host.deps.store.getWorkflowRun = async id =>
        (await host.deps.store.findChildRuns(parentId)).find(child => child.id === id) ?? read(id);
      try {
        expect(await workflowGetCommand(host, parentId)).toBe(0);
      } finally {
        children.mockImplementation(async () => []);
      }
      const printed = consoleSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
      for (const said of [local, remote, 'other-host']) expect(printed).toContain(said);
      expect(printed.includes('continues by itself')).toBe(promises);
      expect(printed.includes(`on other-host: archon workflow resume --run ${remote}`)).toBe(
        !promises
      );
    }
  );

  const mockFailedGet = async (
    node: TerminalRecord['nodes'][number],
    error: string
  ): Promise<string> => {
    const workflowDb = await import('@archon/core/db/workflows');
    const workflowEventsDb = await import('@archon/core/db/workflow-events');
    const record: TerminalRecord = {
      run_id: 'run-failed-get',
      status: 'failed',
      outcome: null,
      error,
      first_failed_node: node.node_id,
      nodes: [node],
      returns: { availability: 'unavailable', node_id: null, reason: 'not_declared' },
      artifacts: { root: null, files: [], limitations: [] },
    };
    const run = {
      id: record.run_id,
      workflow_name: 'implement',
      status: record.status,
      started_at: new Date(),
      metadata: { error },
      output_root: null,
      checkout_baseline: null,
      files_retired_at: null,
      codebase_id: null,
    };
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(run);
    (workflowEventsDb.listWorkflowEvents as ReturnType<typeof mock>).mockResolvedValueOnce([
      {
        id: 'terminal-event',
        workflow_run_id: record.run_id,
        event_type: 'workflow_failed',
        step_name: null,
        step_index: null,
        created_at: '2026-11-17T00:00:00.000Z',
        data: { terminal_record: record },
      },
    ]);

    await workflowGetCommand(createTestWorkflowHost(), record.run_id);
    return consoleSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
  };

  it("prints a failed run's reason led by its first failed node's recorded kind", async () => {
    const printed = await mockFailedGet(
      {
        node_id: 'check',
        state: 'failed',
        error: 'the answer was rejected',
        failure_kind: 'schema_unmet',
      },
      'Node check failed'
    );
    expect(printed).toContain('  Reason: (schema_unmet) the answer was rejected\n');
    // The reason is the whole error already.
    expect(printed).not.toContain('Error of node');
  });

  it("prints a failed node's whole error once, also for a run whose own error leaves it out", async () => {
    const error = `line one\n${'x'.repeat(300)}\nTHE CAUSE\n${'y'.repeat(500)}\nfix it`;
    const node = { node_id: 'begin', state: 'failed' as const, error };
    const recorded = await mockFailedGet(node, `DAG workflow 'w' failed: 'begin': ${error}`);
    expect(recorded).toContain('all of it: archon workflow get run-failed-get]');
    expect(recorded.split(error)).toHaveLength(2);
    consoleSpy.mockClear();
    const older = await mockFailedGet(node, "DAG workflow 'w' failed: node begin failed.");
    expect(older).toContain(`  Error of node 'begin': ${error}\n`);
  });

  const usageCases: [string, Record<string, unknown>, string, string, string][] = [
    [
      'recorded numbers',
      serializeRunUsage({ costUsd: 0.024, tokens: { input: 8420, output: 2180 } }),
      '$0.024',
      '8420',
      '2180',
    ],
    [
      'tiny cost',
      serializeRunUsage({ costUsd: 0.00000001, tokens: { input: 2, output: 3 } }),
      '$0.00000001',
      '2',
      '3',
    ],
    [
      'large cost',
      serializeRunUsage({ costUsd: 1e21, tokens: { input: 2, output: 3 } }),
      '$1000000000000000000000',
      '2',
      '3',
    ],
    ['missing data', {}, 'unknown', 'unknown', 'unknown'],
    [
      'invalid values',
      { total_cost_usd: '0', total_tokens_in: {}, total_tokens_out: '12' },
      'unknown',
      'unknown',
      'unknown',
    ],
    [
      'unknown tokens',
      {
        ...serializeRunUsage({ costUsd: 1, tokens: { input: 2, output: 3 } }),
        total_tokens_unknown: true,
      },
      '$1',
      'unknown',
      'unknown',
    ],
  ];

  it.each(usageCases)(
    'prints qualified usage for %s',
    async (_name, metadata, cost, input, output) => {
      await queueRun({
        id: 'run-usage',
        workflow_name: 'plan',
        status: 'completed',
        working_path: '/tmp/wt',
        started_at: new Date(),
        metadata,
      });
      expect(await workflowGetCommand(createTestWorkflowHost(), 'run-usage')).toBe(0);
      const text = consoleSpy.mock.calls.flat().join('\n');
      expect(text).toContain(`cost ${cost} (`);
      expect(text).toContain(`input tokens ${input} (`);
      expect(text).toContain(`output tokens ${output} (`);
      expect(text).toContain('no run history was recorded');
    }
  );

  it('refuses a missing run, on stdout, with nothing beside the refusal under --json', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    const get = (json: boolean) =>
      answered(workflowGetCommand(createTestWorkflowHost(), 'nope', json), json);
    expect(await get(false)).toBe(2);
    expect(consoleSpy.mock.calls).toEqual([['Workflow run not found: nope']]);
    expect(await get(true)).toBe(2);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({
      ok: false,
      refusal: { code: 'unknown_run', message: 'Workflow run not found: nope' },
    });
  });

  describe('an id whose start has no run', () => {
    const id = QUEUED_START.request.id;
    const startHost = (request: Partial<QueuedStart['request']>) =>
      queueStart(createTestWorkflowHost(), request);

    it('says a queued start waits and what holds its slot, and exits 0', async () => {
      const { host } = startHost({});
      expect(await workflowGetCommand(host, id)).toBe(0);
      expect(consoleSpy.mock.calls.flat().join('\n')).toBe(
        queuedStartLines(QUEUED_START).join('\n')
      );
      expect(await workflowGetCommand(host, id, true)).toBe(0);
      expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({
        id,
        status: 'queued',
        workflow_name: 'plan',
        codebase_id: 'project',
        host_id: 'host',
        resource: 'plan-slot',
        slot: {
          limit: 1,
          source: 'start',
          holders: [{ run_id: 'holder', workflow_name: 'plan' }],
          waiters: [],
        },
        blocker: { kind: 'run', id: 'holder', run_status: 'running' },
        holds: [],
        run_holds: [],
      });
    });

    it('shows the run a drain admitted between the two reads', async () => {
      const { host, getWorkflowRun } = startHost({ status: 'admitted' });
      getWorkflowRun
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...mockWorkflowRun, id, codebase_id: null });
      expect(await workflowGetCommand(host, id, true)).toBe(0);
      expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
        id,
        status: mockWorkflowRun.status,
      });
    });

    it('refuses a withdrawn start as an unknown run, and says it was withdrawn', async () => {
      const { host } = startHost({ status: 'withdrawn' });
      expect(await answered(workflowGetCommand(host, id, true))).toBe(2);
      expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({
        ok: false,
        refusal: {
          code: 'unknown_run',
          message: `Workflow run not found: ${id}\nThe start was withdrawn before it ran.`,
          start: { status: 'withdrawn', receiptId: null },
        },
      });
    });
  });

  // #2213 — the read path for a run whose warnings were recorded but never
  // delivered to a conversation (CLI/REST runs, or a failed chat send).
  it('carries recorded parse warnings on the verbose --json payload', async () => {
    const workflowEventsDb = await import('@archon/core/db/workflow-events');

    await queueRun({
      id: 'run-pw',
      workflow_name: 'gated',
      working_path: '/repo',
      status: 'completed',
      started_at: new Date(),
      metadata: {},
    });
    (workflowEventsDb.listWorkflowEvents as ReturnType<typeof mock>).mockResolvedValueOnce([
      {
        id: 'e1',
        workflow_run_id: 'run-pw',
        event_type: 'workflow_parse_warnings',
        step_name: null,
        step_index: null,
        data: { workflowName: 'gated', warnings: ["Node 'plan': unknown key 'interactive'"] },
        created_at: new Date().toISOString(),
      },
    ]);

    await workflowGetCommand(createTestWorkflowHost(), 'run-pw', true, true);

    const payload = JSON.parse(firstJsonPayload(stdoutSpy)) as { parseWarnings?: string[] };
    expect(payload.parseWarnings).toEqual(["Node 'plan': unknown key 'interactive'"]);
  });

  it('shows the notices a run recorded, in text and as valid JSON in both modes', async () => {
    const workflowEventsDb = await import('@archon/core/db/workflow-events');
    const text =
      "This run's worktree is still locked. Unlock it: `git -C '/a b' worktree unlock .`";
    const labels = { kind: 'worktree_creation_warning' };
    const at = new Date().toISOString();
    const get = async (json: boolean, verbose: boolean): Promise<void> => {
      await queueRun({
        id: 'run-notice',
        workflow_name: 'build',
        working_path: '/repo',
        status: 'completed',
        started_at: new Date(),
        metadata: {},
      });
      (workflowEventsDb.listWorkflowEvents as ReturnType<typeof mock>).mockResolvedValueOnce([
        {
          id: 'e1',
          workflow_run_id: 'run-notice',
          event_type: 'workflow_notice',
          step_name: null,
          step_index: null,
          data: { text, node: null, labels },
          created_at: at,
        },
      ]);
      expect(await workflowGetCommand(createTestWorkflowHost(), 'run-notice', json, verbose)).toBe(
        0
      );
    };

    await get(false, false);
    expect(consoleSpy.mock.calls.flat().join('\n')).toContain(
      `  Notice: ${text}  kind=worktree_creation_warning (`
    );
    for (const verbose of [false, true]) {
      stdoutSpy.mockClear();
      await get(true, verbose);
      const payload = JSON.parse(firstJsonPayload(stdoutSpy)) as { notices?: unknown };
      expect(payload.notices).toEqual([{ at, node: null, text, labels }]);
    }
  });

  it('renders persisted skip causes in workflow get', async () => {
    const workflowEventsDb = await import('@archon/core/db/workflow-events');

    await queueRun({
      id: 'run-skip-cause',
      workflow_name: 'deliver',
      working_path: '/repo',
      status: 'failed',
      started_at: new Date(),
      metadata: {},
    });
    (workflowEventsDb.listWorkflowEvents as ReturnType<typeof mock>).mockResolvedValueOnce([
      {
        id: 'skip-event',
        workflow_run_id: 'run-skip-cause',
        event_type: 'node_skipped',
        step_name: 'publish',
        step_index: 1,
        data: {
          reason: 'trigger_rule',
          cause: { kind: 'upstream_failed', origin: 'validate' },
        },
        created_at: new Date().toISOString(),
      },
      {
        id: 'timeout-skip-event',
        workflow_run_id: 'run-skip-cause',
        event_type: 'node_skipped',
        step_name: 'ci-note',
        step_index: 2,
        data: { reason: 'timeout', cause: { kind: 'timeout' } },
        created_at: new Date().toISOString(),
      },
    ]);

    await workflowGetCommand(createTestWorkflowHost(), 'run-skip-cause', false, true);

    expect(consoleSpy).toHaveBeenCalledWith('    - publish (upstream failed: validate)');
    expect(consoleSpy).toHaveBeenCalledWith('    - ci-note (timeout)');
    // A run with no loop reads as before: no Rounds block.
    expect(consoleSpy).not.toHaveBeenCalledWith('  Rounds:');
  });

  // #3488 acceptance: the stored failure is command-free, so the CLI writes the abandon
  // command in the spelling its own operator can type.
  it('renders the abandon command for a fan-out node blocked on a live child', async () => {
    const workflowEventsDb = await import('@archon/core/db/workflow-events');

    await queueRun({
      id: 'run-fanout-blocked',
      workflow_name: 'deliver',
      working_path: '/repo',
      status: 'failed',
      started_at: new Date(),
      metadata: {},
    });
    (workflowEventsDb.listWorkflowEvents as ReturnType<typeof mock>).mockResolvedValueOnce([
      {
        id: 'fanout-failed',
        workflow_run_id: 'run-fanout-blocked',
        event_type: 'node_failed',
        step_name: 'work',
        step_index: 1,
        data: {
          error: "fan_out node 'work': child 0 (run c9d8e7f6) may still be running.",
          blocked_on_child_run_id: 'c9d8e7f6-1111-2222-3333-444455556666',
        },
        created_at: new Date().toISOString(),
      },
    ]);

    await workflowGetCommand(createTestWorkflowHost(), 'run-fanout-blocked', false, true);

    const printed: string = consoleSpy.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .join('\n');
    expect(printed).toContain(
      'Abandon: archon workflow abandon --run c9d8e7f6-1111-2222-3333-444455556666'
    );
    expect(printed).not.toContain('/workflow ');
  });

  it('emits {ok:false} JSON (never throws) when the DB lookup fails', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockRejectedValueOnce(
      new Error('connection refused')
    );

    await workflowGetCommand(createTestWorkflowHost(), 'run-x', true);

    const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
      ok: boolean;
      runId: string;
      error: string;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.runId).toBe('run-x');
    expect(parsed.error).toContain('connection refused');
  });

  it('prints run detail (human) including the error from metadata', async () => {
    await queueRun({
      id: 'run-xyz',
      workflow_name: 'implement',
      status: 'failed',
      working_path: '/tmp/wt',
      started_at: new Date(),
      metadata: { error: 'Step failed: build' },
    });

    await workflowGetCommand(createTestWorkflowHost(), 'run-xyz');

    expect(consoleSpy).toHaveBeenCalledWith('  ID:     run-xyz');
    expect(consoleSpy).toHaveBeenCalledWith('  Name:   implement');
    expect(consoleSpy).toHaveBeenCalledWith('  Status: failed');
    expect(consoleSpy).toHaveBeenCalledWith('  Error:  Step failed: build');
    expect(consoleSpy).toHaveBeenCalledWith('  Start:  (not recorded)');
  });

  const stops: [string, WorkflowRun['status'], Record<string, unknown>, string | null][] = [
    [
      'names an interrupt by the operator',
      'failed',
      { reason: 'process_terminated', signal: 'SIGINT' },
      '  Stopped: interrupted by the operator (SIGINT)',
    ],
    [
      'does not attribute a SIGTERM to the operator',
      'failed',
      { reason: 'process_terminated', signal: 'SIGTERM' },
      '  Stopped: interrupted by a signal (SIGTERM)',
    ],
    [
      'prints no Stopped line for a run that genuinely failed',
      'failed',
      { reason: 'node_error' },
      null,
    ],
    // Abandoning a failed run cancels it without clearing metadata, so the key outlives
    // the stop it described.
    [
      'prints no Stopped line once an interrupted run is no longer failed',
      'cancelled',
      { reason: 'process_terminated', signal: 'SIGINT' },
      null,
    ],
  ];

  it.each(stops)('%s', async (_name, status, stop_reason, stopped) => {
    await queueRun({
      id: 'run-stopped',
      workflow_name: 'implement',
      status,
      working_path: '/tmp/wt',
      started_at: new Date(),
      metadata: { error: 'Process terminated', stop_reason },
    });

    await workflowGetCommand(createTestWorkflowHost(), 'run-stopped');

    if (stopped) expect(consoleSpy).toHaveBeenCalledWith(stopped);
    else expect(consoleSpy).not.toHaveBeenCalledWith(expect.stringContaining('Stopped:'));
    // The error stays: it is the run's persisted failure record. The Stopped line says
    // what the error text cannot claim on its own.
    if (status === 'failed')
      expect(consoleSpy).toHaveBeenCalledWith('  Error:  Process terminated');
  });

  it('prints the checkout the run started from', async () => {
    await queueRun({
      id: 'run-start',
      checkout_baseline: {
        kind: 'git',
        sampledAt: '2026-09-23T10:00:00.000Z',
        commit: 'a'.repeat(40),
        tree: 'b'.repeat(40),
        worktree: {
          status: 'dirty',
          content: 'complete',
          staged: 1,
          unstaged: 2,
          untracked: 3,
          manifest: {
            pointer: {
              type: 'archon_artifact',
              run_id: 'run-start',
              path: '.archon/checkout/x.json',
            },
            sha256: 'c'.repeat(64),
            entries: 6,
          },
        },
        cutFromCommit: 'd'.repeat(40),
      },
      workflow_name: 'implement',
      status: 'completed',
      working_path: '/tmp/wt',
      started_at: new Date(),
      metadata: {},
    });

    await workflowGetCommand(createTestWorkflowHost(), 'run-start');

    expect(consoleSpy).toHaveBeenCalledWith(
      `  Start:  ${'a'.repeat(40)} (dirty: 1 staged, 2 unstaged, 3 untracked, branch cut from ${'d'.repeat(40)})`
    );
  });

  it('prints contradictory status and authored outcome as separate fields', async () => {
    await queueRun({
      id: 'run-contradictory',
      workflow_name: 'review',
      status: 'completed',
      outcome: 'failed',
      working_path: '/tmp/wt',
      started_at: new Date(),
      metadata: {},
    });

    await workflowGetCommand(createTestWorkflowHost(), 'run-contradictory');

    expect(consoleSpy).toHaveBeenCalledWith('  Status: completed');
    expect(consoleSpy).toHaveBeenCalledWith('  Authored outcome: failed');
  });

  it('emits the raw run as a single clean JSON object', async () => {
    const metadata = {
      ...serializeRunUsage({ costUsd: 0.024 }),
      total_tokens_in: null,
      total_tokens_out: 'historical',
      total_tokens_unknown: null,
      custom: { value: 1 },
    };
    await queueRun({
      id: 'run-json',
      workflow_name: 'implement',
      status: 'completed',
      working_path: '/tmp/wt',
      started_at: new Date(),
      metadata,
    });

    const code = await workflowGetCommand(createTestWorkflowHost(), 'run-json', true);

    expect(stdoutSpy).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
      id: string;
      status: string;
      metadata: Record<string, unknown>;
    };
    expect(parsed.id).toBe('run-json');
    expect(parsed.status).toBe('completed');
    expect(parsed.metadata).toEqual(metadata);
    expect(consoleSpy).not.toHaveBeenCalled();
    expect(code).toBe(0);
  });

  it('exposes the transcript path from a trusted persisted output root', async () => {
    const previousHome = process.env.ARCHON_HOME;
    const archonHome = join(tmpdir(), 'archon-get-transcript-home');
    process.env.ARCHON_HOME = archonHome;
    try {
      const outputRoot = join(archonHome, 'workspaces', 'acme', 'widget');
      await queueRun({
        id: 'run-transcript',
        workflow_name: 'implement',
        status: 'completed',
        working_path: '/tmp/wt',
        started_at: new Date(),
        metadata: {},
        output_root: outputRoot,
        codebase_id: 'cb-1',
      });

      await workflowGetCommand(createTestWorkflowHost(), 'run-transcript', true);

      expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
        transcript_path: join(outputRoot, 'logs', 'run-transcript.jsonl'),
      });
    } finally {
      if (previousHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = previousHome;
    }
  });

  it('reports an unavailable transcript without failing an otherwise readable legacy run', async () => {
    await queueRun({
      id: 'run-legacy',
      workflow_name: 'implement',
      status: 'completed',
      working_path: '/tmp/wt',
      started_at: new Date(),
      metadata: {},
    });

    const code = await workflowGetCommand(createTestWorkflowHost(), 'run-legacy', true);

    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      transcript_path: null,
      terminal_record: null,
    });
    expect(code).toBe(0);
  });

  // #3097 — every persisted-root reader in `workflow get` must go through the
  // shared resolver's containment check. The leave-behind artifact list was the
  // last path that still walked `run.output_root` directly. These tests pin
  // both halves of the fix: the resolver is consulted, and the same refusal
  // surface the transcript reader already exposes applies.
  it('refuses to walk an out-of-tree persisted output_root even when the dir exists (#3097)', async () => {
    const previousHome = process.env.ARCHON_HOME;
    const archonHome = join(tmpdir(), 'archon-get-artifact-refused-home');
    const decoyRoot = mkdtempSync(join(tmpdir(), 'archon-get-artifact-decoy-'));
    const decoyArtifactsDir = join(decoyRoot, 'artifacts', 'runs', 'run-artifact-refused');
    mkdirSync(decoyArtifactsDir, { recursive: true });
    writeFileSync(join(decoyArtifactsDir, 'should-not-be-listed.txt'), 'poison');
    process.env.ARCHON_HOME = archonHome;
    try {
      await queueRun({
        id: 'run-artifact-refused',
        workflow_name: 'implement',
        status: 'completed',
        working_path: '/tmp/wt',
        started_at: new Date(),
        metadata: {},
        output_root: decoyRoot,
      });

      await workflowGetCommand(createTestWorkflowHost(), 'run-artifact-refused', true);

      const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
        leave_behind?: { artifactFiles?: string[] };
      };
      expect(parsed.leave_behind).toBeDefined();
      expect(parsed.leave_behind?.artifactFiles).toEqual([]);
    } finally {
      if (previousHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = previousHome;
      await removeTempTree(archonHome);
      await removeTempTree(decoyRoot);
    }
  });

  it('re-derives a relocated transcript and artifact dir through the run codebase (#3097)', async () => {
    const previousHome = process.env.ARCHON_HOME;
    const archonHome = join(tmpdir(), 'archon-get-artifact-relocated-home');
    process.env.ARCHON_HOME = archonHome;
    const runId = 'run-artifact-relocated';
    const rederivedArtifactsDir = join(
      archonHome,
      'workspaces',
      'new',
      'widget',
      'artifacts',
      'runs',
      runId
    );
    mkdirSync(rederivedArtifactsDir, { recursive: true });
    writeFileSync(join(rederivedArtifactsDir, 'marker.txt'), 'ok');
    try {
      const codebaseDb = await import('@archon/core/db/codebases');
      await queueRun({
        id: runId,
        workflow_name: 'implement',
        status: 'completed',
        working_path: '/tmp/wt',
        started_at: new Date(),
        metadata: {},
        // Out-of-tree persisted root — the resolver must re-derive under the
        // current ARCHON_HOME via the run's codebase row, not walk the original
        // path.
        output_root: '/old-machine/.archon/workspaces/old/name',
        codebase_id: 'cb-relocated-artifact',
      });
      // Both readers in workflow get consult the codebase row; the resolver
      // re-derives identically on each call against the same id.
      (codebaseDb.getCodebase as ReturnType<typeof mock>).mockResolvedValue({
        id: 'cb-relocated-artifact',
        kind: 'repo',
        name: 'new/widget',
        default_cwd: '/repos/widget',
        storage_key: null,
      });

      await workflowGetCommand(createTestWorkflowHost(), runId, true);

      const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
        transcript_path?: string | null;
        leave_behind?: { artifactFiles?: string[] };
      };
      expect(parsed.transcript_path).toBe(
        join(archonHome, 'workspaces', 'new', 'widget', 'logs', `${runId}.jsonl`)
      );
      expect(parsed.leave_behind?.artifactFiles).toContain('marker.txt');
    } finally {
      if (previousHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = previousHome;
      await removeTempTree(archonHome);
    }
  });

  // #3450 — the engine writes one typed-artifact listing per node invocation
  // under `$ARTIFACTS_DIR/.archon/`, so a pack run buries its reports under
  // dozens of uuid files and the display cap can drop them entirely. The
  // leave-behind list is what the archon-cli skill reads to find a run's
  // results, so it carries operator-facing files only — with a count of what it
  // left out, never a silent drop.
  it('keeps engine-internal artifact files out of the leave-behind list and counts them (#3450)', async () => {
    const previousHome = process.env.ARCHON_HOME;
    const archonHome = join(tmpdir(), 'archon-get-artifact-internal-home');
    process.env.ARCHON_HOME = archonHome;
    const runId = 'run-artifact-internal';
    const outputRoot = join(archonHome, 'workspaces', 'acme', 'widget');
    const artifactsDir = join(outputRoot, 'artifacts', 'runs', runId);
    const reports = ['plan.md', 'validation.md', 'pr-action.md'];
    mkdirSync(join(artifactsDir, 'review'), { recursive: true });
    for (const report of reports) writeFileSync(join(artifactsDir, report), 'report');
    writeFileSync(join(artifactsDir, 'review', 'report.md'), 'report');
    // A workflow's own dotfile is its output: only the engine's child is hidden,
    // by the rule the console's artifacts route shares.
    writeFileSync(join(artifactsDir, '.pr-number'), '42');
    // Typed-artifact sidecars are real content, so they stay listed — but they
    // sort ahead of most reports and outnumber the 20-line human preview, so a
    // depth-first walk would still hide every report behind them.
    mkdirSync(join(artifactsDir, 'nodes'), { recursive: true });
    for (let i = 0; i < 30; i++) {
      writeFileSync(join(artifactsDir, 'nodes', `node-${String(i).padStart(2, '0')}.md`), 'output');
    }
    // More listings than the display cap: before the fix they consumed it and
    // the reports never appeared at all.
    const listingsDir = join(artifactsDir, RUN_ARTIFACTS_ENGINE_SUBDIR, 'typed-artifacts');
    mkdirSync(listingsDir, { recursive: true });
    const internalFiles = 240;
    for (let i = 0; i < internalFiles; i++) {
      writeFileSync(join(listingsDir, `${randomUUID()}.json`), '{}');
    }
    try {
      const workflowDb = await import('@archon/core/db/workflows');
      (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValue({
        id: runId,
        workflow_name: 'implement',
        status: 'completed',
        working_path: '/tmp/wt',
        started_at: new Date(),
        metadata: {},
        output_root: outputRoot,
        checkout_baseline: null,
        files_retired_at: null,
        codebase_id: 'cb-1',
      });

      await workflowGetCommand(createTestWorkflowHost(), runId, true);

      const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
        leave_behind?: {
          artifactFiles?: string[];
          artifactFilesOmitted?: {
            internalFiles: number;
            truncated: boolean;
            unreadable: string[];
          };
        };
      };
      // A run's own reports sit at the top level, so they lead the list and the
      // cap falls on nested content instead of on them.
      expect(parsed.leave_behind?.artifactFiles?.slice(0, reports.length + 1)).toEqual([
        '.pr-number',
        'plan.md',
        'pr-action.md',
        'validation.md',
      ]);
      expect(parsed.leave_behind?.artifactFiles).toContain('review/report.md');
      expect(parsed.leave_behind?.artifactFiles).toHaveLength(reports.length + 32);
      expect(
        parsed.leave_behind?.artifactFiles?.some(file =>
          file.startsWith(`${RUN_ARTIFACTS_ENGINE_SUBDIR}/`)
        )
      ).toBe(false);
      expect(parsed.leave_behind?.artifactFilesOmitted).toEqual({
        internalFiles,
        truncated: false,
        unreadable: [],
      });

      // Human output draws from the same filtered list and says what it omitted.
      await workflowGetCommand(createTestWorkflowHost(), runId);
      const printed: string = consoleSpy.mock.calls
        .map((call: unknown[]) => String(call[0]))
        .join('\n');
      // Only the listed entries: the transcript path is absolute and may itself
      // sit under a `.archon` directory.
      const listed = printed
        .split('\n')
        .filter(line => line.startsWith('      - '))
        .map(line => line.slice('      - '.length));
      for (const report of reports) expect(listed).toContain(report);
      expect(listed.filter(file => file.startsWith(`${RUN_ARTIFACTS_ENGINE_SUBDIR}/`))).toEqual([]);
      expect(printed).toContain(`Engine-internal artifact files (not listed): ${internalFiles}`);
    } finally {
      if (previousHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = previousHome;
      await removeTempTree(archonHome);
    }
  });

  it('reports a truncated leave-behind artifact list rather than dropping files silently (#3450)', async () => {
    const previousHome = process.env.ARCHON_HOME;
    const archonHome = join(tmpdir(), 'archon-get-artifact-truncated-home');
    process.env.ARCHON_HOME = archonHome;
    const runId = 'run-artifact-truncated';
    const outputRoot = join(archonHome, 'workspaces', 'acme', 'widget');
    const artifactsDir = join(outputRoot, 'artifacts', 'runs', runId);
    mkdirSync(artifactsDir, { recursive: true });
    for (let i = 0; i < 205; i++) {
      writeFileSync(join(artifactsDir, `report-${String(i).padStart(3, '0')}.md`), 'report');
    }
    try {
      await queueRun({
        id: runId,
        workflow_name: 'implement',
        status: 'completed',
        working_path: '/tmp/wt',
        started_at: new Date(),
        metadata: {},
        output_root: outputRoot,
        codebase_id: 'cb-1',
      });

      await workflowGetCommand(createTestWorkflowHost(), runId, true);

      const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
        leave_behind?: {
          artifactFiles?: string[];
          artifactFilesOmitted?: {
            internalFiles: number;
            truncated: boolean;
            unreadable: string[];
          };
        };
      };
      expect(parsed.leave_behind?.artifactFiles).toHaveLength(200);
      expect(parsed.leave_behind?.artifactFilesOmitted?.truncated).toBe(true);
    } finally {
      if (previousHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = previousHome;
      await removeTempTree(archonHome);
    }
  });

  // A directory the walk cannot read hides everything inside it. ENOENT means
  // the directory is simply gone and dropped nothing an operator could open;
  // anything else is a real omission that has to reach the operator. Mode 000
  // cannot make a directory unreadable on Windows or to root, which bypasses it.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'names an artifact directory it could not read rather than skipping it silently (#3450)',
    async () => {
      const previousHome = process.env.ARCHON_HOME;
      const archonHome = join(tmpdir(), 'archon-get-artifact-unreadable-home');
      process.env.ARCHON_HOME = archonHome;
      const runId = 'run-artifact-unreadable';
      const outputRoot = join(archonHome, 'workspaces', 'acme', 'widget');
      const artifactsDir = join(outputRoot, 'artifacts', 'runs', runId);
      const lockedDir = join(artifactsDir, 'review');
      mkdirSync(lockedDir, { recursive: true });
      writeFileSync(join(artifactsDir, 'plan.md'), 'report');
      writeFileSync(join(lockedDir, 'report.md'), 'report');
      chmodSync(lockedDir, 0o000);
      try {
        const workflowDb = await import('@archon/core/db/workflows');
        (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValue({
          id: runId,
          workflow_name: 'implement',
          status: 'completed',
          working_path: '/tmp/wt',
          started_at: new Date(),
          metadata: {},
          output_root: outputRoot,
          checkout_baseline: null,
          files_retired_at: null,
          codebase_id: 'cb-1',
        });

        await workflowGetCommand(createTestWorkflowHost(), runId, true);

        const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
          leave_behind?: {
            artifactFiles?: string[];
            artifactFilesOmitted?: {
              internalFiles: number;
              truncated: boolean;
              unreadable: string[];
            };
          };
        };
        expect(parsed.leave_behind?.artifactFiles).toEqual(['plan.md']);
        expect(parsed.leave_behind?.artifactFilesOmitted).toEqual({
          internalFiles: 0,
          truncated: false,
          unreadable: ['review'],
        });

        await workflowGetCommand(createTestWorkflowHost(), runId);
        const printed = consoleSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
        expect(printed).toContain('Unreadable artifact directory: review');
      } finally {
        chmodSync(lockedDir, 0o700);
        if (previousHome === undefined) delete process.env.ARCHON_HOME;
        else process.env.ARCHON_HOME = previousHome;
        await removeTempTree(archonHome);
      }
    }
  );

  it('names a run an older version paused at an approval gate, and offers only abandon', async () => {
    await queueRun({
      id: 'run-legacy',
      workflow_name: 'review',
      status: 'paused',
      working_path: '/tmp/wt',
      started_at: new Date(),
      metadata: { approval: { nodeId: 'review', message: 'Choose' } },
    });
    await workflowGetCommand(createTestWorkflowHost(), 'run-legacy');
    const printed = consoleSpy.mock.calls.flat().join('\n');
    expect(printed).toContain('an approval gate, which 0.20 removed');
    expect(printed).toContain('archon workflow abandon --run run-legacy');
    expect(printed).not.toContain('answer --ref');
    expect(printed).not.toContain('workflow resume');
  });

  const EVENT_RUN_ID = '0a63be1c-4c53-44d3-9126-e6db59d126fd';

  it('gives the ref of an event wait in --json', async (): Promise<void> => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: EVENT_RUN_ID,
      checkout_baseline: null,
      files_retired_at: null,
      workflow_name: 'validate',
      status: 'paused',
      working_path: '/tmp/wt',
      started_at: new Date(),
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'checks',
          kind: 'event',
          event: 'checks.complete',
          pauseId: 'checks-1',
          waitingSince: '2026-08-24T10:00:00.000Z',
          resumeAt: '2026-08-25T10:00:00.000Z',
        },
      },
    });
    await workflowGetCommand(createTestWorkflowHost(), EVENT_RUN_ID, true);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      event_wait_ref: `${EVENT_RUN_ID}:checks-1`,
    });
  });

  it('prints durable wait, usage-limit wait and scheduled quota continuation state', async (): Promise<void> => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>)
      .mockResolvedValueOnce({
        ...mockWorkflowRun,
        codebase_id: null,
        id: EVENT_RUN_ID,
        checkout_baseline: null,
        files_retired_at: null,
        workflow_name: 'validate',
        status: 'paused',
        working_path: '/tmp/wt',
        started_at: new Date(),
        metadata: {
          wait: {
            owner: 'node',
            nodeId: 'checks',
            kind: 'event',
            event: 'checks.complete',
            pauseId: 'checks-1',
            waitingSince: '2026-08-24T10:00:00.000Z',
            resumeAt: '2026-08-25T10:00:00.000Z',
          },
        },
      })
      .mockResolvedValueOnce({
        ...mockWorkflowRun,
        codebase_id: null,
        id: 'run-limit-human',
        checkout_baseline: null,
        files_retired_at: null,
        workflow_name: 'deliver',
        status: 'paused',
        working_path: '/tmp/wt',
        started_at: new Date(),
        metadata: {
          wait: {
            owner: 'node',
            nodeId: 'implement',
            kind: 'quota',
            pauseId: 'limit-1',
            waitingSince: '2026-08-24T10:00:00.000Z',
            resumeAt: '2026-08-25T12:00:00.000Z',
          },
        },
      })
      .mockResolvedValueOnce({
        ...mockWorkflowRun,
        codebase_id: null,
        id: 'run-quota-human',
        checkout_baseline: null,
        files_retired_at: null,
        workflow_name: 'deliver',
        status: 'failed',
        working_path: '/tmp/wt',
        started_at: new Date(),
        metadata: {
          scheduled_resume: {
            reason: 'quota',
            resumeAt: '2026-08-25T11:00:00.000Z',
            deadlineAt: '2026-08-26T10:00:00.000Z',
            attempt: 1,
            maxAttempts: 2,
            error: 'usage limit reached',
          },
        },
      });

    await workflowGetCommand(createTestWorkflowHost(), EVENT_RUN_ID);
    await workflowGetCommand(createTestWorkflowHost(), 'run-limit-human');
    await workflowGetCommand(createTestWorkflowHost(), 'run-quota-human');

    // The ref is the one an operator signals with; the sentence around it may change.
    expect(consoleSpy.mock.calls.flat().join('\n')).toContain(
      `archon workflow signal --ref ${EVENT_RUN_ID}:checks-1`
    );
    expect(consoleSpy).toHaveBeenCalledWith(
      "  Waiting out a provider usage or rate limit at 'implement'; tries again by itself at 2026-08-25T12:00:00.000Z"
    );
    expect(consoleSpy).toHaveBeenCalledWith(
      '  Resume: scheduled for 2026-08-25T11:00:00.000Z (attempt 1/2)'
    );
  });

  it('names the credential a usage limit ran out on, and the switch, from its failure', async () => {
    await queueRun({
      id: 'run-limit-credential',
      workflow_name: 'deliver',
      status: 'paused',
      working_path: '/tmp/wt',
      started_at: new Date(),
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'implement',
          kind: 'quota',
          pauseId: 'limit-1',
          waitingSince: '2026-08-24T10:00:00.000Z',
          resumeAt: '2026-08-25T12:00:00.000Z',
        },
      },
    });
    const host = createTestWorkflowHost();
    const credential = { vendor: 'anthropic', source: 'archon', name: 'work' };
    host.deps.store.listEventsForRuns = async (runIds, types) =>
      new Map(
        runIds.map(id => [
          id,
          types.includes('node_failed')
            ? [
                {
                  id: 'failed-1',
                  workflow_run_id: id,
                  event_type: 'node_failed',
                  step_index: null,
                  step_name: 'implement',
                  data: { provider: 'claude', binding: { provider: 'claude', credential } },
                  created_at: new Date().toISOString(),
                },
              ]
            : [],
        ])
      );

    await workflowGetCommand(host, 'run-limit-credential');

    const printed = consoleSpy.mock.calls.flat().join('\n');
    expect(printed).toContain(
      "  Waiting out the claude usage or rate limit on anthropic credential 'work' at 'implement'"
    );
    expect(printed).toContain(
      '  credentialUse (on the CLI: `archon credential use --vendor anthropic'
    );
    expect(printed).toContain('archon workflow resume --run run-limit-credential');
  });

  describe('a paused run whose continuation was refused for capacity', () => {
    const PAST = '2026-08-25T12:00:00.000Z';
    const SINCE = '2026-08-25T12:00:01.000Z';
    const RETRY = '2026-08-25T12:01:01.000Z';
    const wait = { owner: 'node', nodeId: 'gate', pauseId: 'p-1', waitingSince: PAST };
    const TIME_WAIT = { ...wait, kind: 'time', resumeAt: PAST };
    const MARKS = { capacity_wait: { since: SINCE }, continuation_retry_at: RETRY };

    /** What `workflow get` prints of the run, as text and as JSON, with its resource as `slot`. */
    async function getRefused(
      metadata: Record<string, unknown>,
      slot: QueuedStart['slot'] = QUEUED_START.slot,
      request = async () => ({ ...QUEUED_START.request, status: 'admitted' as const })
    ) {
      const host = createTestWorkflowHost();
      host.deps.store.getResourceStartRequest = request;
      host.deps.store.listResourceSlots = async () => (slot === null ? [] : [slot]);
      const run = { id: 'run-refused', status: 'paused' as const, metadata };
      await queueRun(run);
      expect(await workflowGetCommand(host, run.id)).toBe(0);
      await queueRun(run);
      expect(await workflowGetCommand(host, run.id, true)).toBe(0);
      const text: string = consoleSpy.mock.calls.flat().join('\n');
      return { text, json: JSON.parse(firstJsonPayload(stdoutSpy)) };
    }

    it.each<[string, Record<string, unknown>]>([
      ['time wait', TIME_WAIT],
      ['event wait', { ...wait, kind: 'event', event: 'checks.complete', resumeAt: PAST }],
      ['usage-limit wait', { ...wait, kind: 'quota', resumeAt: PAST }],
      [
        'answered attention wait',
        {
          ...wait,
          kind: 'attention',
          message: 'Which base?',
          form: 'select',
          options: [{ id: 'main' }],
          answer: { decision: 'main', text: '' },
          answeredAt: PAST,
          answeredVia: 'cli',
        },
      ],
    ])('names the full resource and its holder in place of the past %s', async (_, waited) => {
      const { text, json } = await getRefused({ wait: waited, ...MARKS });
      expect(text).toContain(
        [
          "  Waiting for resource 'plan-slot': 1 of 1 held by",
          '    run holder (plan)',
          '  The run is ready to continue and needs no answer. A wake pass continues it once the resource has room for it.',
        ].join('\n')
      );
      expect(text).not.toContain(PAST);
      expect(json.capacity_wait).toEqual({
        resource: 'plan-slot',
        since: SINCE,
        slot: {
          limit: 1,
          source: 'start',
          holders: [{ run_id: 'holder', workflow_name: 'plan' }],
          waiters: [],
        },
        ahead: null,
        run_holds: [],
      });
    });

    it('names the earlier paused run when only that keeps it out', async () => {
      const first = { runId: 'first', workflowName: 'plan', since: '2026-08-25T12:00:00.500Z' };
      const self = { runId: 'run-refused', workflowName: 'plan', since: SINCE };
      const { text, json } = await getRefused(
        { wait: TIME_WAIT, ...MARKS },
        { ...QUEUED_START.slot, holders: [], waiters: [first, self] }
      );
      expect(text).toContain(
        [
          "  Waiting for resource 'plan-slot': 0 of 1 held, but an earlier paused run goes first:",
          '    run first (plan)',
          '  The run is ready to continue and needs no answer. A wake pass continues it once the resource has room for it.',
        ].join('\n')
      );
      expect(text).not.toContain(PAST);
      const ahead = { run_id: 'first', workflow_name: 'plan', since: first.since };
      expect(json.capacity_wait).toMatchObject({
        slot: {
          holders: [],
          waiters: [ahead, { run_id: 'run-refused', workflow_name: 'plan', since: SINCE }],
        },
        ahead,
      });
    });

    it.each<[string, Record<string, unknown>, QueuedStart['slot']]>([
      ['its resource has room', MARKS, { ...QUEUED_START.slot, holders: [] }],
      ['it was not refused for capacity', { continuation_retry_at: RETRY }, QUEUED_START.slot],
      [
        'its host gave up on it',
        {
          ...MARKS,
          continuation_given_up: {
            at: SINCE,
            attempts: 3,
            path: null,
            cursor: { kind: 'wait', nodeId: 'gate', resumeAt: PAST, pauseId: 'p-1' },
          },
        },
        QUEUED_START.slot,
      ],
    ])('shows the wait itself when %s', async (_, marks, slot) => {
      const { text, json } = await getRefused({ wait: TIME_WAIT, ...marks }, slot);
      expect(text).toContain(`  Wait:   until ${PAST}`);
      expect(text).not.toContain('Waiting for resource');
      expect(json.capacity_wait).toBeNull();
    });

    it('still shows the run when its resource cannot be read, and leaves the field out', async () => {
      const { text, json } = await getRefused({ wait: TIME_WAIT, ...MARKS }, null, () =>
        Promise.reject(new Error('damaged request'))
      );
      expect(text).toContain(`  Wait:   until ${PAST}`);
      expect(json).toMatchObject({ id: 'run-refused', event_wait_ref: null });
      expect(json).not.toHaveProperty('capacity_wait');
    });
  });

  it('names a wait recorded without a pause identity, and offers only abandon', async (): Promise<void> => {
    await queueRun({
      id: 'run-action-human',
      workflow_name: 'deliver',
      status: 'paused',
      working_path: '/tmp/wt',
      started_at: new Date(),
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'rerun-ci',
          kind: 'attention',
          waitingSince: '2026-08-24T10:00:00.000Z',
          message: 'Re-run CI, then resume.',
        },
      },
    });

    await workflowGetCommand(createTestWorkflowHost(), 'run-action-human');

    const printed = consoleSpy.mock.calls.flat().join('\n');
    expect(printed).toContain('recorded without a pause identity');
    expect(printed).toContain('archon workflow abandon --run run-action-human');
    expect(printed).not.toContain('legacy:');
    expect(printed).not.toContain('workflow resume');
  });
  it('emits the same shared node summaries in verbose JSON by default', async () => {
    const eventsDb = await import('@archon/core/db/workflow-events');
    await queueRun({
      id: 'run-v',
      workflow_name: 'implement',
      status: 'running',
      working_path: '/tmp/wt',
      started_at: new Date(),
      metadata: {},
    });
    (eventsDb.listWorkflowEvents as ReturnType<typeof mock>).mockResolvedValueOnce(
      VERBOSE_EVENTS_FIXTURE
    );

    await workflowGetCommand(createTestWorkflowHost(), 'run-v', true, true);

    const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
      nodes: Array<Record<string, unknown>>;
      events?: unknown[];
      transcript_path?: string | null;
    };
    expect(parsed.nodes).toEqual(EXPECTED_VERBOSE_NODES);
    expect(parsed.nodes.find(node => node.nodeId === 'orphan')).toMatchObject({
      output: 'y'.repeat(5_000),
      outputTruncated: true,
      outputPreview: `${'y'.repeat(200)}...`,
    });
    expect(parsed.nodes.find(node => node.nodeId === 'zeta')).toMatchObject({
      output: 'x'.repeat(200),
      outputTruncated: false,
    });
    expect(parsed.nodes.map(node => node.state)).toEqual(
      buildNodeSummaries(VERBOSE_EVENTS_FIXTURE).map(node => node.state)
    );
    expect(parsed.events).toBeUndefined();
    expect(parsed.transcript_path).toBeNull();
    expect(parsed).not.toHaveProperty('loop_rounds');
  });

  it('reads each loop round in verbose JSON and text', async () => {
    const { startNodeExecution, finishNodeExecution, newNodeInvocation } = await import(
      '@archon/workflows/node-execution'
    );
    const { serializeNodeStateRecord } = await import(
      '@archon/workflows/node-record-serialization'
    );
    const start = (iteration: number) =>
      startNodeExecution({
        runId: 'run-loop',
        path: 'fix.check',
        node: { id: 'check', kind: 'exec', runtime: 'sh', script: 'true' },
        invocation: newNodeInvocation([{ groupId: 'fix', iteration }]),
      });
    const row = (iteration: number, record: ReturnType<typeof start>): WorkflowEventRow => ({
      ...serializeNodeStateRecord(record),
      id: `round-${String(iteration)}`,
      step_index: null,
      created_at: new Date().toISOString(),
    });
    const roundRow = (iteration: number, text?: string): WorkflowEventRow =>
      row(
        iteration,
        finishNodeExecution(
          start(iteration),
          text === undefined
            ? { status: 'failed', error: 'check failed', failureKind: 'exec_failed' }
            : { status: 'completed' },
          { durationMs: iteration * 1000, ...(text === undefined ? {} : { output: { text } }) }
        )
      );
    const longVerdict = `${'v'.repeat(200)}${'w'.repeat(50)}`;
    // A top-level node whose output missed its schema, for the Nodes block.
    const judgeFailed = finishNodeExecution(
      startNodeExecution({
        runId: 'run-loop',
        path: 'judge',
        node: { id: 'judge', kind: 'agent', source: { kind: 'inline', prompt: 'judge' } },
        invocation: newNodeInvocation(),
      }),
      { status: 'failed', error: 'output missed its schema', failureKind: 'schema_unmet' },
      { durationMs: 5 }
    );
    // Rounds 1-3 ended (completed, completed, failed); round 4 is still in `check`.
    const events = [
      roundRow(1, longVerdict),
      roundRow(2, 'second verdict'),
      roundRow(3),
      row(4, start(4)),
      {
        ...serializeNodeStateRecord(judgeFailed),
        id: 'judge-failed',
        step_index: null,
        created_at: new Date().toISOString(),
      },
    ];
    const workflowDb = await import('@archon/core/db/workflows');
    const eventsDb = await import('@archon/core/db/workflow-events');
    const loopRun = {
      id: 'run-loop',
      checkout_baseline: null,
      files_retired_at: null,
      workflow_name: 'deliver',
      status: 'running',
      working_path: '/tmp/wt',
      started_at: new Date(),
      metadata: {},
    };
    // Queued per read, so a failed assertion leaves nothing queued for later tests.
    const queueRead = () => {
      (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(loopRun);
      (eventsDb.listWorkflowEvents as ReturnType<typeof mock>).mockResolvedValueOnce(events);
    };

    queueRead();
    await workflowGetCommand(createTestWorkflowHost(), 'run-loop', true, true);
    const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
      loop_rounds: Array<{ nodes: Array<Record<string, unknown>> }>;
    };
    expect(parsed.loop_rounds.map(round => round.nodes[0]?.output)).toEqual([
      longVerdict,
      'second verdict',
      undefined,
      undefined,
    ]);
    expect(parsed.loop_rounds[3]?.nodes[0]?.state).toBe('running');
    expect(parsed.loop_rounds[3]?.nodes[0]).not.toHaveProperty('duration_ms');

    queueRead();
    await workflowGetCommand(createTestWorkflowHost(), 'run-loop', false, true);
    const calls: string[] = consoleSpy.mock.calls.map((call: unknown[]) => String(call[0]));
    const rounds = calls.slice(calls.indexOf('  Rounds:'));
    expect(rounds.filter(line => line.includes('fix round'))).toHaveLength(4);
    const nodeLines = rounds.filter(line => line.includes('fix.check'));
    expect(nodeLines).toHaveLength(4);
    // Each round's node line carries its own duration and state mark.
    expect(nodeLines[0]).toContain('1s');
    expect(nodeLines[0]).toContain('✓');
    expect(nodeLines[2]).toContain('3s');
    expect(nodeLines[2]).toContain('✗');
    expect(nodeLines[3]).toContain('◌');
    expect(nodeLines[3]).toContain('running');
    // A round's output is the same capped preview the Nodes block prints.
    expect(rounds.some(line => line.includes(`${'v'.repeat(200)}...`))).toBe(true);
    expect(rounds.some(line => line.includes(`${'v'.repeat(200)}w`))).toBe(false);
    // A failed node names its recorded kind, the value a `retry.on_error` policy targets.
    expect(rounds).toContain('          Error:  (exec_failed) check failed');
    const nodesBlock = calls.slice(calls.indexOf('  Nodes:'), calls.indexOf('  Rounds:'));
    expect(nodesBlock).toContain('        Error:  (schema_unmet) output missed its schema');
  });

  it('reads attribution and observed duration from a terminal row without a start-row join', async () => {
    const { startNodeExecution, finishNodeExecution, newNodeInvocation } = await import(
      '@archon/workflows/node-execution'
    );
    const { serializeNodeStateRecord } = await import(
      '@archon/workflows/node-record-serialization'
    );
    const completed = finishNodeExecution(
      startNodeExecution({
        runId: 'terminal-only',
        path: 'work',
        node: { id: 'work', kind: 'agent', source: { kind: 'inline', prompt: 'work' } },
        invocation: newNodeInvocation(),
        provider: 'codex',
        model: 'requested-model',
      }),
      { status: 'completed' },
      { durationMs: 17, resolvedModel: 'observed-model', costUsd: 0, output: { text: 'done' } }
    );
    const summaries = buildNodeSummaries([
      {
        ...serializeNodeStateRecord(completed),
        id: 'terminal-row',
        step_index: null,
        created_at: new Date().toISOString(),
      },
    ]);
    expect(summaries[0]?.durationMs).toBe(17);
    expect(summaries[0]?.execution?.binding.model?.resolved).toEqual({
      source: 'provider',
      value: 'observed-model',
    });
    expect(summaries[0]?.execution?.spend.costUsd).toEqual({ source: 'provider', value: 0 });
  });

  it('emits raw events in verbose JSON when events=true', async () => {
    const eventsDb = await import('@archon/core/db/workflow-events');
    await queueRun({
      id: 'run-v',
      workflow_name: 'implement',
      status: 'running',
      working_path: '/tmp/wt',
      started_at: new Date(),
      metadata: {},
    });
    (eventsDb.listWorkflowEvents as ReturnType<typeof mock>).mockResolvedValueOnce(
      VERBOSE_EVENTS_FIXTURE
    );

    await workflowGetCommand(createTestWorkflowHost(), 'run-v', true, true, undefined, true);

    const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
      events: WorkflowEventRow[];
      nodes?: unknown[];
      transcript_path?: string | null;
    };
    expect(parsed.events).toEqual(VERBOSE_EVENTS_FIXTURE);
    expect(parsed.nodes).toBeUndefined();
    expect(parsed.transcript_path).toBeNull();
  });

  it('a failed event query in JSON carries its cause, such as a lost table and its repair', async () => {
    const lost = new EngineTablesLostError(['remote_agent_workflow_events']).message;
    const eventsDb = await import('@archon/core/db/workflow-events');
    await queueRun({
      id: 'run-v',
      workflow_name: 'implement',
      status: 'running',
      working_path: '/tmp/wt',
      started_at: new Date(),
      metadata: {},
    });
    (eventsDb.listWorkflowEvents as ReturnType<typeof mock>).mockRejectedValueOnce(
      new Error(`Failed to list workflow events: ${lost}`)
    );

    const code = await workflowGetCommand(createTestWorkflowHost(), 'run-v', true);

    expect(code).toBe(1);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({
      ok: false,
      runId: 'run-v',
      error: `Workflow run events unavailable: Failed to list workflow events: ${lost}`,
    });
  });
});

describe('fan-out outcome lines', () => {
  it('lists unfinished slots up to the display limit and counts the rest from the tally', () => {
    const slots: FanOutSlot[] = Array.from({ length: 40 }, (_, index): FanOutSlot => {
      if (index % 3 === 0) return { index, outcome: 'completed', child_run_id: `c${index}` };
      if (index % 3 === 1)
        return { index, outcome: 'failed', child_run_id: `c${index}`, error: 'exit 1' };
      return { index, outcome: 'not_started', error: 'refused' };
    });
    slots[2] = {
      index: 2,
      outcome: 'cancelled_out_of_band',
      child_run_id: 'c2',
      cancel_reason: 'operator',
    };
    const lines = formatFanOutOutcome(fanOutOutcome(slots));
    expect(lines[0]).toBe(
      'Fan-out work: 26 of 40 children did not complete ' +
        '(13 failed, 12 not started, 1 cancelled out of band)'
    );
    expect(lines.slice(1, 3)).toEqual([
      '  item 1: failed — run c1 — exit 1',
      '  item 2: cancelled out of band (operator) — run c2',
    ]);
    expect(lines).toHaveLength(1 + 10 + 1);
    const long = `exit 3\n${'x'.repeat(5000)}\nfix it`;
    const [, slot] = formatFanOutOutcome(
      fanOutOutcome([{ index: 0, outcome: 'failed', child_run_id: 'c0', error: long }])
    );
    expect(slot).toContain('all of it: archon workflow get c0]');
    expect(slot).toEndWith('x fix it');
    expect(slot!.length).toBeLessThan(800);
    expect(lines.at(-1)).toBe('  … and 16 more (see --json)');
    expect(
      formatFanOutOutcome(fanOutOutcome([{ index: 0, outcome: 'completed', child_run_id: 'c' }]))
    ).toEqual([]);
  });
});
