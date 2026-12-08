import { expect, test } from 'bun:test';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, resetDatabase } from '@archon/core/db/connection';
import { createWorkflowRun } from '@archon/core/db/workflows';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { getWorkflowEventEmitter } from '@archon/workflows/event-emitter';
import { removeTempTree } from '@archon/paths/test-utils';
import { DashboardEventPoller, wakeOnLocalEvents } from './dashboard-event-poller';
import { DASHBOARD_STREAM } from './transport';

test("a server run's event reaches the dashboard once, woken by its emit after its row is written", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-dashboard-wake-')));
  const savedHome = process.env.ARCHON_HOME;
  const savedDatabase = process.env.DATABASE_URL;
  process.env.ARCHON_HOME = root;
  process.env.DATABASE_URL = '';
  resetDatabase();
  const store = createWorkflowStore();
  const frames: Array<{ conv: string; event: Record<string, unknown> }> = [];
  const transport = {
    hasActiveStream: (conv: string) => conv === DASHBOARD_STREAM,
    emitWorkflowEvent: (conv: string, event: string) => {
      frames.push({ conv, event: JSON.parse(event) as Record<string, unknown> });
    },
  };
  const poller = new DashboardEventPoller(store);
  const drains: Promise<void>[] = [];
  const emitter = getWorkflowEventEmitter();
  const stopWake = wakeOnLocalEvents(
    {
      drainNow: () => {
        const drain = poller.drainNow();
        drains.push(drain);
        return drain;
      },
    },
    emitter
  );
  try {
    const run = await createWorkflowRun({ workflow_name: 'wake', user_message: 'scratch' });
    // An interval that never fires in this test: only the wake can deliver a frame.
    await poller.start(transport, 60_000);

    // An earlier write of the run is still queued, so the next row lands behind it.
    void store.createWorkflowEvent({ workflow_run_id: run.id, event_type: 'workflow_started' });
    // The executor's order: emit, then issue the row write without awaiting it. A drain
    // started inside the emit would read before this row exists.
    emitter.emit({
      type: 'loop_iteration_started',
      runId: run.id,
      nodeId: 'implement',
      iteration: 1,
      maxIterations: 3,
    });
    void store.createWorkflowEvent({
      workflow_run_id: run.id,
      event_type: 'loop_iteration_started',
      step_name: 'implement',
      data: { iteration: 1, maxIterations: 3, nodeId: 'implement' },
    });

    await new Promise<void>(resolve => setImmediate(resolve));
    expect(drains.length).toBe(1);
    await Promise.all(drains);

    expect(frames.map(({ conv }) => conv)).toEqual([DASHBOARD_STREAM, DASHBOARD_STREAM]);
    expect(frames.map(({ event }) => event)).toEqual([
      expect.objectContaining({ type: 'workflow_status', runId: run.id, status: 'running' }),
      expect.objectContaining({
        type: 'dag_node',
        runId: run.id,
        nodeId: 'implement',
        name: 'implement',
        status: 'running',
      }),
    ]);
  } finally {
    stopWake();
    poller.stop();
    await closeDatabase();
    if (savedHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = savedHome;
    if (savedDatabase === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedDatabase;
    await removeTempTree(root);
  }
});
