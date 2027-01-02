/**
 * The reports the web UI reads of admission (the run limit, usage-limited starts, holds and
 * slots) read one read-only snapshot and wait on no admission in progress. Run by the SQLite and
 * PostgreSQL integration tests, each holding admission's own lock from another connection: the
 * writer lock on SQLite, `ADMISSION_LOCK_KEY` on PostgreSQL. The file store has no such lock.
 */
import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
  type WorkflowStoreHarness,
} from '@archon/workflows/store-conformance';
import { deadlineWaitCursor } from '@archon/workflows/store';
import { START_PROVIDERS_METADATA_KEY } from '@archon/workflows/schemas/prepared-launch';
import type { WorkflowWaitContext } from '@archon/workflows/schemas/workflow-run';
import type { IDatabase } from './adapters/types';

/** Admission's lock, taken on another connection until `release`. */
export interface HeldAdmission {
  /** Whether the other connection still holds it. */
  held(): Promise<boolean>;
  release(): Promise<void>;
}

export type AdmissionReportHarness = WorkflowStoreHarness & {
  db: IDatabase;
  holdAdmission(): Promise<HeldAdmission>;
};

/**
 * `read` under admission's lock held elsewhere. A read that waits on it does not finish within
 * the second and reads `'blocked'`; the lock is released afterwards either way.
 */
async function readWhileAdmissionHeld<T>(
  harness: AdmissionReportHarness,
  read: () => Promise<T>
): Promise<T | 'blocked'> {
  const admission = await harness.holdAdmission();
  try {
    const result = await Promise.race([read(), Bun.sleep(1000).then(() => 'blocked' as const)]);
    expect(await admission.held()).toBe(true);
    return result;
  } finally {
    await admission.release();
  }
}

export function describeSqlAdmissionReportConformance(
  makeHarness: () => Promise<AdmissionReportHarness>
): void {
  const { start } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
  const setRunLimit = (runs: number) =>
    writeFile(
      join(process.env.ARCHON_HOME ?? '', 'config.yaml'),
      JSON.stringify({ concurrency: { resources: { resource: 5 }, runs } })
    );

  test('a run waiting for its slot is due while the slots cannot be read, so its claim decides', async () => {
    const { store, setResourceCapacity, close } = await makeHarness();
    try {
      await setResourceCapacity('resource', 1);
      const wait = {
        owner: 'node',
        nodeId: 'wait',
        kind: 'time',
        pauseId: 'pause',
        waitingSince: '2026-01-01T00:00:00.000Z',
        resumeAt: '2026-01-02T00:00:00.000Z',
      } as const;
      const cursor = deadlineWaitCursor(wait);
      const waiter = start();
      await store.admitResourceStart(waiter);
      const { id } = waiter.launch.run;
      await store.claimPendingWorkflowRun(id);
      await store.pauseWorkflowRunForWait(id, wait, { kind: 'started', stepName: 'wait' });
      await store.releasePausedRunSlot(id, cursor);
      await store.admitResourceStart(start());
      await expect(store.resumeWorkflowRun(id, cursor)).rejects.toThrow('keeps its place');
      expect(await store.listDueWorkflowContinuations(new Date())).toEqual([]);

      await writeFile(join(process.env.ARCHON_HOME ?? '', 'config.yaml'), 'concurrency: [');
      const due = await store.listDueWorkflowContinuations(new Date());
      expect(due.map(run => run.id)).toEqual([id]);
      await expect(store.resumeWorkflowRun(id, cursor)).rejects.toThrow('config.yaml');
    } finally {
      await close();
    }
  });

  test('the run-limit report reads without waiting on admission and releases no dead holder', async () => {
    const harness = await makeHarness();
    const { store } = harness;
    try {
      // Points the store at a config home of its own, which the limit is then written to.
      await harness.setResourceCapacity('resource', 5);
      await setRunLimit(2);
      const [ended, live, waiting] = Array.from({ length: 3 }, () => start('queue', 'host', 5));
      for (const intent of [ended, live, waiting]) await store.admitResourceStart(intent);
      // A run that ended without releasing its slot: only admission releases it.
      await setRunLimit(1);
      await harness.db.query(
        "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
        [ended.launch.run.id]
      );
      const idle = await store.getRunLimit();
      expect(idle).toEqual({ limit: 1, live: 1, waiting: [waiting.launch.run.id] });
      expect(await store.listRunHeldStarts()).toEqual([
        {
          requestId: waiting.launch.run.id,
          resource: 'resource',
          holds: 'run-limit',
          runs: [live.launch.run.id],
        },
      ]);
      const slots = await store.listResourceSlots();
      const holds = await store.listHolds();

      expect(await readWhileAdmissionHeld(harness, () => store.getRunLimit())).toEqual(idle);
      expect(await readWhileAdmissionHeld(harness, () => store.listResourceSlots())).toEqual(slots);
      expect(await readWhileAdmissionHeld(harness, () => store.listHolds())).toEqual(holds);
      const holders = await harness.db.query<{ holder_id: string }>(
        'SELECT holder_id FROM remote_agent_resource_slot_holders WHERE holder_id = $1',
        [ended.launch.run.id]
      );
      expect(holders.rows).toHaveLength(1);
    } finally {
      await harness.close();
    }
  });

  test('the slot read lists a waiting run without waiting on admission', async () => {
    const harness = await makeHarness();
    const { store } = harness;
    try {
      const [paused, holder] = [start(), start()];
      const id = paused.launch.run.id;
      const due = {
        owner: 'node',
        nodeId: 'pause',
        kind: 'time',
        pauseId: 'pause-1',
        waitingSince: '2026-01-01T00:00:00.000Z',
        resumeAt: '2026-01-01T00:00:01.000Z',
      } as const;
      await store.admitResourceStart(paused);
      await store.claimPendingWorkflowRun(id);
      await store.pauseWorkflowRunForWait(id, due, { kind: 'started', stepName: 'pause' });
      await store.releasePausedRunSlot(id, deadlineWaitCursor(due));
      await store.admitResourceStart(holder);
      await expect(store.resumeWorkflowRun(id, deadlineWaitCursor(due))).rejects.toThrow();

      const slots = await store.listResourceSlots();
      expect(slots).toMatchObject([
        { holders: [{ runId: holder.launch.run.id }], waiters: [{ runId: id }] },
      ]);
      expect(await readWhileAdmissionHeld(harness, () => store.listResourceSlots())).toEqual(slots);
    } finally {
      await harness.close();
    }
  });

  test('the report of starts that wait for a run reads without waiting on admission', async () => {
    const harness = await makeHarness();
    const { store } = harness;
    try {
      const [holder, queued] = [start(), start()];
      await store.admitResourceStart(holder);
      await store.admitResourceStart(queued);
      expect(await readWhileAdmissionHeld(harness, () => store.listRunHeldStarts())).toEqual([
        {
          requestId: queued.launch.run.id,
          resource: 'resource',
          holds: 'slot',
          runs: [holder.launch.run.id],
        },
      ]);
    } finally {
      await harness.close();
    }
  });

  test('the usage-limited report reads without waiting on admission', async () => {
    const harness = await makeHarness();
    const { store } = harness;
    try {
      await harness.setResourceCapacity('resource', 8);
      // A run paused on a usage limit its node's failure names a provider for.
      const paused = { ...start('queue', 'host', 8), resource: 'elsewhere' };
      const id = paused.launch.run.id;
      expect(await store.admitResourceStart(paused)).toMatchObject({ status: 'admitted' });
      await store.claimPendingWorkflowRun(id);
      await store.persistWorkflowEvent({
        workflow_run_id: id,
        event_type: 'node_failed',
        step_name: 'implement',
        data: { provider: 'claude', error: 'usage limit' },
      });
      const limit: Extract<WorkflowWaitContext, { kind: 'quota' }> = {
        owner: 'node',
        nodeId: 'implement',
        kind: 'quota',
        pauseId: 'limit',
        waitingSince: new Date().toISOString(),
        resumeAt: new Date(Date.now() + 3_600_000).toISOString(),
      };
      await store.pauseWorkflowRunForWait(id, limit, { kind: 'started', stepName: 'implement' });
      await store.releasePausedRunSlot(id, deadlineWaitCursor(limit));
      const held = Array.from({ length: 2 }, () => {
        const intent = start('queue', 'host', 8, { isolation: { kind: 'worktree' } });
        intent.launch.run.metadata[START_PROVIDERS_METADATA_KEY] = ['claude'];
        return intent;
      });
      for (const intent of held)
        expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'queued' });

      const idle = await store.listUsageLimitedStarts();
      expect(idle.map(start => start.requestId).sort()).toEqual(
        held.map(intent => intent.launch.run.id).sort()
      );
      expect(await readWhileAdmissionHeld(harness, () => store.listUsageLimitedStarts())).toEqual(
        idle
      );
    } finally {
      await harness.close();
    }
  });
}
