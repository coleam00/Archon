// @archon-test-isolated
import { afterEach, expect, spyOn, test } from 'bun:test';
import {
  finishNodeExecution,
  newNodeInvocation,
  startNodeExecution,
} from '@archon/workflows/node-execution';
import { serializeNodeStateRecord } from '@archon/workflows/node-record-serialization';
import { readRunUsageReport } from '@archon/workflows/run-usage-read';
import { readRunStopReason } from '@archon/workflows/schemas/run-metadata';
import type { RunUsageReport } from '@archon/workflows/schemas/run-usage-report';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { executionClaim } from '@archon/workflows/store';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createScratchWorkflowStore } from '../test-support/workflow-store';
import { registerOwnedRunTermination } from './owned-run-termination';

const trackTempRoot = trackTempRoots();
type Store = Awaited<ReturnType<typeof createScratchWorkflowStore>>;
type Spend = { costUsd?: number; tokens?: { input: number; output: number } };

const CENT: Spend = { costUsd: 0.01, tokens: { input: 7, output: 3 } };
const STORED_CENT = { total_cost_usd: 0.01, total_tokens_in: 7, total_tokens_out: 3 };

const exitSpy = spyOn(process, 'exit').mockImplementation((() => undefined) as never);
afterEach(() => {
  exitSpy.mockReset();
  exitSpy.mockImplementation((() => undefined) as never);
});

const agent = (runId: string, path: string) =>
  startNodeExecution({
    runId,
    path,
    node: { id: path, kind: 'agent', source: { kind: 'inline', prompt: 'work' } },
    invocation: newNodeInvocation(),
    provider: 'claude',
  });

/** Records agent node `path` as finished, having spent `spend`. */
async function spent(store: Store, runId: string, path: string, spend: Spend): Promise<void> {
  const ended = finishNodeExecution(
    agent(runId, path),
    { status: 'completed' },
    { ...spend, output: { text: 'done' } }
  );
  await store.persistWorkflowEvent(serializeNodeStateRecord(ended));
}

async function running(store: Store, parent?: WorkflowRun): Promise<WorkflowRun> {
  const run = await store.createWorkflowRun({
    workflow_name: 'signal',
    user_message: '',
    ...(parent ? { parent_run_id: parent.id, metadata: { parent_node_id: 'sub' } } : {}),
  });
  const claimed = await store.claimPendingWorkflowRun(run.id);
  if (!claimed) throw new Error('Run was not claimed');
  return claimed;
}

/** A run that failed with one cent stored, as its executor stores it, and was resumed. */
async function resumed(store: Store, parent?: WorkflowRun): Promise<WorkflowRun> {
  const { id } = await running(store, parent);
  await spent(store, id, 'first', CENT);
  await store.updateWorkflowRun(id, { metadata: STORED_CENT });
  await store.failWorkflowRun(id, 'first stop');
  await store.resumeWorkflowRun(id);
  return read(store, id);
}

async function read(store: Store, id: string): Promise<WorkflowRun> {
  const run = await store.getWorkflowRun(id);
  if (!run) throw new Error('Missing run');
  return run;
}

/** Delivers `signals` to the process that owns `run`, and waits until it exits. */
async function interrupt(
  store: Store,
  run: WorkflowRun,
  signals: readonly ('SIGINT' | 'SIGTERM')[] = ['SIGTERM']
): Promise<void> {
  const exited = new Promise<void>(resolve => {
    exitSpy.mockImplementation((() => resolve()) as never);
  });
  const deregister = registerOwnedRunTermination({
    store,
    runId: run.id,
    getExecutionClaim: () => executionClaim(run.metadata),
    logModule: 'owned-run-termination-usage.test',
    liveOwner: {
      close: async () => undefined,
      isStopRequested: () => false,
      registerTerminationPreparation: () => () => undefined,
    },
    detachedProcessOwner: false,
  });
  try {
    for (const signal of signals) process.emit(signal, signal);
    await exited;
  } finally {
    deregister();
  }
}

async function report(store: Store, id: string): Promise<RunUsageReport> {
  return readRunUsageReport(store, await read(store, id));
}

async function expectStoppedBy(store: Store, id: string, signal: string): Promise<void> {
  const { status, metadata } = await read(store, id);
  expect(status).toBe('failed');
  expect(metadata.error).toBe(`Process terminated (${signal})`);
  expect(readRunStopReason(metadata)).toMatchObject({ reason: 'process_terminated', signal });
}

const COMPLETE = { state: 'complete', recordedNodes: 2, expectedNodes: 2, gaps: [] };

test('a resumed run stopped by a signal stores what both attempts spent', async () => {
  const store = await createScratchWorkflowStore(trackTempRoot);
  const run = await resumed(store);
  await spent(store, run.id, 'second', CENT);
  await interrupt(store, run);
  await expectStoppedBy(store, run.id, 'SIGTERM');
  // What metrics and item lists read.
  expect((await read(store, run.id)).metadata).toMatchObject({
    total_cost_usd: 0.02,
    total_tokens_in: 14,
    total_tokens_out: 6,
  });
  const { totals, coverage } = await report(store, run.id);
  expect(totals.usd).toBe(0.02);
  expect(coverage.usd).toMatchObject(COMPLETE);
});

test("a parent's report counts all that its resumed child had spent when a signal stopped it", async () => {
  const store = await createScratchWorkflowStore(trackTempRoot);
  const parent = await running(store);
  await store.persistWorkflowEvent(
    serializeNodeStateRecord(
      startNodeExecution({
        runId: parent.id,
        path: 'sub',
        node: { id: 'sub', kind: 'workflow', workflow: 'child' },
        invocation: newNodeInvocation(),
      })
    )
  );
  const child = await resumed(store, parent);
  await spent(store, child.id, 'second', CENT);
  await interrupt(store, child);
  expect((await report(store, parent.id)).totals.usd).toBe(0.02);

  // Its own stop then reports the child once, in a row that names it.
  await interrupt(store, parent);
  expect((await read(store, parent.id)).metadata.total_cost_usd).toBe(0.02);
  const ended = await report(store, parent.id);
  expect(ended.totals.usd).toBe(0.02);
  expect(ended.coverage.usd).toMatchObject(COMPLETE);
});

test('spend that cannot be read leaves the stop as it is and the cost unknown', async () => {
  const store = await createScratchWorkflowStore(trackTempRoot);
  const run = await resumed(store);
  await interrupt(
    {
      ...store,
      listUsageHistories: async () => {
        throw new Error('disk gone');
      },
    },
    run
  );
  await expectStoppedBy(store, run.id, 'SIGTERM');
  expect((await report(store, run.id)).totals.usd).toBeNull();
});

test('spend that cannot be written leaves the stop as it is and the cost unknown', async () => {
  const store = await createScratchWorkflowStore(trackTempRoot);
  const run = await resumed(store);
  await interrupt(
    {
      ...store,
      failWorkflowRun: async (id, error, options) => {
        if (options?.usage?.figures !== undefined) throw new Error('refused');
        return store.failWorkflowRun(id, error, options);
      },
    },
    run
  );
  await expectStoppedBy(store, run.id, 'SIGTERM');
  expect((await report(store, run.id)).totals.usd).toBeNull();
});

test('a stored total that holds more than the rows is not lowered', async () => {
  const store = await createScratchWorkflowStore(trackTempRoot);
  const run = await running(store);
  await spent(store, run.id, 'only', CENT);
  await store.updateWorkflowRun(run.id, { metadata: { ...STORED_CENT, total_cost_usd: 0.05 } });
  await interrupt(store, run);
  expect((await read(store, run.id)).metadata.total_cost_usd).toBe(0.05);
});

test('a run that recorded no usage gets no cost, and one whose node was cut off reads partial', async () => {
  const store = await createScratchWorkflowStore(trackTempRoot);
  const none = await running(store);
  await interrupt(store, none);
  await expectStoppedBy(store, none.id, 'SIGTERM');
  expect((await report(store, none.id)).totals.usd).toBeNull();

  const cut = await resumed(store);
  await spent(store, cut.id, 'second', CENT);
  await store.persistWorkflowEvent(serializeNodeStateRecord(agent(cut.id, 'third')));
  await interrupt(store, cut);
  const { totals, coverage } = await report(store, cut.id);
  expect(totals.usd).toBe(0.02);
  expect(coverage.usd).toMatchObject({ state: 'partial', recordedNodes: 2, expectedNodes: 3 });
});

test('a second signal writes nothing more, and a run already finished keeps its total', async () => {
  const store = await createScratchWorkflowStore(trackTempRoot);
  const run = await resumed(store);
  await spent(store, run.id, 'second', CENT);
  await interrupt(store, run, ['SIGINT', 'SIGTERM']);
  await expectStoppedBy(store, run.id, 'SIGINT');
  const failures = (await store.listWorkflowEvents(run.id)).filter(
    ({ event_type }) => event_type === 'workflow_failed'
  );
  expect(failures).toHaveLength(2); // The first stop, and this one.
  expect(exitSpy).toHaveBeenCalledTimes(1);

  const done = await resumed(store);
  await store.completeWorkflowRun(done.id, { duration_ms: 1 });
  await spent(store, done.id, 'late', CENT);
  await interrupt(store, done);
  const { status, metadata } = await read(store, done.id);
  expect(status).toBe('completed');
  expect(metadata).toMatchObject(STORED_CENT);
});
