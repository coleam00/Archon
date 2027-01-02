import { beforeEach, describe, expect, test } from 'bun:test';
import { resourceStartFixtures } from '../resource-start-conformance';
import type { ResourceStartIntent } from '../schemas/resource-start';
import type { IWorkflowStore } from '../store';
import type { WorkflowStoreHarness } from '../store-conformance';
import { CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID } from './fixtures';

/**
 * The engine's run hold (`setRunHold`): a run that ended without its host process trees
 * confirmed gone keeps its resource slot and its checkout occupied, against every drain,
 * until an operator withdraws the hold. Other resources and checkouts are not kept.
 */
export function describeRunHoldConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('run holds', () => {
    let store: IWorkflowStore;
    beforeEach(() => {
      store = getHarness().store;
    });
    const { start } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
    const checkout = { cwd: '/conformance/held-checkout' };
    const drain = (resource: string) => store.drainResourceStarts({ resource, hostId: 'host' });
    const on = (resource: string, intent: ResourceStartIntent) => ({ ...intent, resource });
    const idOf = (intent: ResourceStartIntent) => intent.launch.run.id;

    test('cleanup and run-file retention keep an old held run until its hold is withdrawn', async () => {
      const [held, free] = [start(), on('free', start())];
      for (const intent of [held, free]) {
        await store.admitResourceStart(intent);
        await store.claimPendingWorkflowRun(idOf(intent));
        await store.completeWorkflowRun(idOf(intent), { duration_ms: 1 });
        await getHarness().backdate(idOf(intent), {
          completed_at: new Date(Date.now() - 10 * 86_400_000),
        });
      }
      await store.setRunHold(idOf(held), 'process group 42 was not confirmed gone');

      const { eligible, kept } = await store.listRunFilesRetention(7);
      expect(eligible.map(run => run.id)).toEqual([idOf(free)]);
      expect(kept).toMatchObject([{ run: { id: idOf(held) }, reason: 'run_hold' }]);
      expect((await store.retireRunFiles([idOf(held)], 7)).runIds).toEqual([]);
      expect(
        (await store.deleteOldWorkflowRuns(7, { limit: 100 })).runs.map(run => run.id)
      ).toEqual([idOf(free)]);
      expect(await store.getWorkflowRun(idOf(held))).not.toBeNull();

      await store.withdrawHold({ scope: 'run', runId: idOf(held) });
      expect(
        (await store.deleteOldWorkflowRuns(7, { limit: 100 })).runs.map(run => run.id)
      ).toEqual([idOf(held)]);
    });

    test('a held ended run keeps its slot and checkout until the hold is withdrawn', async () => {
      const ended = start('queue', 'host', 1, checkout);
      await store.admitResourceStart(ended);
      await store.claimPendingWorkflowRun(idOf(ended));
      const hold = await store.setRunHold(idOf(ended), 'process group 42 was not confirmed gone');
      expect(await store.cancelWorkflowRun(idOf(ended))).toMatchObject({ cancelled: true });

      // The same slot, and the same checkout through another resource, stay out.
      const sameSlot = start('queue', 'host', 1);
      const sameCheckout = on('other', start('queue', 'host', 1, checkout));
      for (const intent of [sameSlot, sameCheckout])
        expect(await store.admitResourceStart(intent)).toMatchObject({
          status: 'queued',
          blocker: { kind: 'run', id: idOf(ended) },
        });
      expect(await drain('resource')).toEqual([]);
      expect(await drain('other')).toEqual([]);
      // Another resource and checkout are not kept.
      expect(await store.admitResourceStart(on('free', start()))).toMatchObject({
        status: 'admitted',
      });

      expect(hold).toMatchObject({
        target: { scope: 'run', runId: idOf(ended) },
        setBy: 'engine',
        reason: 'process group 42 was not confirmed gone',
      });
      expect((await store.listHolds()).holds).toEqual([hold]);
      expect(await store.setRunHold(idOf(ended), 'set again')).toEqual(hold);

      expect(
        await store.withdrawHold({ scope: 'run', runId: idOf(ended) }, { setId: 'another' })
      ).toEqual({ withdrawn: null });
      expect(await store.withdrawHold({ scope: 'run', runId: idOf(ended) })).toEqual({
        withdrawn: 'hold',
        hold,
        allows: [],
      });
      expect((await store.listHolds()).holds).toEqual([]);
      expect(await drain('resource')).toMatchObject([
        { status: 'admitted', runId: idOf(sameSlot) },
      ]);
      expect(await drain('other')).toMatchObject([
        { status: 'admitted', runId: idOf(sameCheckout) },
      ]);
    });
  });
}
