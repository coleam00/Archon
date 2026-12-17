import { beforeEach, describe, expect, test } from 'bun:test';
import { resourceStartFixtures } from '../resource-start-conformance';
import type { ResourceStartIntent } from '../schemas/resource-start';
import type { IWorkflowStore } from '../store';
import type { WorkflowStoreHarness } from '../store-conformance';
import { CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID } from './fixtures';

/**
 * A resource's limit as the install config changes it: a slot read reports what admission
 * applies, a raise lets the next drain admit the queue, and a lower ends nothing. A request
 * queued for the slot is listed by the host whose drain admits it, and a host's failed drain is
 * recorded until one succeeds.
 */
export function describeCapacityConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('resource capacity', () => {
    let harness: WorkflowStoreHarness;
    let store: IWorkflowStore;
    beforeEach(() => {
      harness = getHarness();
      store = harness.store;
    });

    const { start } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
    /** `intent`'s run as a slot read lists it. */
    const holderOf = (intent: ResourceStartIntent) => ({
      runId: intent.launch.run.id,
      workflowName: intent.launch.run.workflow_name,
    });
    const queuedOf = (intent: ResourceStartIntent) => ({
      requestId: intent.launch.run.id,
      hostId: intent.hostId,
      workflowName: intent.launch.run.workflow_name,
    });
    // Holders taken in one second tie on SQL's acquisition time, so their order is compared
    // apart from the rest of the read.
    const slotsRead = async (options?: { resources?: readonly string[] }) =>
      (await store.listResourceSlots(options)).map(slot => ({
        ...slot,
        holders: [...slot.holders].sort((a, b) => a.runId.localeCompare(b.runId)),
      }));
    const byRun = (holders: { runId: string; workflowName: string }[]) =>
      [...holders].sort((a, b) => a.runId.localeCompare(b.runId));
    const statusOf = async (intent: ResourceStartIntent) =>
      (await store.getWorkflowRun(intent.launch.run.id))?.status;
    test('raising the install capacity lets the next drain admit the queue, ending nothing', async () => {
      const holder = start(),
        first = start(),
        second = start();
      for (const intent of [holder, first, second]) await store.admitResourceStart(intent);
      await store.claimPendingWorkflowRun(holder.launch.run.id);
      const full = {
        resource: 'resource',
        limit: 1,
        source: 'start' as const,
        holders: [holderOf(holder)],
        queued: [queuedOf(first), queuedOf(second)],
      };
      expect(await store.listResourceSlots()).toEqual([full]);
      await harness.setResourceCapacity('resource', 3);
      // The raise alone admits nothing: a drain does.
      expect(await store.listResourceSlots()).toEqual([
        { ...full, limit: 3, source: 'install_config' },
      ]);
      expect(await store.drainResourceStarts({ resource: 'resource', hostId: 'host' })).toEqual(
        [first, second].map(intent => ({
          status: 'admitted',
          requestId: intent.launch.run.id,
          runId: intent.launch.run.id,
        }))
      );
      expect(await statusOf(holder)).toBe('running');
      expect(await slotsRead({ resources: ['resource', 'absent'] })).toEqual([
        {
          resource: 'resource',
          limit: 3,
          source: 'install_config',
          holders: byRun([holder, first, second].map(holderOf)),
          queued: [],
        },
      ]);
    });
    test('lowering the install capacity below its holders admits nothing and ends nothing', async () => {
      await harness.setResourceCapacity('resource', 3);
      const holders = [start(), start(), start()];
      for (const intent of holders)
        expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'admitted' });
      await harness.setResourceCapacity('resource', 1);
      const drain = () => store.drainResourceStarts({ resource: 'resource', hostId: 'host' });
      expect(await drain()).toEqual([]);
      const late = start();
      expect(await store.admitResourceStart(late)).toMatchObject({ status: 'queued' });
      expect(await drain()).toEqual([]);
      for (const intent of holders) expect(await statusOf(intent)).toBe('pending');
      expect(await slotsRead()).toEqual([
        {
          resource: 'resource',
          limit: 1,
          source: 'install_config',
          holders: byRun(holders.map(holderOf)),
          queued: [queuedOf(late)],
        },
      ]);
    });

    test('a queued request on a host outside the given set is listed with the run it waits behind', async () => {
      const [holder, here, elsewhere] = [start(), start(), start('queue', 'other-host')];
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      expect(await store.admitResourceStart(here)).toMatchObject({ status: 'queued' });
      expect(await store.admitResourceStart(elsewhere)).toMatchObject({ status: 'queued' });
      const listed = await store.listQueuedStartsOffHosts(['host']);
      expect(listed).toEqual([
        expect.objectContaining({
          requestId: elsewhere.launch.run.id,
          resource: 'resource',
          hostId: 'other-host',
          itemId: null,
          blockerRunId: holder.launch.run.id,
        }),
      ]);
      expect(await store.listQueuedStartsOffHosts(['host', 'other-host'])).toEqual([]);
    });

    test("a host's failed drain is listed from its first failure until a drain of it succeeds", async () => {
      // A success on a host that never failed records nothing.
      await store.recordHostDrain({ hostId: 'host', failure: null });
      expect(await store.listFailedHostDrains()).toEqual([]);

      await store.recordHostDrain({ hostId: 'host', failure: { cause: 'first' } });
      const [first] = await store.listFailedHostDrains();
      expect(first).toEqual({ hostId: 'host', cause: 'first', failedAt: expect.any(String) });
      await store.recordHostDrain({ hostId: 'other-host', failure: { cause: 'elsewhere' } });
      await store.recordHostDrain({ hostId: 'host', failure: { cause: 'again' } });
      const byHost = async () =>
        [...(await store.listFailedHostDrains())].sort((a, b) => a.hostId.localeCompare(b.hostId));
      expect(await byHost()).toEqual([
        { hostId: 'host', cause: 'again', failedAt: first?.failedAt },
        { hostId: 'other-host', cause: 'elsewhere', failedAt: expect.any(String) },
      ]);

      await store.recordHostDrain({ hostId: 'host', failure: null });
      expect(await byHost()).toEqual([expect.objectContaining({ hostId: 'other-host' })]);
    });
  });
}
