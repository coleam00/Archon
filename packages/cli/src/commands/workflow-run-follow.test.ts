/**
 * What a followed `archon workflow run` prints of a run that failed before its first node, and of
 * one paused on a wait, what it says when Ctrl-C stops it, and when it starts a wake pass for a
 * paused run.
 */
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { RunStarted } from '@archon/core/operations/run-start-operation';
import { closeDatabase, resetDatabase } from '@archon/core/db/connection';
import { removeCredential, saveCredential, setDefault } from '@archon/core/db/named-credentials';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { bindingRefusalText, runAttentionLines } from '@archon/workflows/attention-text';
import { CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';
import { OPERATOR_START_BINDING_ID } from '@archon/workflows/schemas/resource-start';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { WorkflowCredentialPreflightError } from '@archon/workflows/run-preflight';
import { RunModelPresetValidationError } from '@archon/workflows/model-validation';
import { failureStopReason } from '@archon/workflows/workflow-run-failure';
import { makeContinuationRun } from '../test-support/workflow-continuation-fixture';

// The launch is recorded instead of made: no test here starts a process.
const launches: string[][] = [];
const realRunJobEscape = await import('../utils/run-job-escape');
mock.module('../utils/run-job-escape', () => ({
  ...realRunJobEscape,
  spawnDetachedCli: async (command: readonly string[]) => launches.push([...command]),
}));
const { followStartedRun } = await import('./workflow-run-follow');

const track = trackTempRoots();
const previousHome = process.env.ARCHON_HOME;
let home = '';
let stderr: ReturnType<typeof spyOn>;

beforeEach(() => {
  home = track(mkdtempSync(join(tmpdir(), 'archon-run-follow-end-')));
  process.env.ARCHON_HOME = home;
  stderr = spyOn(console, 'error').mockImplementation(() => undefined);
  launches.length = 0;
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
const NOT_PREPARED = receiptWith({ status: 'pending' });

/** Follow `run` on `store`: the exit code and the lines it printed. */
async function followOn(run: WorkflowRun, store: Partial<IWorkflowStore>) {
  const host = {
    deps: {
      store: { ...store, getStartReceipt: async () => admittedAs(run.id) },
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
  store: Partial<IWorkflowStore> = {}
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
    records: { codebases: { getCodebase: async () => null } },
  } as unknown as WorkflowHost;
  const start: RunStarted = {
    receiptId: 'receipt-1',
    workflowName: 'slotted',
    ...standing,
    start: { receiptId: 'receipt-1', outcome: 'matched', bindings: [] },
  };
  const code = await onPollClock(() => followStartedRun(host, start, home));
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
      'Stopped following; start request-1 is still queued. Withdraw it with: archon trigger withdraw --request request-1',
    ],
  });
});

const KEEPS_WAITING =
  'Stopped following; the start keeps waiting for its host. Inspect it: archon trigger inspect receipt-1, or withdraw it with: archon trigger withdraw --request receipt-1';
const SENT_BACK =
  'Start request-1 was sent back from the queue to be prepared again; still following it.';

test('says a start no drain prepared keeps waiting when Ctrl-C stops the follow', async () => {
  const pending = { status: 'pending', runId: null } as const;
  expect(await followReceipts(pending, [NOT_PREPARED], interrupt)).toEqual({
    code: 130,
    lines: [KEEPS_WAITING],
  });
});

test('follows a start sent back to preparation to the run it becomes, and exits with its result', async () => {
  const run = makeContinuationRun({
    id: 'request-2',
    status: 'failed',
    output_root: join(home, 'workspaces', 'acme', 'web'),
  });
  const receipts = [
    queuedAs('request-1'),
    NOT_PREPARED,
    NOT_PREPARED,
    queuedAs('request-2'),
    queuedAs('request-2'),
    admittedAs('request-2'),
  ];
  const getWorkflowRun = async (id: string) => (id === run.id ? run : null);
  expect(await followReceipts(QUEUED, receipts, undefined, { getWorkflowRun })).toEqual({
    code: 1,
    lines: [
      SENT_BACK,
      'Start request-1 is queued again as request-2.',
      'Workflow run request-2 failed. Inspect it: archon workflow get request-2',
    ],
  });
});

test('names the new id when a start was sent back and queued again between two polls', async () => {
  const { lines } = await followReceipts(
    QUEUED,
    [queuedAs('request-1'), queuedAs('request-2')],
    interrupt
  );
  expect(lines).toEqual([
    'Start request-1 is queued again as request-2.',
    expect.stringContaining('start request-2 is still queued'),
  ]);
});

test('names the receipt when Ctrl-C stops the follow of a start that was sent back', async () => {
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
])('ends with exit 1 when the start is %s, and says how', async (_how, binding, text) => {
  expect(
    await followReceipts(QUEUED, [queuedAs('request-1'), NOT_PREPARED, receiptWith(binding)])
  ).toEqual({ code: 1, lines: [SENT_BACK, `Error: ${text}`] });
  expect(await followReceipts(QUEUED, [receiptWith(binding)])).toMatchObject({ code: 1 });
});

test('ends with exit 1 when the start is refused after it was sent back, says why, and records that its caller was told', async () => {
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
    code: 1,
    lines: [SENT_BACK, expect.stringContaining(bindingRefusalText(refusal))],
  });
  expect(recordAnswerOwed.mock.calls).toEqual([['receipt-1', false]]);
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

/**
 * Follow, on a scratch database, a run paused for an hour on the limit of credential `work`, for
 * 20 seconds. `change` happens a second in. Returns how often the due list was read.
 */
async function followLimitedRun(change: () => Promise<unknown>): Promise<number> {
  const previousUrl = process.env.DATABASE_URL;
  const previousKey = process.env.TOKEN_ENCRYPTION_KEY;
  delete process.env.DATABASE_URL;
  process.env.TOKEN_ENCRYPTION_KEY = 'f'.repeat(64);
  resetDatabase();
  try {
    for (const name of ['work', 'personal'])
      await saveCredential({ vendor: 'anthropic', name, kind: 'api_key', apiKey: `${name}-key` });
    await useDefault('work');
    const store = createWorkflowStore();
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
        kind: 'quota',
        pauseId: 'limit-1',
        waitingSince: new Date().toISOString(),
        resumeAt: new Date(Date.now() + 3_600_000).toISOString(),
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
          if (reads === 4) await change();
          const run = await read();
          return reads > 40 ? { ...run, status: 'completed', metadata: {} } : run;
        },
      })
    );
    return listDue.mock.calls.length;
  } finally {
    await closeDatabase();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    if (previousKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = previousKey;
  }
}

test('a switch to another credential starts one wake pass before the reset', async () => {
  const dueReads = await followLimitedRun(() => useDefault('personal'));
  expect(launches.map(command => command.slice(-2))).toEqual([['workflow', 'wake']]);
  // One read when the pause is seen, one five seconds later, none once the pass is started.
  expect(dueReads).toBe(2);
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

/** Follow `run` past its deadline ten seconds off, with `listDue` as the store's due list. */
const followPastDeadline = (run: WorkflowRun, listDue: ListDue) =>
  onPollClock(() =>
    follow(
      [run, ...Array<WorkflowRun>(30).fill(run), { ...run, status: 'completed', metadata: {} }],
      failedWith({ provider: 'claude' }),
      listDue
    )
  );

test.each<[string, number, ListDue]>([
  ['a pass for the release left the run waiting', 2, async () => [pausedRun('quota')]],
  ['the due list cannot be read', 1, () => Promise.reject(new Error('database is locked'))],
])('the deadline still gets its wake pass when %s', async (_why, passes, listDue) => {
  const { code } = await followPastDeadline(pausedRun('quota', 10_000), listDue);
  expect(launches).toHaveLength(passes);
  expect(code).toBe(0);
});

test('a time wait gets its one wake pass at the deadline and never reads the due list', async () => {
  const listDue = mock<ListDue>(async () => []);
  await followPastDeadline(pausedRun('time', 10_000), listDue);
  expect(launches).toHaveLength(1);
  expect(listDue).not.toHaveBeenCalled();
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
