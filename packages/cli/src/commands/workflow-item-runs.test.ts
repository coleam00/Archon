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

function itemHost(runs: ItemRunRow[]): { host: WorkflowHost } {
  const host = createTestWorkflowHost();
  host.deps.store.getItemRuns = async () =>
    ({
      item: { id: 'item-1', projectKey: 'project', key: 'issue-42' },
      runs,
      descendantIds: [],
    }) as unknown as Awaited<ReturnType<WorkflowHost['deps']['store']['getItemRuns']>>;
  return { host };
}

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

    expect(await workflowWaitItemCommand(host, 'issue-42', '/test/path', { json: true })).toBe(1);

    expect(mockWaitForRunAttention).not.toHaveBeenCalled();
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({ reason: 'unreadable' });
  });

  it.each([
    [
      'attention',
      { kind: 'attention', attention: { kind: 'terminal', runId: 'live', status: 'failed' } },
      0,
      true,
    ],
    ['deadline', { kind: 'deadline', runId: 'live', observedStatus: 'running' }, 3, true],
    ['not_found', { kind: 'not_found', runId: 'live' }, 1, false],
  ] as const)(
    'wait names the run that reported %s, with the run-id form exit status',
    async (kind, result, exitCode, ok) => {
      const { host } = itemHost([run('done', 'completed'), run('live', 'running')]);
      mockWaitForRunAttention.mockResolvedValueOnce(result);

      // A run's deadline does not stop the item's wait; the item's own deadline does.
      const code = await workflowWaitItemCommand(host, 'issue-42', '/test/path', {
        json: true,
        timeoutSeconds: 0.01,
      });

      expect(code).toBe(exitCode);

      expect(mockWaitForRunAttention.mock.calls.at(-1)?.[1]).toBe('live');
      const payload = JSON.parse(firstJsonPayload(stdoutSpy));
      expect(payload).toMatchObject({ ok, action: 'wait', item: 'issue-42' });
      expect(payload.results).toHaveLength(1);
      expect(payload.results[0]).toMatchObject(
        kind === 'not_found'
          ? { runId: 'live', error: 'not_found' }
          : { runId: 'live', result: kind }
      );
    }
  );

  it('wait refuses an item with no live run instead of blocking', async () => {
    const { host } = itemHost([run('done', 'completed')]);

    expect(await workflowWaitItemCommand(host, 'issue-42', '/test/path', { json: true })).toBe(1);

    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      ok: false,
      action: 'wait',
      item: 'issue-42',
      reason: 'no_run',
    });
  });
});
