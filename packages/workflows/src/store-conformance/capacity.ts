import { beforeEach, describe, expect, test } from 'bun:test';
import { resourceStartFixtures } from '../resource-start-conformance';
import type { ResourceStartIntent } from '../schemas/resource-start';
import { readCapacityWait } from '../schemas/run-metadata';
import { deadlineWaitCursor, type IWorkflowStore } from '../store';
import type { WorkflowStoreHarness } from '../store-conformance';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  pauseAtAttention,
  questionDue,
  rejection,
} from './fixtures';

/**
 * A resource's limit, as its starts declare it or leave it and as the install config changes
 * it: a slot read reports what admission applies, a raise lets the next drain admit the queue,
 * and a lower ends nothing. It lists the paused runs waiting for the slot. A request queued for the slot is listed by the host whose drain
 * admits it, and a host's failed drain is recorded until one succeeds.
 */
export function describeCapacityConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('resource capacity', () => {
    let harness: WorkflowStoreHarness;
    let store: IWorkflowStore;
    beforeEach(() => {
      harness = getHarness();
      store = harness.store;
    });

    const { launch, start } = resourceStartFixtures(
      CONFORMANCE_CODEBASE_ID,
      CONFORMANCE_CONVERSATION_ID
    );
    /** `intent`'s run as a slot read lists it. */
    const holderOf = (intent: ResourceStartIntent) => ({
      runId: intent.launch.run.id,
      workflowName: intent.launch.run.workflow_name,
    });
    const queuedOf = (intent: ResourceStartIntent) => ({
      requestId: intent.launch.run.id,
      hostId: intent.hostId,
      workflowName: intent.launch.run.workflow_name,
      rank: 'new' as const,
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
    /** Prepare `count` starts of one binding onto its workflow's declared resource. */
    async function startBinding(
      count: number,
      workflow: { name: string; capacity?: number },
      bindingCapacity?: number
    ): Promise<string[]> {
      const statuses: string[] = [];
      for (let index = 0; index < count; index++) {
        const receiptId = crypto.randomUUID();
        await store.acceptStartReceipt({
          receipt: {
            id: receiptId,
            sourceInstanceId: 'source',
            deliveryId: null,
            contentDigest: receiptId,
            receivedAt: new Date().toISOString(),
            occurredAt: null,
            sourceActor: null,
          },
          outcome: 'matched',
          bindings: [
            {
              bindingId: 'binding',
              bindingRevision: null,
              hostId: 'host',
              runAsUserId: 'operator',
              resource: 'resource',
              overlap: 'queue',
              launch: {
                cwd: '/conformance',
                workflowName: 'conformance',
                inputs: {},
                isolation: { kind: 'in-place' },
              },
              ...(bindingCapacity === undefined ? {} : { capacity: bindingCapacity }),
            },
          ],
        });
        const identity = { receiptId, bindingId: 'binding', ownerId: 'o' };
        expect(await store.claimStartBindingPreparation(identity)).toBe(true);
        const result = await store.completeStartBindingPreparation({
          ...identity,
          launch: launch(),
          resource: workflow,
        });
        statuses.push(result?.status ?? 'lost');
      }
      return statuses;
    }
    const recordedLimit = async (resource: string): Promise<number | undefined> =>
      (await store.listResourceSlots({ resources: [resource] }))[0]?.limit;
    const admitted = (count: number): string[] => Array<string>(count).fill('admitted');
    test('a start queued for a full slot is listed with every run that fills it', async () => {
      const [first, second, queued] = [start(), start(), start()].map(intent => ({
        ...intent,
        capacity: 2,
      }));
      await harness.setResourceCapacity('resource', 2);
      for (const intent of [first, second, queued]) await store.admitResourceStart(intent);
      expect(await store.listRunHeldStarts()).toEqual([
        {
          requestId: queued.launch.run.id,
          resource: 'resource',
          holds: 'slot',
          runs: expect.arrayContaining([first.launch.run.id, second.launch.run.id]),
        },
      ]);
    });

    test("a binding without a capacity takes its workflow's declared capacity", async () => {
      expect(await startBinding(4, { name: 'build', capacity: 3 })).toEqual([
        ...admitted(3),
        'queued',
      ]);
      expect(await startBinding(2, { name: 'undeclared' })).toEqual([...admitted(1), 'queued']);
      expect(await recordedLimit('undeclared')).toBe(1);
    });
    test("a binding's own capacity wins over its workflow's", async () => {
      expect(await startBinding(3, { name: 'build', capacity: 3 }, 2)).toEqual([
        ...admitted(2),
        'queued',
      ]);
    });
    test("the install config's capacity wins over the binding's and the workflow's", async () => {
      await harness.setResourceCapacity('lower', 1);
      await harness.setResourceCapacity('higher', 4);
      expect(await startBinding(2, { name: 'lower', capacity: 3 })).toEqual([
        ...admitted(1),
        'queued',
      ]);
      expect(await startBinding(5, { name: 'higher', capacity: 3 }, 2)).toEqual([
        ...admitted(4),
        'queued',
      ]);
    });
    test('a binding start that declares no capacity keeps the one its slot recorded', async () => {
      expect(await startBinding(1, { name: 'build', capacity: 3 })).toEqual(['admitted']);
      expect(await startBinding(3, { name: 'build' })).toEqual([...admitted(2), 'queued']);
      expect(await recordedLimit('build')).toBe(3);
    });
    test("the install config's capacity wins over the recorded one when a start declares none", async () => {
      expect(await startBinding(1, { name: 'build', capacity: 3 })).toEqual(['admitted']);
      await harness.setResourceCapacity('build', 2);
      expect(await startBinding(2, { name: 'build' })).toEqual(['admitted', 'queued']);
    });
    test('a direct start that declares no capacity is checked against the recorded one', async () => {
      const holder = start('queue', 'host', 3);
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      const admit = async () => {
        const direct = launch();
        await store.createWorkflowRun({ ...direct.run, working_path: direct.execution.cwd });
        const full = await store.pendingRunSlotFull({
          resource: 'resource',
          runId: direct.run.id,
        });
        return {
          full,
          blocker: await store.admitPendingRun({ resource: 'resource', launch: direct }),
        };
      };
      for (let free = 2; free > 0; free--)
        expect(await admit()).toEqual({ full: false, blocker: null });
      expect((await admit()).blocker).toMatchObject({ holds: 'slot' });
      expect(await store.listResourceSlots({ resources: ['resource'] })).toMatchObject([
        { limit: 3 },
      ]);
      await harness.setResourceCapacity('resource', 4);
      expect(await admit()).toEqual({ full: false, blocker: null });
      expect((await admit()).blocker).toMatchObject({ holds: 'slot' });
    });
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
        waiters: [],
        items: null,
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
          waiters: [],
          items: null,
          queued: [],
        },
      ]);
    });
    test('a drain passes over a request it may not admit, which keeps its place', async () => {
      const [holder, first, second] = [start(), start(), start()];
      for (const intent of [holder, first, second]) await store.admitResourceStart(intent);
      const id = (intent: ResourceStartIntent) => intent.launch.run.id;
      const end = async (intent: ResourceStartIntent): Promise<void> => {
        await store.claimPendingWorkflowRun(id(intent));
        await store.completeWorkflowRun(id(intent), { duration_ms: 1 });
      };
      await end(holder);
      const slot = { resource: 'resource', hostId: 'host' };
      expect(await store.drainResourceStarts({ ...slot, only: new Set() })).toEqual([]);
      expect(
        await store.drainResourceStarts({ ...slot, only: new Set([id(second)]) })
      ).toMatchObject([{ status: 'admitted', requestId: id(second) }]);
      expect((await store.getResourceStartRequest(id(first)))?.status).toBe('queued');
      await end(second);
      expect(await store.drainResourceStarts(slot)).toMatchObject([
        { status: 'admitted', requestId: id(first) },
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
          waiters: [],
          items: null,
          queued: [queuedOf(late)],
        },
      ]);
    });

    test('a slot read lists the paused runs waiting for it apart, in the order they go, until each continues', async () => {
      const admitRunning = async (intent: ResourceStartIntent): Promise<string> => {
        expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'admitted' });
        const { id } = intent.launch.run;
        await store.claimPendingWorkflowRun(id);
        return id;
      };
      const due = {
        owner: 'node',
        nodeId: 'pause',
        kind: 'time',
        pauseId: 'pause-1',
        waitingSince: '2026-01-01T00:00:00.000Z',
        resumeAt: '2026-01-01T00:00:01.000Z',
      } as const;
      const cursor = deadlineWaitCursor(due);
      /** A run that started in `year`, paused and gave back its slot. */
      const released = async (intent: ResourceStartIntent, year: string): Promise<string> => {
        const id = await admitRunning(intent);
        await harness.backdate(id, { started_at: new Date(year) });
        await store.pauseWorkflowRunForWait(id, due, { kind: 'started', stepName: 'pause' });
        await store.releasePausedRunSlot(id, cursor);
        return id;
      };
      const read = async () => {
        const [slot] = await store.listResourceSlots({ resources: ['resource'] });
        return { holders: slot?.holders, waiters: slot?.waiters };
      };
      const [a, b, h] = [start(), start(), start()];
      // The second refused started first, so start order would list it first.
      const first = await released(a, '2020-01-01');
      const second = await released(b, '2019-01-01');
      const holder = await admitRunning(h);
      expect(await read()).toEqual({ holders: [holderOf(h)], waiters: [] });
      for (const id of [first, second]) {
        await expect(store.resumeWorkflowRun(id, cursor)).rejects.toThrow();
        await Bun.sleep(2);
      }
      const waiterOf = async (intent: ResourceStartIntent) => ({
        ...holderOf(intent),
        since:
          readCapacityWait((await store.getWorkflowRun(intent.launch.run.id))?.metadata)?.since ??
          'never refused',
      });
      const waiters = [await waiterOf(a), await waiterOf(b)];
      expect(await read()).toEqual({ holders: [holderOf(h)], waiters });
      await store.completeWorkflowRun(holder, { duration_ms: 1 });
      expect(await read()).toEqual({ holders: [], waiters });
      await store.resumeWorkflowRun(first, cursor);
      expect(await read()).toEqual({ holders: [holderOf(a)], waiters: waiters.slice(1) });
      await store.completeWorkflowRun(first, { duration_ms: 1 });
      await store.resumeWorkflowRun(second, cursor);
      expect(await read()).toEqual({ holders: [holderOf(b)], waiters: [] });
    });

    test('a full slot holds back the continuation of an overdue question, not its expiry', async () => {
      const [asking, filling] = [start(), start()];
      const [question, holder] = [asking.launch.run.id, filling.launch.run.id];
      const pause = { nodeId: 'ask', pauseId: 'ask-1' };
      const answered = { kind: 'answered', ...pause } as const;
      const due = async () =>
        (await store.listDueWorkflowContinuations(new Date(), 50)).map(run => run.id);
      expect(await store.admitResourceStart(asking)).toMatchObject({ status: 'admitted' });
      await store.claimPendingWorkflowRun(question);
      await pauseAtAttention(store, question, questionDue());
      await store.releasePausedRunSlot(question, { kind: 'pause', ...pause });
      expect(await store.admitResourceStart(filling)).toMatchObject({ status: 'admitted' });
      await store.claimPendingWorkflowRun(holder);

      expect(await due()).toEqual([question]);
      expect(await store.expireAttentionWait(question, 'ask-1', new Date())).toEqual({
        expired: true,
      });
      expect(await rejection(store.resumeWorkflowRun(question, answered))).toMatchObject({
        refusal: 'waiting',
      });
      expect(await due()).toEqual([]);
      await store.completeWorkflowRun(holder, { duration_ms: 1 });
      expect(await due()).toEqual([question]);
      expect((await store.resumeWorkflowRun(question, answered)).status).toBe('running');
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

    test('a queued request is drainable once no unfinished run, a paused one included, holds it', async () => {
      const [holder, next, last] = [start(), start(), start()];
      for (const intent of [holder, next, last]) await store.admitResourceStart(intent);
      const { id } = holder.launch.run;
      await store.claimPendingWorkflowRun(id);
      expect(await store.listDrainableStarts()).toEqual([]);
      await store.pauseWorkflowRunForWait(
        id,
        {
          owner: 'node',
          nodeId: 'later',
          kind: 'time',
          pauseId: 'later',
          waitingSince: new Date().toISOString(),
          resumeAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        { kind: 'started', stepName: 'later' }
      );
      expect((await store.getWorkflowRun(id))?.status).toBe('paused');
      expect(await store.listDrainableStarts()).toEqual([]);
      await store.cancelWorkflowRun(id);
      expect(await store.listDrainableStarts()).toEqual([next.launch.run.id]);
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
