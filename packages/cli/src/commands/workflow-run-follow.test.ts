/**
 * What a followed `archon workflow run` prints of a run that failed before its first node, of one
 * paused on a wait and of one its full resource keeps waiting, what it says when Ctrl-C stops it, and when it starts a wake pass for a
 * paused run.
 */
import { afterEach, beforeEach, expect, mock, spyOn, test, type Mock } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { RunStarted } from '@archon/core/operations/run-start-operation';
import { closeDatabase, resetDatabase } from '@archon/core/db/connection';
import { removeCredential, saveCredential, setDefault } from '@archon/core/db/named-credentials';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { createCodebase } from '@archon/core/db/codebases';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { wakerStanding } from '@archon/core/workflows/wake-last-pass';
import { bindingRefusalText } from '@archon/workflows/attention-text';
import { continuationRefusal } from '@archon/workflows/schemas/continuation-refusal';
import type { ToolCallAttention } from '@archon/workflows/schemas/run-attention';
import { OPERATOR_START_BINDING_ID } from '@archon/workflows/schemas/resource-start';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { deadlineWaitCursor, type IWorkflowStore } from '@archon/workflows/store';
import type { ItemStart } from '@archon/workflows/schemas/item-role';
import type { RunHeldStart } from '@archon/workflows/resource-start-store';
import { resourceStartFixtures } from '@archon/workflows/store-conformance';
import { WorkflowCredentialPreflightError } from '@archon/workflows/run-preflight';
import { RunModelPresetValidationError } from '@archon/workflows/model-validation';
import { failureStopReason } from '@archon/workflows/workflow-run-failure';
import { QUEUED_START } from '../test-support/queued-start-fixture';
import { followWakeEnv } from '../utils/follow-wake';
import type { TriggerExecutorLaunch } from '../utils/run-job-escape';
import { makeContinuationRun } from '../test-support/workflow-continuation-fixture';

// The launch is recorded instead of made: no test here starts a process.
const launches: string[][] = [];
/** The environment each launch was given. */
const launchEnvs: Readonly<Record<string, string | undefined>>[] = [];
const realRunJobEscape = await import('../utils/run-job-escape');
mock.module('../utils/run-job-escape', () => ({
  ...realRunJobEscape,
  startTriggerExecutor: async ({ command, env }: TriggerExecutorLaunch) => {
    launchEnvs.push(env);
    return launches.push(realRunJobEscape.triggerExecutorArgs(command));
  },
}));
const { followStartedRun } = await import('./workflow-run-follow');
const { CancelRefusedError } = await import('@archon/core/operations/workflow-operations');
const { workflowLogsCommand } = await import('./workflow-query');
const { workflowContinuationCommand } = await import('./workflow-continuations');
const { followOwner } = await import('./workflow-follow-owner');
const { readCapacityWaitNow } = await import('@archon/workflows/capacity-wait');
const { capacityWaitLines } = await import('./capacity-wait-text');
const { pendingDurableWait } = await import('./workflow-wait-continuation');

const track = trackTempRoots();
const previousHome = process.env.ARCHON_HOME;
let home = '';
let stderr: ReturnType<typeof spyOn>;

beforeEach(() => {
  home = track(mkdtempSync(join(tmpdir(), 'archon-run-follow-end-')));
  process.env.ARCHON_HOME = home;
  stderr = spyOn(console, 'error').mockImplementation(() => undefined);
  launches.length = 0;
  launchEnvs.length = 0;
});

afterEach(() => {
  stderr.mockRestore();
  if (previousHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = previousHome;
});

const INSPECT = 'Workflow run run-1 failed. Inspect it: archon workflow get run-1';

type ListEvents = IWorkflowStore['listEventsForRuns'];
type ListDue = IWorkflowStore['listDueWorkflowContinuations'];

/** Where the followed start's binding stands, as its receipt reads. */
const receiptWith = (binding: Record<string, unknown>) => ({
  id: 'receipt-1',
  reason: null,
  damagedBindings: [],
  bindings: [{ bindingId: OPERATOR_START_BINDING_ID, status: 'complete', ...binding }],
});
const admittedAs = (runId: string) =>
  receiptWith({ disposition: { status: 'admitted', requestId: runId, runId } });
const queuedAs = (requestId: string) =>
  receiptWith({ disposition: { status: 'queued', requestId } });
const NOT_PREPARED = receiptWith({ status: 'pending', error: null });

/** Follow `run` on `store`: the exit code and the lines it printed. */
async function followOn(run: WorkflowRun, store: Partial<IWorkflowStore>) {
  const host = {
    deps: {
      store: {
        getProjectIdentity: async () => null,
        listAttentionClaims: async () => new Map(),
        ...store,
        getStartReceipt: async () => admittedAs(run.id),
      },
    },
    records: {
      codebases: { getCodebase: async () => null },
      isolation: { findLatestByCodebaseAndWorkingPath: async () => null },
    },
  } as unknown as WorkflowHost;
  const start: RunStarted = {
    startId: 'request-1',
    receiptId: 'receipt-1',
    workflowName: run.workflow_name,
    status: 'queued',
    runId: run.id,
    start: { receiptId: 'receipt-1', outcome: 'matched', bindings: [] },
  };
  const code = await followStartedRun(host, start, home, undefined);
  return { code, lines: stderr.mock.calls.map((call: unknown[]) => String(call[0])) };
}

/**
 * Follow a run whose row reads as `rows` in turn, the last one from then on. The first read
 * resolves the transcript path, then each poll reads once.
 */
function follow(
  rows: [WorkflowRun, ...WorkflowRun[]],
  listEventsForRuns?: ListEvents,
  listDueWorkflowContinuations: ListDue = async () => []
) {
  const reads = [...rows];
  return followOn(rows[0], {
    getWorkflowRun: async () => (reads.length > 1 ? reads.shift() : reads[0]) ?? null,
    listEventsForRuns,
    listDueWorkflowContinuations,
  });
}

/** Follow a run whose launch already failed with `error`: the exit code and what it printed. */
async function followFailedLaunch(
  error: string,
  preflightRefusal: boolean,
  store: Partial<IWorkflowStore> = {}
) {
  const run = makeContinuationRun({
    status: 'failed',
    working_path: null,
    output_root: join(home, 'workspaces', 'acme', 'web'),
    metadata: {
      error,
      stop_reason: failureStopReason({ exitReason: 'launch_failed', preflightRefusal }),
    },
  });
  const { code, lines } = await followOn(run, {
    getWorkflowRun: async () => run,
    listEventsForRuns: async () => new Map(),
    readCheckoutRefusal: async () => undefined,
    readRunRepair: async () => null,
    readFailureCarrier: async () => null,
    ...store,
  });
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
])('a start refused in preflight prints its refusal and where to inspect it: %p', async error => {
  const { code, printed } = await followFailedLaunch(error.message, true);
  expect(code).toBe(1);
  expect(printed).toContain(error.message);
  expect(printed).toContain(INSPECT);
});

test('a launch that failed for another reason prints its error and how the work goes on', async () => {
  const { code, printed } = await followFailedLaunch('setup failed in /work/path', false);
  expect(code).toBe(1);
  expect(printed).toContain('setup failed in /work/path');
  expect(printed).toContain('archon workflow restart --run run-1');
});

test('a failed launch still prints its error when how it goes on cannot be read', async () => {
  const { code, printed } = await followFailedLaunch('setup failed in /work/path', false, {
    readRunRepair: async () => {
      throw new Error('database is locked');
    },
  });
  expect(code).toBe(1);
  expect(printed).toContain('setup failed in /work/path');
  expect(printed).toContain(INSPECT);
});

test('a follow of a failed run waits for the start its failure caused, and prints its refusal', async () => {
  const run = makeContinuationRun({
    status: 'failed',
    item_id: 'item-1',
    output_root: join(home, 'workspaces', 'acme', 'web'),
    metadata: { error: 'broken' },
  });
  const limit = {
    ...{ name: 'repairs', starts: 1, granted: 0, used: 1, bindingId: 'b-1', workflow: 'repair' },
    receiptId: 'receipt-2',
    startId: 'start-2',
  };
  const refused = { ...run, metadata: { ...run.metadata, item_stopped: { summary: null, limit } } };
  const unprepared: ItemStart = {
    phase: 'unprepared',
    startId: 'start-2',
    receiptId: 'receipt-2',
    bindingId: 'b-1',
    workflow: 'repair',
    receivedAt: '2026-12-01T10:00:00.000Z',
    cause: { kind: 'run_failed', runId: run.id, sourceInstanceId: 'b-1' },
    role: 'unprepared',
  };
  let reads = 0;
  const stdout = spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    const { code } = await onPollClock(() =>
      followOn(run, {
        // The limit refusal is written as the start leaves the unprepared ones.
        getWorkflowRun: async () => run,
        listStoppedItemRuns: async () => [reads > 1 ? refused : run],
        listItemStarts: async () => (reads++ === 0 ? [unprepared] : []),
        getItem: async () => null,
      })
    );
    expect(code).toBe(1);
    const printed = stdout.mock.calls.flat().join('\n');
    expect(printed).toContain('archon start inspect start-2');
    expect(printed).toContain('archon start retry --start start-2 --grant');
  } finally {
    stdout.mockRestore();
  }
});

/** A running run whose recorded executor is process `pid` on `host`. */
function runningRun(host: string, pid: number, extra: WorkflowRun['metadata'] = {}): WorkflowRun {
  const uid = process.getuid?.();
  return makeContinuationRun({
    output_root: join(home, 'workspaces', 'acme', 'web'),
    status: 'running',
    metadata: {
      execution_owner: { host, pid, ...(uid === undefined ? {} : { uid }) },
      execution_claim: 'claim-1',
      ...extra,
    },
  });
}

// No process has this id, so its owner is provably gone.
const GONE_PID = 2147483646;

/** Follow `run`, whose row never changes, on a store that answers only reads. */
const followUnchanged = (run: WorkflowRun) =>
  onPollClock(() =>
    followOn(run, { getWorkflowRun: async () => run, findChildRuns: async () => [] })
  );

test('a run whose process is gone ends the follow, with the commands that move it on', async () => {
  const { code, lines } = await followUnchanged(runningRun(hostname(), GONE_PID));
  expect(code).toBe(1);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('Run run-1 is running but its owner is gone');
  expect(lines[0]).toContain('archon workflow resume --run run-1');
  expect(lines[0]).toContain('archon workflow abandon --run run-1');
});

test.each(['running', 'paused'] as const)(
  'a %s run asked to stop whose process is gone ends the follow and names only abandon',
  async status => {
    const stop_requested = { at: new Date().toISOString(), by: null };
    const run = { ...runningRun(hostname(), GONE_PID, { stop_requested }), status };
    const { code, lines } = await followUnchanged(run);
    expect(code).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('archon workflow abandon --run run-1');
    expect(lines[0]).not.toContain('resume');
  }
);

/** A parent paused on `child-1`, a running sub-run whose process is gone. */
function parentOfLostChild(childMetadata: WorkflowRun['metadata'] = {}) {
  const child: WorkflowRun = {
    ...runningRun(hostname(), GONE_PID, childMetadata),
    id: 'child-1',
    parent_run_id: 'run-1',
  };
  const parent: WorkflowRun = {
    ...runningRun(hostname(), GONE_PID, {
      wait: {
        owner: 'node',
        nodeId: 'sub',
        kind: 'children',
        pauseId: 'sub-1',
        waitingSince: '2026-08-28T10:00:00.000Z',
        childRunIds: ['child-1'],
      },
    }),
    status: 'paused',
  };
  return { parent, child };
}

const LONG_CALL: ToolCallAttention = {
  streamId: 'stream-1',
  nodeId: 'build',
  provider: 'claude',
  toolCallId: 'call-1',
  name: 'Bash',
  startedAt: '2026-08-28T10:00:00.000Z',
  lastProgressAt: '2026-08-28T10:00:00.000Z',
  raisedAt: '2026-08-28T10:01:00.000Z',
  thresholdMs: 1_000,
};

test.each([
  ['whose process is gone', {}],
  ['whose process died in a long tool call', { tool_call_attention: [LONG_CALL] }],
])(
  'a parent waiting on a sub-run %s ends the follow and names the sub-run',
  async (_, metadata) => {
    const { parent, child } = parentOfLostChild(metadata);
    const { code, lines } = await onPollClock(() =>
      followOn(parent, {
        getWorkflowRun: async id => (id === 'child-1' ? child : parent),
        findChildRuns: async id => (id === 'run-1' ? [child] : []),
      })
    );
    expect(code).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Run run-1 waits on its sub-run child-1');
    expect(lines[0]).toContain('archon workflow resume --run child-1');
  }
);

test.each([
  ['never began', 'pending', {}],
  [
    'was asked to stop',
    'running',
    { stop_requested: { at: '2026-12-01T10:00:00.000Z', by: null } },
  ],
] as const)(
  'a parent waiting on a lost sub-run that %s names only abandon of it',
  async (_, status, metadata) => {
    const { parent, child: running } = parentOfLostChild(metadata);
    const child = { ...running, status };
    const { lines } = await onPollClock(() =>
      followOn(parent, {
        getWorkflowRun: async id => (id === 'child-1' ? child : parent),
        findChildRuns: async id => (id === 'run-1' ? [child] : []),
      })
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('archon workflow abandon --run child-1');
    expect(lines[0]).not.toContain('resume');
  }
);

/** `parent` paused on `childRunIds`, with items it has not started yet. */
function fanOutOf(parent: WorkflowRun, childRunIds: string[], unspawnedItems = 1): WorkflowRun {
  const wait = { ...(parent.metadata.wait as object), childRunIds, unspawnedItems };
  return { ...parent, metadata: { ...parent.metadata, wait } };
}

/** Follow `parent`, whose tree has no process left, and expect the end to name `runId`. */
async function expectNamed(runId: string, parent: WorkflowRun, below: WorkflowRun[]) {
  const rows = new Map([parent, ...below].map(row => [row.id, row]));
  const { code, lines } = await onPollClock(() =>
    followOn(parent, {
      getWorkflowRun: async id => rows.get(id) ?? null,
      findChildRuns: async id => below.filter(row => row.parent_run_id === id),
    })
  );
  expect(code).toBe(1);
  expect(lines[0]).toContain(`Run run-1 waits on its sub-run ${runId}`);
}

test.each([
  ['a finished sub-run before the lost one', ['child-0', 'child-1']],
  ['the lost sub-run first', ['child-1', 'child-0']],
])('a parent with %s names the lost one', async (_, childRunIds) => {
  const { parent, child } = parentOfLostChild();
  const finished: WorkflowRun = { ...child, id: 'child-0', status: 'completed' };
  await expectNamed('child-1', fanOutOf(parent, childRunIds), [finished, child]);
});

test('a parent whose sub-run waits on its own finished sub-run names that sub-run, as attention does', async () => {
  const { parent, child } = parentOfLostChild();
  const finished: WorkflowRun = { ...child, id: 'child-0', status: 'completed' };
  const middle: WorkflowRun = {
    ...fanOutOf(parent, ['grandchild-1'], 0),
    id: 'child-1',
    parent_run_id: 'run-1',
  };
  const grandchild: WorkflowRun = {
    ...finished,
    id: 'grandchild-1',
    parent_run_id: 'child-1',
  };
  await expectNamed('child-1', fanOutOf(parent, ['child-0', 'child-1']), [
    finished,
    middle,
    grandchild,
  ]);
});

test('a loss is asked for only every few seconds, outlives a failed read, and ends with the execution', async () => {
  const { parent, child } = parentOfLostChild();
  let reads = 0;
  let failing = false;
  const store = {
    getWorkflowRun: async (id: string) => {
      reads++;
      if (failing) throw new Error('database is locked');
      return id === 'child-1' ? child : parent;
    },
    findChildRuns: async (id: string) => (id === 'run-1' ? [child] : []),
  } as Partial<IWorkflowStore> as IWorkflowStore;
  let now = Date.now();
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  const lostOwner = followOwner({ deps: { store } });
  try {
    expect(await lostOwner(parent)).toBeUndefined();
    now += 60_000;
    expect((await lostOwner(parent))?.id).toBe('child-1');
    reads = 0;
    expect((await lostOwner(parent))?.id).toBe('child-1');
    expect(reads).toBe(0);

    failing = true;
    now += 60_000;
    expect((await lostOwner(parent))?.id).toBe('child-1');
    expect(reads).toBeGreaterThan(0);
    const resumed = { ...parent, metadata: { ...parent.metadata, execution_claim: 'claim-2' } };
    expect(await lostOwner(resumed)).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});

test('logs --follow says once that the process is gone, and follows the run to its end', async () => {
  const run = runningRun(hostname(), GONE_PID);
  const logs = join(home, 'workspaces', 'acme', 'web', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'run-1.jsonl'), '{}\n');
  const written: string[] = [];
  const write = spyOn(process.stderr, 'write').mockImplementation(((
    text: unknown,
    ...rest: unknown[]
  ) => {
    written.push(String(text));
    const done = rest.at(-1);
    if (typeof done === 'function') done();
    return true;
  }) as typeof process.stderr.write);
  const stdout = spyOn(process.stdout, 'write').mockImplementation(((
    _text: unknown,
    ...rest: unknown[]
  ) => {
    const done = rest.at(-1);
    if (typeof done === 'function') done();
    return true;
  }) as typeof process.stdout.write);
  const endsAt = Date.now() + 60_000;
  let readCompleted = false;
  const host = {
    deps: {
      store: {
        getWorkflowRun: async () => {
          if (Date.now() < endsAt) return run;
          readCompleted = true;
          return { ...run, status: 'completed' };
        },
        findChildRuns: async () => [],
        getResourceStartRequest: async () => null,
      },
    },
    records: { codebases: { getCodebase: async () => null } },
  } as unknown as WorkflowHost;
  try {
    expect(await onPollClock(() => workflowLogsCommand(host, 'run-1', true))).toBe(0);
  } finally {
    write.mockRestore();
    stdout.mockRestore();
  }
  expect(readCompleted).toBe(true);
  expect(written.filter(text => text.includes('archon workflow abandon --run run-1'))).toHaveLength(
    1
  );
});

test('a run whose owner cannot be ruled out is followed to its end', async () => {
  const run = runningRun('other-host.invalid', GONE_PID);
  const endsAt = Date.now() + 60_000;
  const { code, lines } = await onPollClock(() =>
    followOn(run, {
      getWorkflowRun: async () => (Date.now() < endsAt ? run : { ...run, status: 'completed' }),
      findChildRuns: async () => [],
    })
  );
  expect(lines).toEqual([]);
  expect(code).toBe(0);
});

const DEADLINE_LINE =
  '  This command wakes the run when it comes due; Ctrl-C stops following and leaves the run paused.';
const credential = { vendor: 'anthropic', source: 'archon', name: 'work' } as const;

/** A run paused at node `implement`, by default with its deadline an hour off. */
function pausedRun(kind: 'quota' | 'time', inMs = 3_600_000): WorkflowRun {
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
        resumeAt: new Date(Date.now() + inMs).toISOString(),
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
    expect.stringContaining(
      "  Waiting out the claude usage or rate limit on anthropic credential 'work' at 'implement'; tries again by itself at "
    ),
    expect.stringContaining('archon credential use --vendor anthropic'),
    '  Retry sooner: `archon workflow resume --run run-1`',
    '  Stop it: `archon workflow abandon --run run-1`',
    DEADLINE_LINE,
  ]);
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

test('ends, and no longer says that it wakes the run, once a host gave up on it', async () => {
  const paused = pausedRun('quota');
  const wait = pendingDurableWait(paused);
  if (wait === undefined) throw new Error('Missing fixture wait');
  const { stepName: nodeId, cursor } = wait;
  const { resumeAt, pauseId } = cursor;
  const givenUp: WorkflowRun = {
    ...paused,
    metadata: {
      ...paused.metadata,
      continuation_given_up: {
        reason: 'checkout_gone',
        at: new Date().toISOString(),
        attempts: 1,
        path: '/gone',
        cursor: { kind: 'wait', nodeId, resumeAt, pauseId },
      },
    },
  };
  const { code, lines } = await follow([paused, paused, givenUp], failedWith({}));
  const announced = lines.indexOf(DEADLINE_LINE);
  expect(announced).toBeGreaterThan(0);
  const [end, ...more] = lines.slice(announced + 1);
  expect(more).toEqual([]);
  expect(end).toStartWith(
    'Run run-1:\n  Needs a look: the worktree it runs in (/gone) was removed'
  );
  expect(end).toContain('archon workflow restart --run run-1');
  expect(end).not.toContain('workflow resume');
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
    'Stopped following; run run-1 stays paused. Abandon it, or learn what ends it instead, with: archon workflow abandon --run run-1'
  );
  expect(code).toBe(130);
});

test('says a paused run asked to stop is stopping when Ctrl-C stops the follow', async () => {
  const run = pausedRun('quota');
  const stop_requested = { at: new Date().toISOString(), by: null };
  const stopping: WorkflowRun = { ...run, metadata: { ...run.metadata, stop_requested } };
  const interrupted = follow([run, run, stopping], failedWith({ provider: 'claude' }));
  while (stderr.mock.calls.length === 0) await Bun.sleep(5);
  process.emit('SIGINT');
  const { code, lines } = await interrupted;
  expect(lines.at(-1)).toBe(
    'Stopped following; run run-1 is stopping. Inspect it: archon workflow get run-1'
  );
  expect(code).toBe(130);
});

type CancelWorkflow = WorkflowHost['operations']['cancelWorkflow'];
type Standing = Pick<RunStarted, 'status' | 'runId'>;
const QUEUED: Standing = { status: 'queued', runId: 'request-1' };

/**
 * Follow a start whose receipt reads as `receipts` in turn, one a poll, the last from then on;
 * `onLast` runs as the last is first read. The store has no write, so a follow that wrote
 * anything would throw.
 */
async function followReceipts(
  standing: Standing,
  receipts: readonly unknown[],
  onLast: () => void = () => undefined,
  store: Partial<IWorkflowStore> = {},
  { callingRunId, ...operations }: { callingRunId?: string; cancelWorkflow?: CancelWorkflow } = {}
) {
  const reads = [...receipts];
  const host = {
    deps: {
      store: {
        ...store,
        getStartReceipt: async () => {
          if (reads.length === 1) onLast();
          return reads.length > 1 ? reads.shift() : reads[0];
        },
      },
    },
    operations,
    records: { codebases: { getCodebase: async () => null } },
  } as unknown as WorkflowHost;
  const start: RunStarted = {
    startId: 'request-1',
    receiptId: 'receipt-1',
    workflowName: 'slotted',
    ...standing,
    start: { receiptId: 'receipt-1', outcome: 'matched', bindings: [] },
  };
  const code = await onPollClock(() => followStartedRun(host, start, home, callingRunId));
  return { code, lines: stderr.mock.calls.map((call: unknown[]) => String(call[0])) };
}
const interrupt = (): void => void process.emit('SIGINT');

test.each<[string, Standing]>([
  ['queued from the start', QUEUED],
  ['queued while it was followed', { status: 'pending', runId: null }],
])('says a start %s is still queued when Ctrl-C stops the follow', async (_when, standing) => {
  expect(await followReceipts(standing, [queuedAs('request-1')], interrupt)).toEqual({
    code: 130,
    lines: [
      'Stopped following; start request-1 is still queued. Withdraw it with: archon start withdraw --start request-1',
    ],
  });
});

const KEEPS_WAITING =
  'Stopped following; the start keeps waiting for its host. Inspect it: archon start inspect request-1, or withdraw it with: archon start withdraw --start request-1';
const SENT_BACK =
  'The start was sent back from the queue to be prepared again; still following it.';

test('says a start no drain prepared keeps waiting when Ctrl-C stops the follow', async () => {
  const pending = { status: 'pending', runId: null } as const;
  expect(await followReceipts(pending, [NOT_PREPARED], interrupt)).toEqual({
    code: 130,
    lines: [KEEPS_WAITING],
  });
});

test('follows a start sent back to preparation to the run it becomes, and exits with its result', async () => {
  const run = makeContinuationRun({
    id: 'request-1',
    status: 'failed',
    output_root: join(home, 'workspaces', 'acme', 'web'),
  });
  const receipts = [
    queuedAs('request-1'),
    NOT_PREPARED,
    NOT_PREPARED,
    queuedAs('request-1'),
    queuedAs('request-1'),
    admittedAs('request-1'),
  ];
  const getWorkflowRun = async (id: string) => (id === run.id ? run : null);
  const step = { workflow_run_id: run.id, event_type: 'node_failed' } as WorkflowEventRow;
  const listEventsForRuns = async () => new Map([[run.id, [step]]]);
  const store = { getWorkflowRun, listEventsForRuns };
  expect(await followReceipts(QUEUED, receipts, undefined, store)).toEqual({
    code: 1,
    lines: [SENT_BACK, 'Workflow run request-1 failed. Inspect it: archon workflow get request-1'],
  });
});

test('names the start when Ctrl-C stops the follow of a start that was sent back', async () => {
  expect(await followReceipts(QUEUED, [queuedAs('request-1'), NOT_PREPARED], interrupt)).toEqual({
    code: 130,
    lines: [SENT_BACK, KEEPS_WAITING],
  });
});

test.each<[string, Record<string, unknown>, string]>([
  ['withdrawn', { withdrawn: true }, 'The start was withdrawn before it ran.'],
  [
    'skipped',
    { disposition: { status: 'skipped', requestId: 'request-1' } },
    'The start was skipped, so it will not run.',
  ],
])('ends with exit 2 when the start is %s, and says how', async (_how, binding, text) => {
  expect(
    await followReceipts(QUEUED, [queuedAs('request-1'), NOT_PREPARED, receiptWith(binding)])
  ).toEqual({ code: 2, lines: [SENT_BACK, `Error: ${text}`] });
  expect(await followReceipts(QUEUED, [receiptWith(binding)])).toMatchObject({ code: 2 });
});

test('ends with exit 2 when the start is refused after it was sent back, says why, and records that its caller was told', async () => {
  const refusal = { reason: 'checkout_refused', problem: 'run 1234 holds the checkout' } as const;
  const refused = receiptWith({
    status: 'rejected',
    error: 'launch_preparation_failed',
    refusal,
  });
  const recordAnswerOwed = mock(async (_receiptId: string, _owed: boolean) => undefined);
  expect(
    await followReceipts(QUEUED, [queuedAs('request-1'), NOT_PREPARED, refused], undefined, {
      recordAnswerOwed,
    })
  ).toEqual({
    code: 2,
    lines: [SENT_BACK, expect.stringContaining(bindingRefusalText(refusal))],
  });
  expect(recordAnswerOwed.mock.calls).toEqual([['receipt-1', false]]);
});

/**
 * Follow a start that waits, made from a node of run `outer`, a sub-run of `top`. Each look at the
 * queue finds it held by the next of `holders`, the last from then on.
 */
async function followFromNode(
  holders: readonly (readonly string[])[],
  {
    holds = 'checkout',
    onLook,
    receipts = [queuedAs('request-1')],
    withdrawn,
    ...store
  }: {
    holds?: RunHeldStart['holds'];
    onLook?: () => void;
    receipts?: readonly unknown[];
    withdrawn?: Awaited<ReturnType<IWorkflowStore['withdrawQueuedResourceStart']>>;
  } & Partial<IWorkflowStore> = {}
) {
  const left = [...holders];
  const listRunHeldStarts = mock(async () => {
    onLook?.();
    const runs = (left.length > 1 ? left.shift() : left[0]) ?? [];
    return [{ requestId: 'request-1', resource: 'r1', holds, runs }];
  });
  const withdrawQueuedResourceStart = mock(async () => withdrawn ?? { launch: { run: {} } });
  const followed = await followReceipts(
    QUEUED,
    receipts,
    undefined,
    {
      getRunAncestry: async () => [makeContinuationRun({ id: 'top' })],
      listRunHeldStarts,
      withdrawQueuedResourceStart:
        withdrawQueuedResourceStart as unknown as IWorkflowStore['withdrawQueuedResourceStart'],
      ...store,
    },
    { callingRunId: 'outer' }
  );
  return { ...followed, listRunHeldStarts, withdrawQueuedResourceStart };
}
/** The queue's state for a while, then an end of the start that is not the follow's. */
const QUEUED_FOR_A_WHILE = [
  ...Array.from({ length: 25 }, () => queuedAs('request-1')),
  receiptWith({ withdrawn: true }),
];
const ENDED_ELSEWHERE = 'Error: The start was withdrawn before it ran.';

test.each<[string, RunHeldStart['holds'], string[], string]>([
  [
    'the checkout its caller holds',
    'checkout',
    ['outer'],
    'run outer, which holds the checkout it needs. It was withdrawn. Use a `workflow:` node, start it with `archon workflow run --no-follow`, so that it runs afterwards, or run it in a separate worktree.',
  ],
  [
    'a checkout an ancestor of its caller holds',
    'checkout',
    ['top'],
    'run top, which holds the checkout it needs.',
  ],
  [
    'a resource its caller and an ancestor fill',
    'slot',
    ['top', 'outer'],
    "run top and run outer, which hold resource 'r1'. It was withdrawn. Use a `workflow:` node, or start it with `archon workflow run --no-follow`, so that it runs afterwards.",
  ],
  [
    'the item its caller is on',
    'item',
    ['outer'],
    'run outer, which holds the item it is on. It was withdrawn. Instead, start it with `archon workflow run --no-follow`, so that it runs afterwards.',
  ],
  [
    'the run limit its caller fills',
    'run-limit',
    ['outer'],
    'run outer, which holds the only place in the run limit (`concurrency.runs`). It was withdrawn. Use a `workflow:` node, or start it with `archon workflow run --no-follow`, so that it runs afterwards.',
  ],
  [
    'the run limit the tree of its caller fills',
    'run-limit',
    ['top'],
    'run top, which holds the only place in the run limit (`concurrency.runs`).',
  ],
])(
  'a start from a node that waits for %s is withdrawn and refused at once',
  async (_what, holds, runs, text) => {
    const { code, lines, withdrawQueuedResourceStart, listRunHeldStarts } = await followFromNode(
      [runs],
      { holds }
    );
    expect(code).toBe(2);
    expect(lines).toEqual([
      expect.stringContaining(
        `Error: The start would wait for itself: it was made from inside ${text}`
      ),
    ]);
    expect(withdrawQueuedResourceStart.mock.calls).toEqual([['request-1']] as never);
    expect(listRunHeldStarts).toHaveBeenCalledTimes(1);
  }
);

test('a start from a node that first waits for another run is refused once it waits for its caller', async () => {
  const { code, lines, listRunHeldStarts } = await followFromNode([['other'], ['outer']]);
  expect(code).toBe(2);
  expect(lines).toEqual([expect.stringContaining('from inside run outer,')]);
  expect(listRunHeldStarts).toHaveBeenCalledTimes(2);
});

test.each<[string, RunHeldStart['holds'], string[]]>([
  ['another run', 'checkout', ['other']],
  ['its caller or another run, whichever ends first', 'checkout', ['outer', 'other']],
  ['a place its caller or another run holds', 'run-limit', ['outer', 'other']],
])('a start from a node that waits for %s keeps waiting', async (_what, holds, runs) => {
  const { lines, listRunHeldStarts, withdrawQueuedResourceStart } = await followFromNode([runs], {
    holds,
    receipts: QUEUED_FOR_A_WHILE,
  });
  expect(lines).toEqual([ENDED_ELSEWHERE]);
  // The read decides every queue, so it is made every few seconds, not at every poll.
  expect(listRunHeldStarts).toHaveBeenCalledTimes(3);
  expect(withdrawQueuedResourceStart).not.toHaveBeenCalled();
});

test('a look that fails ends no follow, and the next one asks again', async () => {
  const getRunAncestry = mock(async (): Promise<WorkflowRun[]> => []);
  getRunAncestry.mockRejectedValueOnce(new Error('store unreachable'));
  const { lines } = await followFromNode([['outer']], { getRunAncestry });
  expect(lines).toEqual([expect.stringContaining('from inside run outer,')]);
  expect(getRunAncestry).toHaveBeenCalledTimes(2);
});

test('a start that left the queue before its withdrawal is followed on', async () => {
  const { lines, withdrawQueuedResourceStart } = await followFromNode([['outer']], {
    receipts: [queuedAs('request-1'), receiptWith({ withdrawn: true })],
    withdrawn: { status: 'admitted', origin: null },
  });
  expect(withdrawQueuedResourceStart).toHaveBeenCalledTimes(1);
  expect(lines).toEqual([ENDED_ELSEWHERE]);
});

test('Ctrl-C leaves a start that waits for its caller queued', async () => {
  const { code, withdrawQueuedResourceStart } = await followFromNode([['outer']], {
    onLook: interrupt,
  });
  expect(code).toBe(130);
  expect(withdrawQueuedResourceStart).not.toHaveBeenCalled();
});

test('a start made outside a node reads nothing about who holds it', async () => {
  // The store has neither read, so a follow that made one would throw.
  expect(await followReceipts(QUEUED, QUEUED_FOR_A_WHILE)).toEqual({
    code: 2,
    lines: [ENDED_ELSEWHERE],
  });
});

/** Follow an admitted start from a node of `outer` whose claim waits as `wait` says, then completes. */
async function followUnclaimed(
  wait: { kind: string; heldBy: string },
  options: {
    cancelWorkflow?: Mock<CancelWorkflow>;
    ancestry?: IWorkflowStore['getRunAncestry'];
  } = {}
) {
  const run = {
    id: 'request-1',
    output_root: join(home, 'workspaces', 'acme', 'web'),
  };
  const start_wait = { ...wait, since: '2026-12-08T15:00:00.000Z' };
  const waiting = makeContinuationRun({ ...run, status: 'pending', metadata: { start_wait } });
  const {
    cancelWorkflow = mock<CancelWorkflow>(async () => ({ kind: 'pending', run: waiting })),
    ancestry = async () => [],
  } = options;
  let polls = 0;
  const followed = await followReceipts(
    { status: 'admitted', runId: run.id },
    [admittedAs(run.id)],
    undefined,
    {
      getWorkflowRun: async () =>
        ++polls > 20 ? makeContinuationRun({ ...run, status: 'completed' }) : waiting,
      getRunAncestry: ancestry,
    },
    { callingRunId: 'outer', cancelWorkflow }
  );
  return { ...followed, cancelWorkflow };
}

test.each(['checkout', 'item'])(
  'an admitted start whose claim waits for the %s its caller holds is cancelled and refused',
  async kind => {
    const { code, lines, cancelWorkflow } = await followUnclaimed({ kind, heldBy: 'outer' });
    expect(code).toBe(2);
    expect(lines).toEqual([
      expect.stringMatching(
        /^Error: .* from inside run outer, which holds .*\. It was cancelled\. /
      ),
    ]);
    expect(cancelWorkflow.mock.calls).toEqual([['request-1', { kind: 'operator' }]]);
  }
);

test('an admitted start that waits for another run is followed to its end', async () => {
  const { code, cancelWorkflow } = await followUnclaimed({ kind: 'checkout', heldBy: 'other' });
  expect(code).toBe(0);
  expect(cancelWorkflow).not.toHaveBeenCalled();
});

test('an admitted start that began before its cancel is followed to its end', async () => {
  const cancelWorkflow = mock<CancelWorkflow>(async () => {
    throw new CancelRefusedError('starting', 'a live process is starting it');
  });
  const { code, lines } = await followUnclaimed(
    { kind: 'checkout', heldBy: 'outer' },
    { cancelWorkflow }
  );
  expect(cancelWorkflow).toHaveBeenCalled();
  expect({ code, lines }).toEqual({ code: 0, lines: [] });
});

test('Ctrl-C leaves an admitted start that waits for its caller pending', async () => {
  const { code, cancelWorkflow } = await followUnclaimed(
    { kind: 'checkout', heldBy: 'outer' },
    {
      ancestry: async () => {
        interrupt();
        return [];
      },
    }
  );
  expect(code).toBe(130);
  expect(cancelWorkflow).not.toHaveBeenCalled();
});

const POLL_MS = 500;

/** Run `body` with each poll's sleep taken at once, moving the clock on by its length. */
async function onPollClock<T>(body: () => Promise<T>): Promise<T> {
  const sleep = globalThis.setTimeout;
  let now = Date.now();
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((
    done: () => void,
    ms?: number
  ) =>
    ms === POLL_MS
      ? sleep(() => {
          now += ms;
          done();
        }, 0)
      : sleep(done, ms)) as typeof setTimeout);
  try {
    return await body();
  } finally {
    timers.mockRestore();
    clock.mockRestore();
  }
}

const useDefault = (name: string) =>
  setDefault({ vendor: 'anthropic', projectKey: null, name, setBy: 'test' });

interface StoredFollow {
  kind: 'quota' | 'time';
  /** How far off the wait's deadline is. */
  inMs: number;
  /** How long the run is followed before it reads as completed. */
  forMs: number;
  /** Happens a second in. */
  change?: () => Promise<unknown>;
  /** Called at each poll, with the store and the run as it now reads. */
  onPoll?: (store: IWorkflowStore, run: WorkflowRun) => Promise<unknown>;
}

/** Run `body` on a scratch database in the scratch home. */
async function onScratchStore<T>(body: (store: IWorkflowStore) => Promise<T>): Promise<T> {
  const previousUrl = process.env.DATABASE_URL;
  const previousKey = process.env.TOKEN_ENCRYPTION_KEY;
  delete process.env.DATABASE_URL;
  process.env.TOKEN_ENCRYPTION_KEY = 'f'.repeat(64);
  resetDatabase();
  try {
    return await body(createWorkflowStore());
  } finally {
    await closeDatabase();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    if (previousKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = previousKey;
  }
}

/**
 * Follow, on a scratch database, a run that paused on a wait after credential `work` ran out.
 * Returns how often the due list was read.
 */
function followStoredRun(follows: StoredFollow): Promise<number> {
  return onScratchStore(async store => {
    for (const name of ['work', 'personal'])
      await saveCredential({ vendor: 'anthropic', name, kind: 'api_key', apiKey: `${name}-key` });
    await useDefault('work');
    const { id } = await store.createWorkflowRun({ workflow_name: 'limited', user_message: 'go' });
    await store.claimPendingWorkflowRun(id);
    await store.persistWorkflowEvent({
      workflow_run_id: id,
      event_type: 'node_failed',
      step_name: 'implement',
      data: { provider: 'claude', binding: { provider: 'claude', credential } },
    });
    await store.pauseWorkflowRunForWait(
      id,
      {
        owner: 'node',
        nodeId: 'implement',
        kind: follows.kind,
        pauseId: 'limit-1',
        waitingSince: new Date().toISOString(),
        resumeAt: new Date(Date.now() + follows.inMs).toISOString(),
      },
      { kind: 'started', stepName: 'implement' }
    );
    const read = async (): Promise<WorkflowRun> => {
      const run = await store.getWorkflowRun(id);
      if (run === null) throw new Error('the run is gone');
      return { ...run, output_root: join(home, 'workspaces', 'acme', 'web') };
    };
    let reads = 0;
    const listDue = mock(store.listDueWorkflowContinuations);
    await onPollClock(async () =>
      followOn(await read(), {
        ...store,
        listDueWorkflowContinuations: listDue,
        getWorkflowRun: async () => {
          reads += 1;
          if (reads === 4) await follows.change?.();
          const run = await read();
          await follows.onPoll?.(store, run);
          return reads > follows.forMs / POLL_MS
            ? { ...run, status: 'completed', metadata: {} }
            : run;
        },
      })
    );
    return listDue.mock.calls.length;
  });
}

/** Follow a run paused for an hour on a usage limit for 20 seconds, with `change` a second in. */
const followLimitedRun = (change: () => Promise<unknown>) =>
  followStoredRun({ kind: 'quota', inMs: 3_600_000, forMs: 20_000, change });

test('a switch to another credential starts one wake pass before the reset', async () => {
  const dueReads = await followLimitedRun(() => useDefault('personal'));
  expect(launches).toEqual([['workflow', 'wake']]);
  // One read when the pause is seen, one five seconds later, none once the pass is started.
  expect(dueReads).toBe(2);
});

test("a follower's own wake pass leaves no sign that another waker comes, as a wake run by hand does", async () => {
  await followLimitedRun(() => useDefault('personal'));
  expect(launchEnvs).toEqual([expect.objectContaining(followWakeEnv)]);
  // Another home, with no run due, so the pass has nothing to resume.
  process.env.ARCHON_HOME = track(mkdtempSync(join(tmpdir(), 'archon-follow-wake-')));
  const pass = () =>
    onScratchStore(async store => {
      const host = { deps: { store } } as unknown as WorkflowHost;
      expect(await workflowContinuationCommand(host, { json: true })).toBe(0);
      return (await wakerStanding(new Date())).standing === 'absent';
    });
  Object.assign(process.env, followWakeEnv);
  expect(await pass()).toBe(true);
  // The mark was for that pass alone: the next one here is as if run by hand.
  expect(await pass()).toBe(false);
});

test.each<[string, () => Promise<unknown>]>([
  ['no switch', async () => undefined],
  [
    'a default that names a removed credential',
    async () => {
      await useDefault('personal');
      await removeCredential('anthropic', 'personal');
    },
  ],
])('%s starts no wake pass before the reset', async (_name, change) => {
  const dueReads = await followLimitedRun(change);
  expect(launches).toEqual([]);
  // Twenty seconds of polls, one read per five.
  expect(dueReads).toBe(4);
});

test.each<[string, Omit<StoredFollow, 'forMs' | 'onPoll'>]>([
  ['at its deadline', { kind: 'time', inMs: 10_000 }],
  [
    'after a credential switch',
    { kind: 'quota', inMs: 3_600_000, change: () => useDefault('personal') },
  ],
])(
  'a pass refused %s is followed by one more, after the recorded retry time',
  async (_when, wait) => {
    let retryAt: number | undefined;
    const launchedAt: number[] = [];
    await followStoredRun({
      ...wait,
      forMs: 120_000,
      onPoll: async (store, run) => {
        if (launches.length > launchedAt.length) launchedAt.push(Date.now());
        if (launches.length === 0 || retryAt !== undefined) return;
        // What the first pass records when the run's resource is full.
        const cursor = pendingDurableWait(run)?.cursor;
        if (cursor === undefined) throw new Error('the run is not waiting');
        retryAt = Date.now() + 60_000;
        await store.deferWorkflowContinuation(run.id, new Date(retryAt).toISOString(), cursor);
      },
    });
    expect(launchedAt).toHaveLength(2);
    expect(launchedAt[1]).toBeGreaterThanOrEqual(retryAt ?? Number.POSITIVE_INFINITY);
  }
);

test('a run refused for a missing connection ends the follow with the reason, and is not woken again', async () => {
  const waiting = pausedRun('time', -1_000);
  const refused = {
    ...waiting,
    metadata: {
      ...waiting.metadata,
      continuation_refused: continuationRefusal(waiting.metadata, {
        kind: 'requirement_unmet',
        message: 'connect first',
      }),
    },
  };
  const { code, lines } = await onPollClock(() =>
    follow([waiting, waiting, refused], undefined, async () => [waiting])
  );
  expect(code).toBe(0);
  expect(lines.join('\n')).toContain('connect first');
  expect(launches).toHaveLength(1);
});

test('a pass that is accepted late gets no second one while it starts', async () => {
  const waiting = pausedRun('time', 1_000);
  const starting = Array<WorkflowRun>(40).fill(waiting);
  const running: WorkflowRun = { ...waiting, status: 'running', metadata: {} };
  const { code } = await onPollClock(() =>
    follow(
      [waiting, ...starting, running, { ...running, status: 'completed' }],
      undefined,
      async () => [waiting]
    )
  );
  expect(launches).toHaveLength(1);
  expect(code).toBe(0);
});

/** Follow `run` past its deadline ten seconds off, with `listDue` as the store's due list. */
const followPastDeadline = (run: WorkflowRun, listDue: ListDue) =>
  onPollClock(() =>
    follow(
      [run, ...Array<WorkflowRun>(40).fill(run), { ...run, status: 'completed', metadata: {} }],
      failedWith({ provider: 'claude' }),
      listDue
    )
  );

test('the deadline still gets its wake pass when a pass for the release left the run waiting', async () => {
  await followPastDeadline(pausedRun('quota', 10_000), async () => [pausedRun('quota')]);
  expect(launches).toHaveLength(2);
});

test('the deadline still gets its wake pass when the due list could not be read at first', async () => {
  const listDue = mock<ListDue>(async () => [pausedRun('time')]);
  listDue.mockRejectedValueOnce(new Error('database is locked'));
  const { code } = await followPastDeadline(pausedRun('time', 10_000), listDue);
  expect(launches).toHaveLength(1);
  expect(code).toBe(0);
});

test('a time wait reads the due list once, at its deadline, for its one wake pass', async () => {
  const run = pausedRun('time', 10_000);
  const readAt: number[] = [];
  await followPastDeadline(run, async now => {
    readAt.push(now.getTime());
    return [run];
  });
  expect(launches).toHaveLength(1);
  expect(readAt).toHaveLength(1);
  expect(readAt[0]).toBeGreaterThanOrEqual(
    Date.parse((run.metadata.wait as { resumeAt: string }).resumeAt)
  );
});

test('a second limit with the same reset is announced and woken as its own wait', async () => {
  const first = pausedRun('quota');
  const second = structuredClone(first);
  Object.assign(second.metadata.wait as object, { pauseId: 'pause-2' });
  const { lines } = await onPollClock(() =>
    follow(
      [
        first,
        first,
        ...Array<WorkflowRun>(12).fill(second),
        { ...second, status: 'completed', metadata: {} },
      ],
      failedWith({ provider: 'claude' }),
      async () => [first]
    )
  );
  expect(lines.filter((line: string) => line === DEADLINE_LINE)).toHaveLength(2);
  expect(launches).toHaveLength(2);
});

/** `run` as the store leaves it once its continuation was refused for capacity. */
const refusedUntil = (run: WorkflowRun, continuation_retry_at: string): WorkflowRun => ({
  ...run,
  metadata: {
    ...run.metadata,
    capacity_wait: { since: '2026-12-28T21:39:22.000Z' },
    continuation_retry_at,
  },
});

const FIRST_RETRY = '2026-12-28T21:40:22.000Z';
const SECOND_RETRY = '2026-12-28T21:41:22.000Z';

/**
 * Follow a due run whose first two wake passes are refused for its full resource, then its
 * completion. `slots` answers each read of the resource.
 */
async function followRefusedTwice(slots: IWorkflowStore['listResourceSlots']) {
  const due = pausedRun('time', -1_000);
  // Long enough on each row for one read of the due list, which is polled every five seconds.
  const polls = (run: WorkflowRun) => Array<WorkflowRun>(12).fill(run);
  const reads = [
    ...polls(due),
    ...polls(refusedUntil(due, FIRST_RETRY)),
    ...polls(refusedUntil(due, SECOND_RETRY)),
  ];
  const { code, lines } = await onPollClock(() =>
    followOn(due, {
      getWorkflowRun: async () => reads.shift() ?? { ...due, status: 'completed', metadata: {} },
      listDueWorkflowContinuations: async () => [due],
      getResourceStartRequest: async () => ({ ...QUEUED_START.request, status: 'admitted' }),
      listResourceSlots: slots,
      listHolds: async () => ({ holds: [], allows: [] }),
    })
  );
  // However the read went, each refusal still gets its wake pass and the follow goes on.
  expect(launches).toHaveLength(3);
  expect(code).toBe(0);
  return lines;
}

const WAITING = [
  "Waiting for resource 'plan-slot': 1 of 1 held by",
  '  run holder (plan)',
  'The run is ready to continue and needs no answer. A wake pass continues it once the resource has room for it.',
];

test('says once which full resource a refused run waits for, and reads it once', async () => {
  const slots = mock(async () => [QUEUED_START.slot]);
  expect(await followRefusedTwice(slots)).toEqual(WAITING);
  expect(slots).toHaveBeenCalledTimes(1);
});

test('says it after the next refusal when the first read of the resource failed', async () => {
  const slots = mock(async () => [QUEUED_START.slot]);
  slots.mockRejectedValueOnce(new Error('database is locked'));
  expect(await followRefusedTwice(slots)).toEqual(WAITING);
  expect(slots).toHaveBeenCalledTimes(2);
});

test('keeps following in silence when the resource cannot be read, once per refusal', async () => {
  const slots = mock(() => Promise.reject(new Error('damaged request')));
  expect(await followRefusedTwice(slots)).toEqual([]);
  expect(slots).toHaveBeenCalledTimes(2);
});

test('a run the store refused for capacity waits for the holder, then for the run refused before it', async () => {
  await onScratchStore(async store => {
    const project = await createCodebase({ name: 'slots', default_cwd: home });
    const { start } = resourceStartFixtures(project.id, 'cli-conversation');
    const admit = async (): Promise<string> => {
      const intent = start();
      expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'admitted' });
      await store.claimPendingWorkflowRun(intent.launch.run.id);
      return intent.launch.run.id;
    };
    const waitNow = async (id: string) => {
      const run = await store.getWorkflowRun(id);
      if (run === null) throw new Error('the run is gone');
      return readCapacityWaitNow(store, run);
    };

    const due = {
      owner: 'node',
      nodeId: 'pause',
      kind: 'time',
      pauseId: 'pause-1',
      waitingSince: '2026-12-28T21:39:09.000Z',
      resumeAt: '2026-12-28T21:39:21.000Z',
    } as const;
    const cursor = deadlineWaitCursor(due);
    const released = async (): Promise<string> => {
      const id = await admit();
      await store.pauseWorkflowRunForWait(id, due, { kind: 'started', stepName: 'pause' });
      await store.releasePausedRunSlot(id, cursor);
      return id;
    };
    const waiter = await released();
    const later = await released();
    const holder = await admit();
    expect(await waitNow(waiter)).toBeNull();

    for (const id of [waiter, later]) {
      await expect(store.resumeWorkflowRun(id, cursor)).rejects.toThrow();
      await Bun.sleep(2);
    }
    const wait = await waitNow(waiter);
    expect(wait).toMatchObject({
      slot: {
        resource: 'resource',
        limit: 1,
        holders: [{ runId: holder, workflowName: 'conformance' }],
      },
      ahead: null,
      runHolds: [],
    });
    expect(wait && capacityWaitLines(wait).join('\n')).toContain(holder);

    await store.completeWorkflowRun(holder, { duration_ms: 1 });
    // The first is next with room for it: its mark stays until it resumes, and nothing is ahead.
    expect(await waitNow(waiter)).toBeNull();
    expect(await waitNow(later)).toMatchObject({ slot: { holders: [] }, ahead: { runId: waiter } });
    expect((await store.resumeWorkflowRun(waiter, cursor)).status).toBe('running');
    expect(await waitNow(waiter)).toBeNull();
    expect(await waitNow(later)).toMatchObject({
      slot: { holders: [{ runId: waiter }], waiters: [{ runId: later }] },
      ahead: null,
    });
  });
});
