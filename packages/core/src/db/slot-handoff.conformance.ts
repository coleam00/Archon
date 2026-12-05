/**
 * Conformance for a waiting hand start whose poll overlaps a slot release in its own process,
 * run by the SQLite and PostgreSQL integration tests. Waiting starts are not queued among
 * themselves, but a poll that begins while the release is open keeps its place: the earlier
 * poll takes the freed slot and a later one does not (`countLiveSlotHolders`).
 */
import { expect, spyOn, test } from 'bun:test';
import type { ApprovalContext } from '@archon/workflows/schemas/approval-context';
import type { PreparedWorkflowLaunch } from '@archon/workflows/schemas/resource-start';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
  type WorkflowStoreHarness,
} from '@archon/workflows/store-conformance';
import type { IDatabase } from './adapters/types';

type Harness = WorkflowStoreHarness & { db: IDatabase };

const approval: ApprovalContext = {
  nodeId: 'review',
  message: 'Choose',
  type: 'approval',
  pauseId: 'first',
};

/** Keep the next transaction on `db` open after its block has run, until `commit()`. */
function holdNextTransaction(db: IDatabase) {
  const transaction = db.withTransaction.bind(db);
  const open = Promise.withResolvers<void>();
  const committed = Promise.withResolvers<void>();
  const spy = spyOn(db, 'withTransaction').mockImplementationOnce((block, options) =>
    transaction(async query => {
      const result = await block(query);
      open.resolve();
      await committed.promise;
      return result;
    }, options)
  );
  return {
    open: open.promise,
    commit: () => committed.resolve(),
    restore: () => spy.mockRestore(),
  };
}

/**
 * Until a statement waits on a lock. On PostgreSQL the earlier poll must reach the database
 * before the release commits, as it does when it began first; SQLite already queues it behind
 * the open release in the adapter.
 */
async function queuedOnLock(db: IDatabase): Promise<void> {
  if (db.dialect !== 'postgres') return;
  for (let tries = 0; ; tries++) {
    const waiting = await db.query<{ n: number | string }>(
      'SELECT count(*) AS n FROM pg_locks WHERE NOT granted'
    );
    if (Number(waiting.rows[0]?.n) > 0) return;
    if (tries > 200) throw new Error('The earlier poll never waited on the open release');
    await Bun.sleep(5);
  }
}

export function describeSqlSlotHandoffConformance(makeHarness: () => Promise<Harness>): void {
  test("a hand start whose poll overlaps a release in its own process keeps the earlier waiter's place", async () => {
    const harness = await makeHarness();
    try {
      const { store, db } = harness;
      const { launch, start } = resourceStartFixtures(
        CONFORMANCE_CODEBASE_ID,
        CONFORMANCE_CONVERSATION_ID
      );
      const holder = start();
      const holderId = holder.launch.run.id;
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      await store.claimPendingWorkflowRun(holderId);
      await store.pauseWorkflowRun(holderId, approval);

      const admit = (waiter: PreparedWorkflowLaunch) =>
        store.admitPendingRun({ resource: 'resource', capacity: 1, launch: waiter });
      const [first, second] = [launch(), launch()];
      for (const waiter of [first, second]) {
        await store.createWorkflowRun({ ...waiter.run, working_path: waiter.execution.cwd });
        expect(await admit(waiter)).toEqual({ kind: 'run', id: holderId });
      }
      // A later poll, as `holdWorkflowResource` makes it: the read first, admission if it may fit.
      const poll = async (waiter: PreparedWorkflowLaunch) =>
        (await store.pendingRunSlotFull({
          resource: 'resource',
          capacity: 1,
          runId: waiter.run.id,
        }))
          ? 'full'
          : admit(waiter);

      const held = holdNextTransaction(db);
      try {
        const release = store.releasePausedRunSlot(holderId, {
          kind: 'pause',
          nodeId: approval.nodeId,
          pauseId: 'first',
        });
        await held.open;
        const firstPoll = poll(first);
        await queuedOnLock(db);
        held.commit();
        expect(await release).toEqual({ released: true });
        // The two polls compete once the release has committed; the earlier one wins.
        const secondPoll = poll(second);
        expect(await firstPoll).toBeNull();
        expect(await secondPoll).not.toBeNull();
      } finally {
        held.restore();
      }
    } finally {
      await harness.close();
    }
  });
}
