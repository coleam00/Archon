import {
  workflowNoticeDataSchema,
  WORKFLOW_NOTICE_LIMITS,
  emitWorkflowNotice,
} from '../workflow-notice';
import { resourceStartFixtures } from '../resource-start-conformance';
import {
  SourceReceiptDigestConflictError,
  type DamagedStartReceipt,
} from '../resource-start-store';
import {
  RUN_ENDED_SOURCE_ACTOR,
  type ResourceStartBindingIntent,
  type SourceReceiptAcceptance,
} from '../schemas/resource-start';
import { beforeEach, describe, expect, test } from 'bun:test';
import type { IWorkflowStore } from '../store';
import type { WorkflowStoreHarness } from '../store-conformance';
import { CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID, eight, rejection } from './fixtures';

export function describeStartReceiptConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('start receipts', () => {
    let harness: WorkflowStoreHarness;
    let store: IWorkflowStore;
    beforeEach(() => {
      harness = getHarness();
      store = harness.store;
    });

    const { launch } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
    const binding: ResourceStartBindingIntent = {
      bindingId: 'binding',
      bindingRevision: 'v1',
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
    };
    const acceptance = (): SourceReceiptAcceptance => ({
      receipt: {
        id: crypto.randomUUID(),
        sourceInstanceId: 'source',
        deliveryId: 'delivery',
        contentDigest: 'digest',
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: null,
      },
      outcome: 'matched' as const,
      bindings: [binding] as [ResourceStartBindingIntent],
    });
    const { start } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
    async function skipFire(input: SourceReceiptAcceptance, fireBinding = binding) {
      input.bindings[0] = { ...fireBinding, overlap: 'skip' };
      await store.acceptStartReceipt(input);
      const identity = {
        receiptId: input.receipt.id,
        bindingId: fireBinding.bindingId,
        ownerId: 'owner',
      };
      expect(await store.claimStartBindingPreparation(identity)).toBe(true);
      const prepared = launch();
      const result = await store.completeStartBindingPreparation({ ...identity, launch: prepared });
      if (result?.status !== 'skipped') throw new Error('Expected skipped admission');
      expect(await store.getWorkflowRun(prepared.run.id)).toBeNull();
      return { identity, prepared, result };
    }
    test("a binding start holds its workflow's declared resource, so a direct start waits on it", async () => {
      const input = acceptance();
      await store.acceptStartReceipt(input);
      const identity = { receiptId: input.receipt.id, bindingId: binding.bindingId, ownerId: 'o' };
      expect(await store.claimStartBindingPreparation(identity)).toBe(true);
      const prepared = launch();
      expect(
        await store.completeStartBindingPreparation({
          ...identity,
          launch: prepared,
          resource: { name: 'build' },
        })
      ).toMatchObject({ status: 'admitted' });
      expect(await store.getResourceStartRequest(prepared.run.id)).toMatchObject({
        resource: 'build',
      });
      const direct = launch();
      await store.createWorkflowRun(direct.run);
      expect(
        await store.admitPendingRun({ resource: 'build', capacity: 1, launch: direct })
      ).toEqual({
        kind: 'run',
        id: prepared.run.id,
        holds: 'slot',
      });
    });
    /** Prepare `count` starts of one binding onto its workflow's declared resource. */
    async function startBinding(
      count: number,
      workflow: { name: string; capacity?: number },
      bindingCapacity?: number
    ): Promise<string[]> {
      const statuses: string[] = [];
      for (let index = 0; index < count; index++) {
        const input = acceptance();
        input.receipt.deliveryId = crypto.randomUUID();
        if (bindingCapacity !== undefined)
          input.bindings[0] = { ...binding, capacity: bindingCapacity };
        await store.acceptStartReceipt(input);
        const identity = {
          receiptId: input.receipt.id,
          bindingId: binding.bindingId,
          ownerId: 'o',
        };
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
    const admitted = (count: number): string[] => Array<string>(count).fill('admitted');
    test("a binding without a capacity takes its workflow's declared capacity", async () => {
      expect(await startBinding(4, { name: 'build', capacity: 3 })).toEqual([
        ...admitted(3),
        'queued',
      ]);
      expect(await startBinding(2, { name: 'undeclared' })).toEqual([...admitted(1), 'queued']);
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
    test('skipped explicit fires notify their source run, including after it ends', async () => {
      const longSuffix = 'x'.repeat(WORKFLOW_NOTICE_LIMITS.labelValueLength);
      const fireBinding = {
        ...binding,
        bindingId: `binding\n${longSuffix}`,
        resource: `resource\u007f${longSuffix}`,
      };
      const holder = { ...start(), resource: fireBinding.resource };
      await store.admitResourceStart(holder);
      for (const [bindingId, expectedBinding] of [
        [
          fireBinding.bindingId,
          `binding\\u000a${'x'.repeat(WORKFLOW_NOTICE_LIMITS.labelValueLength - 14)}…`,
        ],
        [`${'x'.repeat(198)}\n`, `${'x'.repeat(198)}…`],
        [`${'x'.repeat(193)}\nxx`, `${'x'.repeat(193)}\\u000a…`],
        [`${'x'.repeat(194)}\n`, `${'x'.repeat(194)}\\u000a`],
      ]) {
        for (const ended of [false, true]) {
          const source = await store.createWorkflowRun(launch().run);
          await store.claimPendingWorkflowRun(source.id);
          if (ended) await store.completeWorkflowRun(source.id, { duration_ms: 1 });
          const before = await store.getWorkflowRun(source.id);
          const input = acceptance();
          input.receipt.deliveryId = `delivery\t${longSuffix}${crypto.randomUUID()}`;
          input.receipt.sourceActor = { source: 'archon-run', id: source.id };
          const { prepared } = await skipFire(input, { ...fireBinding, bindingId });
          expect(await store.getStartReceipt(input.receipt.id)).toMatchObject({
            deliveryId: input.receipt.deliveryId,
            bindings: [{ bindingId, intent: { resource: fireBinding.resource } }],
          });
          expect(await store.getResourceStartRequest(prepared.run.id)).toMatchObject({
            status: 'skipped',
            resource: fireBinding.resource,
          });
          const events =
            (await store.listEventsForRuns([source.id], ['workflow_notice'])).get(source.id) ?? [];
          expect(events).toHaveLength(1);
          const notice = workflowNoticeDataSchema.parse(events[0]?.data);
          expect(notice).toMatchObject({
            text: 'Trigger fire dropped, not queued (overlap=skip).',
            node: null,
            labels: {
              binding: expectedBinding,
              resource: `resource\\u007f${'x'.repeat(WORKFLOW_NOTICE_LIMITS.labelValueLength - 15)}…`,
              blocker_kind: 'run',
              blocker: holder.launch.run.id,
              delivery: `delivery\\u0009${'x'.repeat(WORKFLOW_NOTICE_LIMITS.labelValueLength - 15)}…`,
              overlap: 'skip',
            },
          });
          expect(await store.getWorkflowRun(source.id)).toEqual(before);
        }
      }
      const queued = { ...start(), resource: fireBinding.resource };
      await store.admitResourceStart(queued);
      await store.claimPendingWorkflowRun(holder.launch.run.id);
      await store.completeWorkflowRun(holder.launch.run.id, { duration_ms: 1 });
      const source = await store.createWorkflowRun(launch().run);
      const input = acceptance();
      input.receipt.deliveryId = crypto.randomUUID();
      input.receipt.sourceActor = { source: 'archon-run', id: source.id };
      await skipFire(input, fireBinding);
      expect(
        (await store.listEventsForRuns([source.id], ['workflow_notice'])).get(source.id)?.[0]?.data
      ).toMatchObject({ labels: { blocker_kind: 'request', blocker: queued.launch.run.id } });
    });
    for (const ended of [false, true]) {
      test(`a source run at its notice limit still records a skipped fire (ended=${ended})`, async () => {
        const holder = start();
        await store.admitResourceStart(holder);
        const source = await store.createWorkflowRun(launch().run);
        await store.claimPendingWorkflowRun(source.id);
        for (let i = 0; i < WORKFLOW_NOTICE_LIMITS.perRun; i++)
          await emitWorkflowNotice(store, {
            runId: source.id,
            text: 'Author notice',
            node: 'author',
            labels: {},
          });
        if (ended) await store.completeWorkflowRun(source.id, { duration_ms: 1 });
        const before = await store.getWorkflowRun(source.id);
        const notices = await store.listEventsForRuns([source.id], ['workflow_notice']);
        const input = acceptance();
        input.receipt.sourceActor = { source: 'archon-run', id: source.id };
        const { identity, prepared, result } = await skipFire(input);
        expect(result).toMatchObject({
          status: 'skipped',
          blocker: { kind: 'run', id: holder.launch.run.id },
        });
        expect(await store.getResourceStartRequest(prepared.run.id)).toMatchObject({
          status: 'skipped',
          blocker: result.blocker,
        });
        expect(await store.getStartReceipt(input.receipt.id)).toMatchObject({
          bindings: [
            { status: 'complete', error: null, requestStatus: 'skipped', disposition: result },
          ],
        });
        expect(
          await store.completeStartBindingPreparation({ ...identity, launch: prepared })
        ).toBeNull();
        expect(
          await store.admitResourceStart({ ...start('skip'), launch: prepared, receipt: identity })
        ).toEqual(result);
        expect(await store.listEventsForRuns([source.id], ['workflow_notice'])).toEqual(notices);
        expect(await store.getWorkflowRun(source.id)).toEqual(before);
      });
    }
    test('admission uses the remaining shared notice allowance', async () => {
      await store.admitResourceStart(start());
      const source = await store.createWorkflowRun(launch().run);
      await store.claimPendingWorkflowRun(source.id);
      const authorNotice = { runId: source.id, text: 'Author notice', node: 'author', labels: {} };
      for (let i = 0; i < WORKFLOW_NOTICE_LIMITS.perRun - 1; i++)
        await emitWorkflowNotice(store, authorNotice);
      for (let i = 0; i < 2; i++) {
        const input = acceptance();
        input.receipt.deliveryId = crypto.randomUUID();
        input.receipt.sourceActor = { source: 'archon-run', id: source.id };
        const { prepared, result } = await skipFire(input);
        expect(await store.getResourceStartRequest(prepared.run.id)).toMatchObject({
          status: 'skipped',
        });
        expect(await store.getStartReceipt(input.receipt.id)).toMatchObject({
          bindings: [{ status: 'complete', error: null, disposition: result }],
        });
        const events =
          (await store.listEventsForRuns([source.id], ['workflow_notice'])).get(source.id) ?? [];
        expect(events).toHaveLength(WORKFLOW_NOTICE_LIMITS.perRun);
        expect(
          events.filter(
            event =>
              workflowNoticeDataSchema.parse(event.data).labels.kind === 'trigger_fire_skipped'
          )
        ).toHaveLength(1);
      }
      expect(await rejection(emitWorkflowNotice(store, authorNotice))).toMatchObject({
        reason: 'run_limit',
      });
    });
    test('scheduled skips and runless explicit fires produce no notice', async () => {
      await store.admitResourceStart(start());
      const source = await store.createWorkflowRun(launch().run);
      for (const scheduled of [true, false]) {
        const input = acceptance();
        input.receipt.deliveryId = scheduled ? null : 'manual';
        input.receipt.sourceActor = scheduled ? { source: 'archon-run', id: source.id } : null;
        await skipFire(input);
      }
      expect(await store.listWorkflowNoticeRows()).toEqual([]);
    });
    test('delivery replay and repeated request admission add no second skipped-fire notice', async () => {
      await store.admitResourceStart(start());
      const source = await store.createWorkflowRun(launch().run);
      const input = acceptance();
      input.receipt.sourceActor = { source: 'archon-run', id: source.id };
      const { identity, prepared, result } = await skipFire(input);
      expect(
        await store.acceptStartReceipt({
          ...input,
          receipt: { ...input.receipt, id: crypto.randomUUID() },
        })
      ).toEqual({ receiptId: input.receipt.id, replay: true });
      expect(
        await store.completeStartBindingPreparation({ ...identity, launch: prepared })
      ).toBeNull();
      expect(
        await store.admitResourceStart({ ...start('skip'), launch: prepared, receipt: identity })
      ).toEqual(result);
      expect(
        (await store.listEventsForRuns([source.id], ['workflow_notice'])).get(source.id)
      ).toHaveLength(1);
    });
    test('receipt deduplication compares verified content and preparation has one owner', async () => {
      const store = harness.store,
        input = acceptance();
      expect(await store.acceptStartReceipt(input)).toEqual({
        receiptId: input.receipt.id,
        replay: false,
      });
      expect(
        await store.acceptStartReceipt({
          ...input,
          receipt: { ...input.receipt, id: crypto.randomUUID() },
        })
      ).toEqual({ receiptId: input.receipt.id, replay: true });
      expect(
        await rejection(
          store.acceptStartReceipt({
            ...input,
            receipt: { ...input.receipt, id: crypto.randomUUID(), contentDigest: 'different' },
          })
        )
      ).toBeInstanceOf(SourceReceiptDigestConflictError);
      const owners = await eight(index =>
        store.claimStartBindingPreparation({
          receiptId: input.receipt.id,
          bindingId: binding.bindingId,
          ownerId: String(index),
        })
      );
      expect(owners.filter(Boolean)).toHaveLength(1);
      const ownerId = String(owners.indexOf(true));
      const identity = { receiptId: input.receipt.id, bindingId: binding.bindingId, ownerId };
      const prepared = launch();
      expect(
        await store.completeStartBindingPreparation({
          ...identity,
          ownerId: 'stale',
          launch: prepared,
        })
      ).toBeNull();
      prepared.run.metadata.admission_checkout_guard = 'false';
      await expect(
        store.completeStartBindingPreparation({ ...identity, launch: prepared })
      ).rejects.toThrow('expected a boolean');
      expect(await store.getResourceStartRequest(prepared.run.id)).toBeNull();
      expect(await store.getStartReceipt(input.receipt.id)).toMatchObject({
        bindings: [{ status: 'preparing' }],
      });
      prepared.run.metadata.admission_checkout_guard = true;
      const result = await store.completeStartBindingPreparation({ ...identity, launch: prepared });
      expect(result).toEqual({
        status: 'admitted',
        requestId: prepared.run.id,
        runId: prepared.run.id,
      });
      expect(
        await store.completeStartBindingPreparation({ ...identity, launch: launch() })
      ).toBeNull();
      expect(await store.getStartReceipt(input.receipt.id)).toMatchObject({
        bindings: [{ status: 'complete', requestStatus: 'admitted', disposition: result }],
      });
      expect(await store.listPendingStartBindings({ hostId: 'host' })).toEqual([]);
    });
    test('delivery lookup answers only for the recorded source and delivery', async () => {
      const input = acceptance();
      expect(await store.hasStartReceiptForDelivery('source', 'delivery')).toBe(false);
      await store.acceptStartReceipt(input);
      await store.acceptStartReceipt({
        ...input,
        receipt: { ...input.receipt, id: crypto.randomUUID(), deliveryId: null },
      });
      expect(await store.hasStartReceiptForDelivery('source', 'delivery')).toBe(true);
      expect(await store.hasStartReceiptForDelivery('source', 'other-delivery')).toBe(false);
      expect(await store.hasStartReceiptForDelivery('other-source', 'delivery')).toBe(false);
    });
    test('receiptIds selects only the pending bindings of those receipts, and none when empty', async () => {
      const store = harness.store;
      const older = acceptance();
      const named = { ...acceptance(), receipt: { ...acceptance().receipt, deliveryId: 'named' } };
      await store.acceptStartReceipt(older);
      await store.acceptStartReceipt(named);
      expect(
        await store.listPendingStartBindings({
          hostId: 'host',
          limit: 1,
          receiptIds: [named.receipt.id],
        })
      ).toMatchObject([{ receiptId: named.receipt.id }]);
      expect(await store.listPendingStartBindings({ hostId: 'host', receiptIds: [] })).toEqual([]);
    });
    test('an unreadable pending binding is reported beside the others and does not count toward the limit', async () => {
      // Bindings created in the same instant order by id, so the damaged one reads first.
      const older = acceptance();
      const newer = { ...acceptance(), receipt: { ...acceptance().receipt, deliveryId: 'newer' } };
      newer.bindings[0] = { ...binding, bindingId: 'next' };
      await store.acceptStartReceipt(older);
      await store.acceptStartReceipt(newer);
      await harness.damageStartBinding(older.receipt.id, binding.bindingId);

      const listed = await store.listPendingStartBindings({ hostId: 'host', limit: 1 });
      const damaged = listed.filter((entry): entry is DamagedStartReceipt => 'document' in entry);
      expect(damaged).toHaveLength(1);
      expect(damaged[0]?.error).toBeInstanceOf(Error);
      expect(damaged[0]).toMatchObject({ receiptId: older.receipt.id, bindingId: 'binding' });
      expect(listed.filter(entry => !('document' in entry))).toMatchObject([
        {
          receiptId: newer.receipt.id,
          bindingId: 'next',
          status: 'pending',
          intent: { bindingId: 'next' },
        },
      ]);
    });
    test('a binding that does not read is reported beside its readable sibling, which still prepares', async () => {
      const input: SourceReceiptAcceptance = {
        receipt: acceptance().receipt,
        outcome: 'matched',
        bindings: [binding, { ...binding, bindingId: 'sibling', hostId: 'other-host' }],
      };
      await store.acceptStartReceipt(input);
      const id = input.receipt.id;
      const before = await store.getStartReceipt(id);
      await harness.damageStartBinding(id, 'sibling');

      const read = await store.getStartReceipt(id);
      expect(read?.bindings).toEqual(
        before?.bindings.filter(entry => entry.bindingId !== 'sibling')
      );
      expect(read?.damagedBindings).toEqual([
        { bindingId: 'sibling', error: expect.stringContaining(`'sibling' of receipt '${id}'`) },
      ]);
      expect(await store.listPendingStartBindings({ hostId: 'host' })).toMatchObject([
        { receiptId: id, bindingId: 'binding', status: 'pending' },
      ]);
      const other = await store.listPendingStartBindings({ hostId: 'other-host' });
      expect(other).toMatchObject([{ receiptId: id, bindingId: 'sibling' }]);
      expect(other[0]).toHaveProperty('document');

      const identity = { receiptId: id, bindingId: 'binding', ownerId: 'owner' };
      expect(await store.claimStartBindingPreparation(identity)).toBe(true);
      expect(
        await store.completeStartBindingPreparation({ ...identity, launch: launch() })
      ).toMatchObject({ status: 'admitted' });
      // Writing the readable binding kept the damaged one as it was stored.
      expect(await store.getStartReceipt(id)).toMatchObject({
        bindings: [{ bindingId: 'binding', status: 'complete' }],
        damagedBindings: [{ bindingId: 'sibling' }],
      });
    });
    test('preparation failure and reset require the exact current owner', async () => {
      const store = harness.store,
        input = acceptance();
      await store.acceptStartReceipt(input);
      const identity = {
        receiptId: input.receipt.id,
        bindingId: binding.bindingId,
        ownerId: 'owner',
      };
      expect(await store.claimStartBindingPreparation(identity)).toBe(true);
      expect(await store.resetStartBindingPreparation({ ...identity, ownerId: 'stale' })).toBe(
        false
      );
      expect(await store.resetStartBindingPreparation(identity)).toBe(true);
      expect(await store.listPendingStartBindings({ hostId: 'host' })).toMatchObject([
        { status: 'pending' },
      ]);
      expect(await store.claimStartBindingPreparation({ ...identity, ownerId: 'next' })).toBe(true);
      expect(await store.resetStartBindingPreparation(identity)).toBe(false);
      expect(await store.resetStartBindingPreparation({ ...identity, ownerId: 'next' })).toBe(true);
      expect(await store.claimStartBindingPreparation(identity)).toBe(true);
      expect(
        await store.failStartBindingPreparation({ ...identity, ownerId: 'stale', error: 'stale' })
      ).toBe(false);
      expect(await store.failStartBindingPreparation({ ...identity, error: 'rejected' })).toBe(
        true
      );
      expect(await store.listPendingStartBindings({ hostId: 'host' })).toEqual([]);
    });
    test("a binding's intent is replaced only by its preparing owner, and read back with its event inputs", async () => {
      const input = acceptance();
      await store.acceptStartReceipt(input);
      const identity = { receiptId: input.receipt.id, bindingId: binding.bindingId, ownerId: 'o' };
      const intent: ResourceStartBindingIntent = {
        ...binding,
        bindingRevision: 'v2',
        resource: 'other',
        eventInputs: { issue: 'fix the login page' },
      };
      expect(await store.replaceStartBindingIntent({ ...identity, intent })).toBe(false);
      expect(await store.claimStartBindingPreparation(identity)).toBe(true);
      expect(await store.replaceStartBindingIntent({ ...identity, ownerId: 'stale', intent })).toBe(
        false
      );
      expect(await store.replaceStartBindingIntent({ ...identity, intent })).toBe(true);
      expect((await store.getStartReceipt(input.receipt.id))?.bindings).toMatchObject([
        { bindingRevision: 'v2', intent: { resource: 'other', eventInputs: intent.eventInputs } },
      ]);
      const prepared = launch();
      expect(
        await store.completeStartBindingPreparation({ ...identity, launch: prepared })
      ).toMatchObject({ status: 'admitted' });
      expect((await store.getResourceStartRequest(prepared.run.id))?.resource).toBe('other');
    });
    test('a queued start goes back to preparation once, and then has one disposition', async () => {
      const queue = async () => {
        const input = acceptance();
        input.receipt.deliveryId = crypto.randomUUID();
        input.bindings[0] = { ...binding, capacity: 1 };
        await store.acceptStartReceipt(input);
        const identity = {
          receiptId: input.receipt.id,
          bindingId: binding.bindingId,
          ownerId: 'o',
        };
        expect(await store.claimStartBindingPreparation(identity)).toBe(true);
        const prepared = launch();
        const result = await store.completeStartBindingPreparation({
          ...identity,
          launch: prepared,
        });
        return { identity, prepared, result };
      };
      const first = await queue();
      const second = await queue();
      expect(first.result?.status).toBe('admitted');
      expect(second.result?.status).toBe('queued');
      const returnOf = ({ identity, prepared }: typeof first) =>
        store.returnQueuedStartToPreparation({
          requestId: prepared.run.id,
          receiptId: identity.receiptId,
          bindingId: identity.bindingId,
        });
      expect(await returnOf(first)).toBeNull();
      expect((await returnOf(second))?.run.id).toBe(second.prepared.run.id);
      expect(await returnOf(second)).toBeNull();
      expect(await store.listQueuedResourceStartsForHost('host')).toEqual([]);
      // The request it left stays inspectable, withdrawn.
      expect((await store.getResourceStartRequest(second.prepared.run.id))?.status).toBe(
        'withdrawn'
      );
      expect(
        await store.listPendingStartBindings({
          hostId: 'host',
          receiptIds: [second.identity.receiptId],
        })
      ).toMatchObject([{ status: 'pending', disposition: null }]);

      const again = { ...second.identity, ownerId: 'next' };
      expect(await store.claimStartBindingPreparation(again)).toBe(true);
      const prepared = launch();
      expect(
        await store.completeStartBindingPreparation({ ...again, launch: prepared })
      ).toMatchObject({ status: 'queued' });
      expect((await store.getStartReceipt(second.identity.receiptId))?.bindings).toMatchObject([
        { status: 'complete', disposition: { status: 'queued', requestId: prepared.run.id } },
      ]);
    });
    test('a queued start whose binding does not read leaves the queue for preparation, which reports it', async () => {
      const queue = async (deliveryId: string) => {
        const input = acceptance();
        input.receipt.deliveryId = deliveryId;
        input.bindings[0] = { ...binding, capacity: 1 };
        await store.acceptStartReceipt(input);
        const identity = { receiptId: input.receipt.id, bindingId: binding.bindingId };
        const owner = { ...identity, ownerId: 'o' };
        expect(await store.claimStartBindingPreparation(owner)).toBe(true);
        const prepared = launch();
        await store.completeStartBindingPreparation({ ...owner, launch: prepared });
        return { ...identity, requestId: prepared.run.id };
      };
      await queue('holder');
      const queued = await queue('queued');
      await harness.damageStartBinding(queued.receiptId, queued.bindingId);

      expect((await store.returnQueuedStartToPreparation(queued))?.run.id).toBe(queued.requestId);
      expect(await store.returnQueuedStartToPreparation(queued)).toBeNull();
      expect(await store.listQueuedResourceStartsForHost('host')).toEqual([]);
      const { receiptId, bindingId } = queued;
      const listed = await store.listPendingStartBindings({ hostId: 'host' });
      expect(listed).toMatchObject([{ receiptId, bindingId }]);
      expect(listed[0]).toHaveProperty('document');
      expect(await store.getStartReceipt(receiptId)).toMatchObject({
        bindings: [],
        damagedBindings: [{ bindingId }],
      });
    });
    test("a retry's receipt names the receipt it retries, the refusal names its retry, and a rejected preparation's typed refusal reads back", async () => {
      const refused = acceptance();
      await store.acceptStartReceipt(refused);
      const identity = {
        receiptId: refused.receipt.id,
        bindingId: binding.bindingId,
        ownerId: 'o',
      };
      expect(await store.claimStartBindingPreparation(identity)).toBe(true);
      const fileSetting = {
        setting: 'policy',
        path: '/p/docs/policy.md',
        origin: 'project',
      } as const;
      expect(
        await store.failStartBindingPreparation({
          ...identity,
          error: 'launch_preparation_failed',
          refusal: 'file_setting_missing',
          fileSetting,
        })
      ).toBe(true);
      expect((await store.getStartReceipt(refused.receipt.id))?.bindings).toMatchObject([
        { status: 'rejected', refusal: { reason: 'file_setting_missing', fileSetting } },
      ]);
      const retry = {
        ...acceptance(),
        receipt: { ...acceptance().receipt, deliveryId: 'retry', retries: refused.receipt.id },
      };
      await store.acceptStartReceipt(retry);
      expect((await store.getStartReceipt(retry.receipt.id))?.retries).toBe(refused.receipt.id);
      expect((await store.getStartReceipt(refused.receipt.id))?.retries).toBeNull();
      // The refused binding is offered through its retry, which nothing has retried yet.
      expect((await store.getStartReceipt(refused.receipt.id))?.bindings).toMatchObject([
        { bindingId: binding.bindingId, retriedBy: retry.receipt.id },
      ]);
      expect((await store.getStartReceipt(retry.receipt.id))?.bindings).toMatchObject([
        { bindingId: binding.bindingId, retriedBy: null },
      ]);
    });
    test("a fire's file is stored with its receipt, and a replay from another file keeps the first", async () => {
      const source = (file: string) => ({ file, fix: `fix ${file}` });
      const fired = acceptance();
      fired.receipt.firedSource = source('/a.json');
      await store.acceptStartReceipt(fired);
      const replay = acceptance();
      replay.receipt.firedSource = source('/b.json');
      expect(await store.acceptStartReceipt(replay)).toEqual({
        receiptId: fired.receipt.id,
        replay: true,
      });
      const other = { ...acceptance(), receipt: { ...acceptance().receipt, deliveryId: null } };
      await store.acceptStartReceipt(other);
      expect((await store.getStartReceipt(fired.receipt.id))?.firedSource).toEqual(
        source('/a.json')
      );
      expect((await store.getStartReceipt(other.receipt.id))?.firedSource).toBeNull();
    });
    test('a forge refusal is stored with the failure and read back on the receipt', async () => {
      const store = harness.store,
        refused = acceptance(),
        failed = { ...acceptance(), receipt: { ...acceptance().receipt, deliveryId: 'other' } };
      const forgeRefusal = {
        pack: 'sdlc',
        failures: [
          {
            remote: 'origin',
            reason: 'unsupported_op',
            message: 'the plugin does not advertise every declared operation',
            unsupported: ['pr.merge'],
            remedy: 'Upgrade the forge plugin.',
          },
          { reason: 'no_forge_path', message: 'no host command' },
        ],
      };
      for (const [input, refusal] of [
        [refused, forgeRefusal],
        [failed, undefined],
      ] as const) {
        await store.acceptStartReceipt(input);
        const identity = {
          receiptId: input.receipt.id,
          bindingId: binding.bindingId,
          ownerId: 'owner',
        };
        expect(await store.claimStartBindingPreparation(identity)).toBe(true);
        expect(
          await store.failStartBindingPreparation({
            ...identity,
            error: 'launch_preparation_failed',
            ...(refusal ? { forgeRefusal: refusal } : {}),
          })
        ).toBe(true);
      }
      expect((await store.getStartReceipt(refused.receipt.id))?.bindings).toMatchObject([
        { status: 'rejected', error: 'launch_preparation_failed', forgeRefusal },
      ]);
      expect((await store.getStartReceipt(failed.receipt.id))?.bindings).toMatchObject([
        { status: 'rejected', error: 'launch_preparation_failed', forgeRefusal: null },
      ]);
    });
    for (const { name, timestamps } of [
      {
        name: 'mixed fractional precision',
        timestamps: ['2026-01-02T00:00:00.500Z', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00.5Z'],
      },
      {
        name: 'submillisecond precision',
        timestamps: [
          '2026-01-02T00:00:00.0002Z',
          '2026-01-02T00:00:00.0001Z',
          '2026-01-02T00:00:00.000200Z',
        ],
      },
      {
        name: 'optional seconds',
        timestamps: [
          '2026-01-02T00:00:00.001Z',
          '2026-01-02T00:00Z',
          '2026-01-02T00:00:00.001000Z',
        ],
      },
      {
        name: 'equal zero fractions',
        timestamps: ['2026-01-02T00:00Z', '2026-01-01T23:59:59.9999Z', '2026-01-02T00:00:00.0000Z'],
      },
    ]) {
      test(`receipt listing orders ${name} by newest instant then ID before limiting`, async () => {
        const receipts = timestamps.map((receivedAt, index) => ({
          id: `00000000-0000-4000-8000-00000000000${String([2, 3, 1][index])}`,
          receivedAt,
        }));
        for (const receipt of receipts) {
          const input = acceptance();
          await store.acceptStartReceipt({
            ...input,
            receipt: { ...input.receipt, ...receipt, deliveryId: receipt.id },
          });
        }
        expect((await store.listStartReceipts()).map(row => row.id)).toEqual([
          receipts[0].id,
          receipts[2].id,
          receipts[1].id,
        ]);
        expect((await store.listStartReceipts(2)).map(row => row.id)).toEqual([
          receipts[0].id,
          receipts[2].id,
        ]);
      });
    }

    test('a listed run names the binding that started it and the cause its receipt records', async () => {
      const fired = acceptance();
      fired.receipt.sourceInstanceId = 'cron-nightly';
      const ended = acceptance();
      ended.receipt.deliveryId = 'ended';
      ended.receipt.sourceActor = { source: RUN_ENDED_SOURCE_ACTOR, id: 'run-before' };
      await store.acceptStartReceipt(fired);
      await store.acceptStartReceipt(ended);
      const started = async (receiptId: string): Promise<string> =>
        (
          await store.createWorkflowRun({
            workflow_name: 'conformance',
            user_message: '',
            metadata: { resource_start: { receiptId, bindingId: binding.bindingId } },
          })
        ).id;
      const byFire = await started(fired.receipt.id);
      const byEnd = await started(ended.receipt.id);
      // A receipt that is gone still leaves the binding the run's metadata names.
      const lost = await started(crypto.randomUUID());
      const byHand = (
        await store.createWorkflowRun({ workflow_name: 'conformance', user_message: 'Fix it' })
      ).id;

      const listed = (await store.listWorkflowRuns()).runs;
      const originOf = (id: string) => listed.find(run => run.id === id)?.start_origin;
      expect(originOf(byFire)).toEqual({
        bindingId: binding.bindingId,
        cause: { kind: 'receipt', receiptId: fired.receipt.id, sourceInstanceId: 'cron-nightly' },
      });
      expect(originOf(byEnd)).toEqual({
        bindingId: binding.bindingId,
        cause: { kind: 'run_ended', runId: 'run-before', sourceInstanceId: 'source' },
      });
      expect(originOf(lost)).toEqual({ bindingId: binding.bindingId, cause: null });
      expect(originOf(byHand)).toBeNull();
    });
  });
}
