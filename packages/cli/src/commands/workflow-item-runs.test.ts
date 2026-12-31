/**
 * `--item <key>` on wait: which runs it waits on, and the refusals when the item names none.
 */
import {
  mockWaitForRunAttention,
  spyOnJsonStdout,
  spyOnStderr,
  firstJsonPayload,
  createTestWorkflowHost,
} from '../test-support/workflow-command-harness';
import { describe, it, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { ItemStart } from '@archon/workflows/schemas/item-role';
import {
  QUEUED_START,
  queueStart,
  RETURNED_START,
  returnStart,
} from '../test-support/queued-start-fixture';
import { answered } from '../test-support/answered';
import { queuedStartJson } from './queued-start-text';
import { workflowWaitItemCommand } from './workflow-item-runs';

type ItemRunRow =
  | Pick<WorkflowRun, 'id' | 'workflow_name' | 'status' | 'started_at'>
  | {
      type: 'degraded';
      reason: 'run_unreadable';
      runId: string;
    };

const run = (id: string, status: WorkflowRun['status']): ItemRunRow => ({
  id,
  workflow_name: 'implement',
  status,
  started_at: new Date('2026-11-16T10:00:00.000Z'),
});

function itemHost(runs: ItemRunRow[], starts: ItemStart[] = []): { host: WorkflowHost } {
  const host = createTestWorkflowHost();
  host.deps.store.getItemRuns = async () =>
    ({
      item: { id: 'item-1', projectKey: 'project', key: 'issue-42' },
      runs,
      descendantIds: [],
    }) as unknown as Awaited<ReturnType<WorkflowHost['deps']['store']['getItemRuns']>>;
  host.deps.store.listItemStarts = async () => starts;
  return { host };
}

const LISTED = { workflow: 'plan', cause: null } as const;
const QUEUED: ItemStart = {
  ...LISTED,
  phase: 'queued',
  requestId: QUEUED_START.request.id,
  receivedAt: null,
  role: 'step',
};
const UNPREPARED: ItemStart = {
  ...LISTED,
  ...RETURNED_START,
  phase: 'unprepared',
  startId: null,
  receivedAt: '2026-11-16T10:00:00.000Z',
  role: 'unprepared',
};

describe('wait --item', () => {
  let consoleSpy: ReturnType<typeof spyOn>;
  let stderrSpy: ReturnType<typeof spyOn>;
  let stdoutSpy: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    stderrSpy = spyOnStderr();
    stdoutSpy = spyOnJsonStdout();
    const codebaseDb = await import('@archon/core/db/codebases');
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValue({
      id: 'cb-1',
      name: 'project',
      default_cwd: '/test/path',
      storage_key: null,
    });
  });

  afterEach(async () => {
    consoleSpy.mockRestore();
    stderrSpy.mockRestore();
    stdoutSpy.mockRestore();
    const codebaseDb = await import('@archon/core/db/codebases');
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValue(null);
  });

  it('refuses the whole item when one of its runs cannot be read', async () => {
    const { host } = itemHost([
      run('live', 'running'),
      { type: 'degraded', reason: 'run_unreadable', runId: 'lost' },
    ]);

    const refused = workflowWaitItemCommand(host, 'issue-42', '/test/path', { json: true });
    expect(await answered(refused)).toBe(2);

    expect(mockWaitForRunAttention).not.toHaveBeenCalled();
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({
      ok: false,
      action: 'wait',
      item: 'issue-42',
      refusal: { code: 'item_unreadable', message: expect.any(String), runIds: ['lost'] },
    });
  });

  it.each([
    [
      'attention',
      { kind: 'attention', attention: { kind: 'terminal', runId: 'live', status: 'failed' } },
      0,
      true,
    ],
    ['deadline', { kind: 'deadline', runId: 'live', observedStatus: 'running' }, 3, true],
    ['not_found', { kind: 'not_found', runId: 'live' }, 2, false],
  ] as const)(
    'wait names the run that reported %s, with the run-id form exit status',
    async (kind, result, exitCode, ok) => {
      const { host } = itemHost([run('done', 'completed'), run('live', 'running')]);
      mockWaitForRunAttention.mockResolvedValueOnce(result);

      // A run's deadline does not stop the item's wait; the item's own deadline does.
      const code = await answered<number>(
        workflowWaitItemCommand(host, 'issue-42', '/test/path', {
          json: true,
          timeoutSeconds: 0.01,
        })
      );

      expect(code).toBe(exitCode);

      expect(mockWaitForRunAttention.mock.calls.at(-1)?.[1]).toBe('live');
      const payload = JSON.parse(firstJsonPayload(stdoutSpy));
      expect(payload).toMatchObject({ ok, action: 'wait', item: 'issue-42' });
      expect(payload.results).toHaveLength(1);
      expect(payload.results[0]).toMatchObject(
        kind === 'not_found'
          ? { runId: 'live', refusal: { code: 'unknown_run' } }
          : { runId: 'live', result: kind }
      );
    }
  );

  it('wait refuses an item with no live run instead of blocking', async () => {
    const { host } = itemHost([run('done', 'completed')]);

    const wait = (json: boolean) =>
      answered(workflowWaitItemCommand(host, 'issue-42', '/test/path', { json }), json);
    expect(await wait(true)).toBe(2);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({
      ok: false,
      action: 'wait',
      item: 'issue-42',
      refusal: {
        code: 'no_run',
        message: "No live run on item 'issue-42', and no start waiting.",
        runs: [expect.objectContaining({ id: 'done', status: 'completed' })],
      },
    });

    // Without --json the item's runs are listed under the message.
    const error = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await wait(false)).toBe(2);
      expect(String(error.mock.calls[0]?.[0])).toMatch(/^Error: No live run on item .*\n.*done/);
    } finally {
      error.mockRestore();
    }
  });

  it('refuses an item outside a registered project', async () => {
    const codebaseDb = await import('@archon/core/db/codebases');
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValue(null);
    await expect(
      workflowWaitItemCommand(itemHost([]).host, 'issue-42', '/test/path', { json: true })
    ).rejects.toMatchObject({
      refusal: { code: 'no_project' },
      print: { beside: { action: 'wait', item: 'issue-42' } },
    });
  });

  describe('on a start with no run yet', () => {
    const { id } = QUEUED_START.request;

    it.each([
      ['alone on the item', []],
      ['after runs that have all ended', [run('done', 'completed')]],
    ])('exits 3 as still queued when the deadline passes first, %s', async (_name, runs) => {
      const { host } = itemHost(runs, [QUEUED]);
      queueStart(host);

      const options = { json: true, timeoutSeconds: 0.05 };
      expect(await workflowWaitItemCommand(host, 'issue-42', '/test/path', options)).toBe(3);

      const queued = { ok: true, action: 'wait', runId: id, observedStatus: 'queued' };
      expect(JSON.parse(String(stderrSpy.mock.calls[0]?.[0]))).toEqual({
        ...queued,
        result: 'waiting',
        start: queuedStartJson(QUEUED_START),
      });
      expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({
        ok: true,
        action: 'wait',
        item: 'issue-42',
        results: [{ ...queued, result: 'deadline' }],
      });
    });

    it('is refused and says how the start ended when it is withdrawn', async () => {
      const { host } = itemHost([], [QUEUED]);
      queueStart(host, { status: 'withdrawn' });

      const refused = workflowWaitItemCommand(host, 'issue-42', '/test/path', { json: true });
      expect(await answered(refused)).toBe(2);

      expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({
        ok: false,
        action: 'wait',
        item: 'issue-42',
        results: [
          {
            ok: false,
            runId: id,
            action: 'wait',
            start: { status: 'withdrawn', receiptId: null },
            refusal: {
              code: 'unknown_run',
              message: `Workflow run not found: ${id}\nThe start was withdrawn before it ran.`,
            },
          },
        ],
        refusal: { code: 'no_run', message: expect.any(String), runs: [] },
      });
    });

    it('names a start an older binary recorded by its receipt', async () => {
      const { host } = itemHost([], [UNPREPARED]);
      returnStart(host);
      const wait = (json: boolean) =>
        answered(
          workflowWaitItemCommand(host, 'issue-42', '/test/path', { json, timeoutSeconds: 0.05 }),
          json
        );

      expect(await wait(true)).toBe(3);
      expect(JSON.parse(String(stderrSpy.mock.calls[0]?.[0]))).toMatchObject({
        runId: null,
        observedStatus: 'pending',
        start: { workflow_name: 'plan', receipt_id: RETURNED_START.receiptId },
      });
      expect(JSON.parse(firstJsonPayload(stdoutSpy)).results).toEqual([
        {
          ok: true,
          action: 'wait',
          runId: null,
          result: 'deadline',
          observedStatus: 'pending',
          ...RETURNED_START,
        },
      ]);

      expect(await wait(false)).toBe(3);
      expect(String(consoleSpy.mock.calls.at(-1)?.[0])).toBe(
        `Timed out waiting on the start of receipt ${RETURNED_START.receiptId} (plan) — still pending.`
      );

      returnStart(host, { status: 'complete', withdrawn: true });
      expect(await wait(false)).toBe(2);
      expect(String(consoleSpy.mock.calls.at(-1)?.[0])).toBe(
        `No run came of the start of receipt ${RETURNED_START.receiptId} (plan).\nThe start was withdrawn before it ran.`
      );
    });
  });
});
