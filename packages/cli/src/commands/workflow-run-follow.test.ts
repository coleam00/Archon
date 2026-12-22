/**
 * What a followed `archon workflow run` prints of a run that failed before its first node, and of
 * one paused on a wait.
 */
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { RunStarted } from '@archon/core/operations/run-start-operation';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { runAttentionLines } from '@archon/workflows/attention-text';
import { CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { WorkflowCredentialPreflightError } from '@archon/workflows/run-preflight';
import { RunModelPresetValidationError } from '@archon/workflows/model-validation';
import { failureStopReason } from '@archon/workflows/workflow-run-failure';
import { makeContinuationRun } from '../test-support/workflow-continuation-fixture';
import { followStartedRun } from './workflow-run-follow';

const track = trackTempRoots();
const previousHome = process.env.ARCHON_HOME;
let home = '';
let stderr: ReturnType<typeof spyOn>;

beforeEach(() => {
  home = track(mkdtempSync(join(tmpdir(), 'archon-run-follow-end-')));
  process.env.ARCHON_HOME = home;
  stderr = spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  stderr.mockRestore();
  if (previousHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = previousHome;
});

const INSPECT = 'Workflow run run-1 failed. Inspect it: archon workflow get run-1';

type ListEvents = IWorkflowStore['listEventsForRuns'];

/**
 * Follow a run whose row reads as `rows` in turn, the last one from then on: the exit code and
 * the lines it printed. The first read resolves the transcript path, then each poll reads once.
 */
async function follow(rows: [WorkflowRun, ...WorkflowRun[]], listEventsForRuns?: ListEvents) {
  const [run] = rows;
  const reads = [...rows];
  const host = {
    deps: {
      store: {
        getResourceStartRequest: async () => ({ status: 'admitted' }),
        getWorkflowRun: async () => (reads.length > 1 ? reads.shift() : reads[0]),
        listEventsForRuns,
      },
    },
    records: { codebases: { getCodebase: async () => null } },
  } as unknown as WorkflowHost;
  const start: RunStarted = {
    receiptId: 'receipt-1',
    workflowName: run.workflow_name,
    status: 'queued',
    runId: run.id,
    start: { receiptId: 'receipt-1', outcome: 'matched', bindings: [] },
  };
  const code = await followStartedRun(host, start, home);
  return { code, lines: stderr.mock.calls.map((call: unknown[]) => String(call[0])) };
}

/** Follow a run whose launch already failed with `error`: the exit code and what it printed. */
async function followFailedLaunch(error: string, preflightRefusal: boolean) {
  const { code, lines } = await follow([
    makeContinuationRun({
      status: 'failed',
      output_root: join(home, 'workspaces', 'acme', 'web'),
      metadata: {
        error,
        stop_reason: failureStopReason({ exitReason: 'launch_failed', preflightRefusal }),
      },
    }),
  ]);
  return { code, printed: lines.join('\n') };
}

test.each([
  new WorkflowCredentialPreflightError({ provider: 'codex', vendor: 'openai' }, 'not logged in'),
  new RunModelPresetValidationError({
    kind: 'effort-not-offered',
    binding: { kind: 'node', nodeId: 'one' },
    provider: 'claude',
    model: 'opus',
    effort: 'max',
    offered: ['low', 'high'],
    field: 'effort',
  }),
])('a start refused in preflight prints its refusal, then where to inspect it: %p', async error => {
  expect(await followFailedLaunch(error.message, true)).toEqual({
    code: 1,
    printed: `${error.message}\n${INSPECT}`,
  });
});

test('a launch that failed for another reason keeps its error to `workflow get`', async () => {
  expect(await followFailedLaunch('setup failed in /private/path', false)).toEqual({
    code: 1,
    printed: INSPECT,
  });
});

const DEADLINE_LINE =
  '  This command wakes the run at its deadline; Ctrl-C stops following and leaves the run paused.';
const credential = { vendor: 'anthropic', source: 'archon', name: 'work' } as const;

/** A run paused at node `implement`, with its deadline an hour off so no wake pass is due. */
function pausedRun(kind: 'quota' | 'time'): WorkflowRun {
  return makeContinuationRun({
    output_root: join(home, 'workspaces', 'acme', 'web'),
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
  });
}

/** Follow `paused` over two polls, then its completion. */
const followPause = (paused: WorkflowRun, listEvents: ListEvents) =>
  follow([paused, paused, paused, { ...paused, status: 'completed', metadata: {} }], listEvents);

/** The `node_failed` rows of node `implement`, with `data` as its record. */
const failedWith =
  (data: Record<string, unknown>): ListEvents =>
  async () =>
    new Map([
      [
        'run-1',
        [
          {
            id: 'failed-1',
            workflow_run_id: 'run-1',
            event_type: 'node_failed',
            step_index: null,
            step_name: 'implement',
            data,
            created_at: new Date().toISOString(),
          },
        ],
      ],
    ]);

test('names the credential and the switch of a usage-limit wait as workflow get does, once', async () => {
  const run = pausedRun('quota');
  const { code, lines } = await followPause(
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

test.each<[string, ListEvents]>([
  ['the failure recorded none', failedWith({ provider: 'claude' })],
  ['its record cannot be read', () => Promise.reject(new Error('damaged event row'))],
])('offers no switch and keeps following when %s', async (_why, listEvents) => {
  const { code, lines } = await followPause(pausedRun('quota'), listEvents);
  expect(lines.join('\n')).toContain("at 'implement'; tries again by itself at");
  expect(lines).toContain(DEADLINE_LINE);
  expect(lines.join('\n')).not.toContain('credential use');
  expect(code).toBe(0);
});

test('prints nothing for a time wait', async () => {
  const listEvents = mock(failedWith({}));
  const { code, lines } = await followPause(pausedRun('time'), listEvents);
  expect(lines).toEqual([]);
  expect(listEvents).not.toHaveBeenCalled();
  expect(code).toBe(0);
});

test('follows a paused run asked to stop until its executor records it cancelled', async () => {
  const run = pausedRun('time');
  const stop_requested = { at: new Date().toISOString(), by: null };
  const stopping: WorkflowRun = { ...run, metadata: { ...run.metadata, stop_requested } };
  const { code, lines } = await follow([
    run,
    stopping,
    stopping,
    { ...stopping, status: 'cancelled' },
  ]);
  expect(lines).toEqual([INSPECT.replace('failed', 'cancelled')]);
  expect(code).toBe(1);
});

test('says a paused run stays paused when Ctrl-C stops the follow, and how to end it', async () => {
  const interrupted = followPause(pausedRun('quota'), failedWith({ provider: 'claude' }));
  // The follower announces the pause once it has read the run, and listens for SIGINT by then.
  while (stderr.mock.calls.length === 0) await Bun.sleep(5);
  process.emit('SIGINT');
  const { code, lines } = await interrupted;
  expect(lines.at(-1)).toBe(
    'Stopped following; run run-1 stays paused. Abandon it with: archon workflow abandon --run run-1'
  );
  expect(code).toBe(130);
});
