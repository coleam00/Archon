// @archon-test-isolated
/** What `archon workflow run` prints while the run it follows is paused on a wait. */
import {
  createTestWorkflowHost,
  mockLogger,
  testHome,
} from '../test-support/workflow-command-harness';
import { afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test';
import { join } from 'node:path';
import { runAttentionLines } from '@archon/workflows/attention-text';
import { CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';
import type { ResourceStartRequestInspection } from '@archon/workflows/resource-start-store';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { mockWorkflowRun } from '@archon/core/test/mocks/workflow-run';
import type { RunStarted } from '@archon/core/operations/run-start-operation';
import { followStartedRun } from './workflow-run-follow';

const RUN_ID = 'followed-run';
const DEADLINE_LINE =
  '  This command wakes the run at its deadline; Ctrl-C stops following and leaves the run paused.';
const STARTED: RunStarted = {
  receiptId: 'receipt-1',
  workflowName: 'deliver',
  status: 'queued',
  runId: RUN_ID,
  start: { receiptId: 'receipt-1', outcome: 'matched', bindings: [] },
};
const credential = { vendor: 'anthropic', source: 'archon', name: 'work' } as const;

let stderrSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  stderrSpy = spyOn(console, 'error').mockImplementation(() => {});
  mockLogger.warn.mockClear();
});
afterEach(() => {
  stderrSpy.mockRestore();
});

/** A run paused at node `implement`, with its deadline an hour off so no wake pass is due. */
function pausedRun(kind: 'quota' | 'time'): WorkflowRun {
  return {
    ...mockWorkflowRun,
    id: RUN_ID,
    codebase_id: null,
    output_root: join(testHome, 'output'),
    status: 'paused',
    metadata: {
      wait: {
        owner: 'node',
        nodeId: 'implement',
        kind,
        pauseId: 'pause-1',
        waitingSince: new Date().toISOString(),
        resumeAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    },
  };
}

/** Follow `paused` over two polls, then its completion: the exit code and the stderr lines. */
async function follow(
  paused: WorkflowRun,
  listEventsForRuns: IWorkflowStore['listEventsForRuns']
): Promise<{ code: number; lines: string[] }> {
  const host = createTestWorkflowHost();
  host.deps.store.getResourceStartRequest = async () =>
    ({ status: 'admitted' }) as ResourceStartRequestInspection;
  // One read resolves the transcript path, then one per poll.
  const reads = [paused, paused, paused];
  host.deps.store.getWorkflowRun = async () =>
    reads.shift() ?? { ...paused, status: 'completed', metadata: {} };
  host.deps.store.listEventsForRuns = listEventsForRuns;
  const code = await followStartedRun(host, STARTED, testHome);
  return { code, lines: stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])) };
}

/** The `node_failed` rows of node `implement`, with `data` as its record. */
const failedWith =
  (data: Record<string, unknown>): IWorkflowStore['listEventsForRuns'] =>
  async () =>
    new Map([
      [
        RUN_ID,
        [
          {
            id: 'failed-1',
            workflow_run_id: RUN_ID,
            event_type: 'node_failed',
            step_index: null,
            step_name: 'implement',
            data,
            created_at: new Date().toISOString(),
          },
        ],
      ],
    ]);

it('names the credential and the switch of a usage-limit wait as workflow get does, once', async () => {
  const run = pausedRun('quota');
  const { code, lines } = await follow(
    run,
    failedWith({ provider: 'claude', binding: { provider: 'claude', credential } })
  );
  expect(lines).toEqual([
    'Workflow paused.',
    ...runAttentionLines(CLI_WORKFLOW_SURFACE, run, { provider: 'claude', credential }).map(
      line => `  ${line}`
    ),
    DEADLINE_LINE,
  ]);
  expect(lines.join('\n')).toContain("anthropic credential 'work'");
  expect(lines.join('\n')).toContain('archon credential use --vendor anthropic');
  expect(code).toBe(0);
});

it.each<[string, IWorkflowStore['listEventsForRuns'], number]>([
  ['the failure recorded none', failedWith({ provider: 'claude' }), 0],
  ['its record cannot be read', () => Promise.reject(new Error('damaged event row')), 1],
])('offers no switch and keeps following when %s', async (_why, listEvents, warnings) => {
  const { code, lines } = await follow(pausedRun('quota'), listEvents);
  expect(lines.join('\n')).toContain("at 'implement'; tries again by itself at");
  expect(lines).toContain(DEADLINE_LINE);
  expect(lines.join('\n')).not.toContain('credential use');
  expect(mockLogger.warn).toHaveBeenCalledTimes(warnings);
  expect(code).toBe(0);
});

it('prints nothing for a time wait', async () => {
  const listEvents = mock(failedWith({}));
  const { code, lines } = await follow(pausedRun('time'), listEvents);
  expect(lines).toEqual([]);
  expect(listEvents).not.toHaveBeenCalled();
  expect(code).toBe(0);
});

it('says a paused run stays paused when Ctrl-C stops the follow, and how to end it', async () => {
  const interrupted = follow(pausedRun('quota'), failedWith({ provider: 'claude' }));
  // The follower announces the pause once it has read the run, and listens for SIGINT by then.
  while (stderrSpy.mock.calls.length === 0) await Bun.sleep(5);
  process.emit('SIGINT');
  const { code, lines } = await interrupted;
  expect(lines.at(-1)).toBe(
    `Stopped following; run ${RUN_ID} stays paused. Abandon it with: archon workflow abandon --run ${RUN_ID}`
  );
  expect(code).toBe(130);
});
