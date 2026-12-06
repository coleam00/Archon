/**
 * Conformance for a binding's start limit on the SQL stores, run by the SQLite and
 * PostgreSQL integration tests: admission counts a limited binding's starts per item,
 * refuses the one past the limit with a reason, lets a grant allow one more, and starts the
 * count again when the limit's reset workflow completes on the item. A start refused at its
 * limit, or by preparation before launch, stops its item on the run whose end caused it,
 * unless the limit names an at-limit workflow, which then starts on the item in its place.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { bindingRefusalSchema } from '@archon/workflows/schemas/binding-refusal';
import {
  RUN_ENDED_SOURCE_ACTOR,
  START_LIMIT_SOURCE_ACTOR,
  type ResourceStartBindingIntent,
  type SourceReceiptInput,
} from '@archon/workflows/schemas/resource-start';
import { readItemStopped } from '@archon/workflows/schemas/run-metadata';
import { getDatabaseType, pool } from './connection';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import { attentionQueueSource } from '../operations/attention-queue';
import { ask } from './item-asks.conformance';
import { checks, HEAD } from './item-waits.conformance';
import { listStoredRefusedStarts } from './refused-starts';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
  type WorkflowStoreHarness,
} from '@archon/workflows/store-conformance';

const LIMIT = { name: 'check', starts: 3, resetOn: 'plan' };

type Harness = WorkflowStoreHarness;
type LimitFields = Pick<
  ResourceStartBindingIntent,
  'limit' | 'grants' | 'eventInputs' | 'checkoutFrom' | 'checkoutPr'
> & { inputs?: Record<string, string> };

/**
 * Starts on items through the real receipt, preparation and admission path. Nothing here
 * edits a timestamp: these run within one second, so on SQLite a start and the reset after
 * it share a timestamp, and the count must still order them. The item-end conformance
 * uses them too.
 */
export function starts(harness: Harness) {
  const { store } = harness;
  const { launch } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
  const claimed = async (
    itemKey: string | undefined,
    fields: LimitFields,
    sourceActor: SourceReceiptInput['sourceActor']
  ) => {
    const identity = { receiptId: randomUUID(), bindingId: 'binding', ownerId: 'owner' };
    await store.acceptStartReceipt({
      receipt: {
        id: identity.receiptId,
        sourceInstanceId: 'source',
        deliveryId: null,
        contentDigest: identity.receiptId,
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor,
        ...(itemKey === undefined ? {} : { itemKey }),
      },
      outcome: 'matched',
      bindings: [
        {
          bindingId: identity.bindingId,
          bindingRevision: null,
          hostId: 'host',
          runAsUserId: 'operator',
          resource: 'resource',
          overlap: 'queue',
          launch: {
            cwd: '/c',
            workflowName: 'w',
            inputs: fields.inputs ?? {},
            isolation: { kind: 'in-place' },
          },
          ...(fields.limit ? { limit: fields.limit } : {}),
          ...(fields.grants ? { grants: fields.grants } : {}),
          ...(fields.eventInputs ? { eventInputs: fields.eventInputs } : {}),
          ...(fields.checkoutFrom ? { checkoutFrom: fields.checkoutFrom } : {}),
          ...(fields.checkoutPr ? { checkoutPr: fields.checkoutPr } : {}),
        },
      ],
    });
    await store.claimStartBindingPreparation(identity);
    return identity;
  };
  const start = async (
    itemKey: string | undefined,
    fields: LimitFields,
    sourceActor: SourceReceiptInput['sourceActor'] = null
  ) => {
    const identity = await claimed(itemKey, fields, sourceActor);
    const result = await store.completeStartBindingPreparation({ ...identity, launch: launch() });
    return { result, receiptId: identity.receiptId };
  };
  const finish = async (runId: string) => {
    await store.claimPendingWorkflowRun(runId);
    await store.completeWorkflowRun(runId, { duration_ms: 1 });
  };
  // Each started run ends before the next start, so none waits behind it.
  const admitted = async (itemKey: string, fields: LimitFields = { limit: LIMIT }) => {
    const { result } = await start(itemKey, fields);
    if (result?.status !== 'admitted') throw new Error(`Expected admitted, got ${result?.status}`);
    await finish(result.runId);
    return result.runId;
  };
  /** A run of `plan` completed on the item: the reset `LIMIT` names. */
  const plan = async (itemKey: string) => {
    const run = await store.createWorkflowRun({
      workflow_name: 'plan',
      user_message: '',
      codebase_id: CONFORMANCE_CODEBASE_ID,
      item_key: itemKey,
    });
    await finish(run.id);
    return { runId: run.id, itemId: run.item_id ?? '' };
  };
  const standing = async (itemId: string) => (await store.readItemStartLimits(itemId)).limits[0];
  return { claimed, start, finish, admitted, plan, standing };
}

export function describeSqlStartLimitConformance(makeHarness: () => Promise<Harness>): void {
  test('a start whose run ended before it was claimed does not count; one that ran does', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { start, standing } = starts(harness);
      const once = { limit: { name: 'once', starts: 1 } };
      const admit = async () => {
        const { result } = await start('u', once);
        if (result?.status !== 'admitted')
          throw new Error(`Expected admitted, got ${result?.status}`);
        return result.runId;
      };
      // Abandoned while pending, as after an executor died before its claim: nothing ran.
      const unstarted = await admit();
      await store.cancelWorkflowRun(unstarted);
      const itemId = (await store.getWorkflowRun(unstarted))?.item_id ?? '';
      expect(await standing(itemId)).toMatchObject({ used: 0, left: 1 });
      // Failed at launch, before any claim: nothing ran either.
      const launchFailed = await admit();
      await store.failWorkflowRun(launchFailed, 'the launch failed');
      expect(await standing(itemId)).toMatchObject({ used: 0, left: 1 });
      // Claimed, then cancelled: it ran, so it counts.
      const ran = await admit();
      await store.claimPendingWorkflowRun(ran);
      await store.cancelWorkflowRun(ran);
      expect(await standing(itemId)).toMatchObject({ used: 1, left: 0 });
      expect((await start('u', once)).result).toMatchObject({ status: 'refused' });
    } finally {
      await harness.close();
    }
  });

  test('a limited binding starts its stage three times on an item, then only after a grant or a reset', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { start, admitted, plan, standing } = starts(harness);
      const itemId = async (key: string) =>
        (
          await store.createWorkflowRun({
            workflow_name: 'other',
            user_message: '',
            codebase_id: CONFORMANCE_CODEBASE_ID,
            item_key: key,
          })
        ).item_id ?? '';

      const rounds = [await admitted('a'), await admitted('a'), await admitted('a')];
      const fourth = await start('a', { limit: LIMIT });
      expect(fourth.result).toEqual({
        status: 'refused',
        reason: expect.stringContaining(
          "Start limit 'check' reached on item 'a': 3 of 3 starts used"
        ),
      });
      const refused = (await store.getStartReceipt(fourth.receiptId))?.bindings[0];
      expect(refused).toMatchObject({ status: 'rejected', requestStatus: null });
      expect(refused?.error).toContain('grants');
      expect(refused?.intent?.limit).toEqual(LIMIT);

      // The count is per item: another item starts.
      await admitted('b');

      const a = await itemId('a');
      const read = await store.readItemStartLimits(a);
      expect(read.limits).toEqual([
        { name: 'check', starts: 3, resetOn: 'plan', since: null, granted: 0, used: 3, left: 0 },
      ]);
      expect(Object.keys(read.countedUnder).sort()).toEqual([...rounds].sort());

      // An operator's answer starts a granting binding: one more start, then the limit again.
      await admitted('a', { grants: 'check' });
      await admitted('a');
      expect((await start('a', { limit: LIMIT })).result?.status).toBe('refused');
      expect(await standing(a)).toMatchObject({ granted: 1, used: 4, left: 0 });
      expect(await standing(await itemId('b'))).toMatchObject({ granted: 0, used: 1, left: 2 });

      // The reset workflow completing on the item starts the count again, grants included,
      // and cleaning that run up before any later start does not bring the rounds back.
      const reset = await plan('a');
      const since = (await standing(a))?.since;
      expect(since).not.toBeNull();
      const { deleteWorkflowRun } = await import('./workflow-run-writes');
      await deleteWorkflowRun(reset.runId);
      expect(await standing(a)).toMatchObject({ since, granted: 0, used: 0, left: 3 });
      await admitted('a');
      expect(await standing(a)).toMatchObject({ used: 1, left: 2 });

      // The count is per item, so a limited start on no item is refused, not let through.
      expect((await start(undefined, { limit: LIMIT })).result).toEqual({
        status: 'refused',
        reason: expect.stringContaining('names no item'),
      });
    } finally {
      await harness.close();
    }
  });

  test('a start refused at its limit records the stop on the run whose end caused it', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { start, admitted } = starts(harness);
      const limit = { name: 'check', starts: 1 };
      const ended = await admitted('s', { limit });
      const refused = await start('s', { limit }, { source: RUN_ENDED_SOURCE_ACTOR, id: ended });
      expect(refused.result?.status).toBe('refused');
      const run = await store.getWorkflowRun(ended);
      expect(readItemStopped(run?.metadata ?? {})).toEqual({
        summary: null,
        limit: { ...limit, granted: 0, used: 1, bindingId: 'binding', workflow: 'w' },
      });
    } finally {
      await harness.close();
    }
  });

  for (const left of ['ask', 'wait'] as const)
    test(`a start refused at its limit while its causing run has an open ${left} shows once the ${left} closes`, async () => {
      const harness = await makeHarness();
      try {
        const { store } = harness;
        const { start } = starts(harness);
        const limit = { name: 'check', starts: 1 };
        const first = await start('s', { limit });
        if (first.result?.status !== 'admitted') throw new Error('Expected admitted');
        const ended = first.result.runId;
        await store.claimPendingWorkflowRun(ended);
        await store.completeWorkflowRun(
          ended,
          { duration_ms: 1 },
          undefined,
          left === 'ask' ? { asks: [ask('Keep the flag?')] } : { waits: [checks(HEAD)] }
        );
        const refused = await start('s', { limit }, { source: RUN_ENDED_SOURCE_ACTOR, id: ended });
        expect(refused.result?.status).toBe('refused');
        const stopped = { ...limit, granted: 0, used: 1, bindingId: 'binding', workflow: 'w' };
        // Recorded at once, whatever the run left open.
        const run = await store.getWorkflowRun(ended);
        expect(readItemStopped(run?.metadata ?? {})?.limit).toEqual(stopped);
        const source = attentionQueueSource(store, {
          findLatestByCodebaseAndWorkingPath: async () => null,
        });
        const stops = async () =>
          (await listAttentionQueue(source)).filter(
            item => 'kind' in item && item.kind === 'stopped'
          );
        // The open ask or wait is what the item waits on; a limit alone names no refused
        // start, so the stop waits for it.
        expect(await stops()).toEqual([]);

        if (left === 'ask') {
          const [open] = await store.listOpenItemAsks();
          if (open === undefined || !('id' in open)) throw new Error('Expected an open ask');
          await store.withdrawItemAsk({ askId: open.id, via: 'cli', by: null, fromRun: null });
        } else {
          expect(await store.withdrawItemWaits(ended)).toMatchObject({ kind: 'withdrawn' });
        }
        // Nothing started on the item since, so attention lists the stop with its limit.
        expect(await stops()).toEqual([
          expect.objectContaining({
            stoppedIn: expect.objectContaining({ runId: ended }),
            limit: stopped,
          }),
        ]);
      } finally {
        await harness.close();
      }
    });

  test('a start refused at a limit that names an at-limit workflow requests it on the item once, uncounted', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { start, admitted, standing } = starts(harness);
      const limit = { name: 'check', starts: 2, atLimit: 'escalate' };
      const fields: LimitFields = {
        limit,
        inputs: { mode: 'strict' },
        eventInputs: { round: 'three' },
        checkoutFrom: { runId: 'ended-run', branch: 'work', commit: 'a'.repeat(40) },
      };
      await admitted('x', { limit });
      const ended = await admitted('x', { limit });
      const refused = await start('x', fields, { source: RUN_ENDED_SOURCE_ACTOR, id: ended });

      expect(refused.result).toEqual({
        status: 'refused',
        reason: expect.stringContaining("'escalate' was requested on the item in its place"),
        atLimitReceiptId: expect.any(String),
      });
      if (refused.result?.status !== 'refused' || refused.result.atLimitReceiptId === undefined)
        throw new Error('Expected a refusal that requested the at-limit workflow');
      const followUpId = refused.result.atLimitReceiptId;
      const stop = {
        name: 'check',
        starts: 2,
        granted: 0,
        used: 2,
        bindingId: 'binding',
        workflow: 'w',
      };
      const refusal = await pool.query<{ refusal: unknown }>(
        'SELECT refusal FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1',
        [refused.receiptId]
      );
      const stored = refusal.rows[0]?.refusal;
      expect(
        bindingRefusalSchema.parse(typeof stored === 'string' ? JSON.parse(stored) : stored)
      ).toEqual({
        reason: 'start_limit',
        limit: stop,
        atLimit: { receiptId: followUpId, workflow: 'escalate' },
      });
      // The receipt read links the refused start to the start it requested, and carries the
      // typed refusal that `trigger list` and `trigger inspect` print.
      const inspected = (await store.getStartReceipt(refused.receiptId))?.bindings[0];
      expect(inspected?.refusal).toEqual({
        reason: 'start_limit',
        limit: stop,
        atLimit: { receiptId: followUpId, workflow: 'escalate' },
      });

      // Written in the refusing transaction: one pending start of the at-limit workflow on
      // the item, with the refused start's inputs and hand-off, counted under no limit.
      const followUp = await store.getStartReceipt(followUpId);
      expect(followUp?.sourceActor).toEqual({
        source: START_LIMIT_SOURCE_ACTOR,
        id: refused.receiptId,
        display: 'check',
      });
      expect(followUp?.bindings).toHaveLength(1);
      expect(followUp?.bindings[0]).toMatchObject({ status: 'pending' });
      const intent = followUp?.bindings[0]?.intent;
      expect(intent?.launch.workflowName).toBe('escalate');
      expect(intent?.launch.inputs).toEqual({ mode: 'strict' });
      expect(intent?.eventInputs).toEqual({ round: 'three' });
      expect(intent?.checkoutFrom).toEqual(fields.checkoutFrom);
      expect(intent?.itemKey).toBe('x');
      expect(intent?.limit).toBeUndefined();
      expect(intent?.grants).toBeUndefined();

      // The refused start stops the item and names the limit, as any refusal at a limit does.
      const run = await store.getWorkflowRun(ended);
      expect(readItemStopped(run?.metadata ?? {})).toEqual({ summary: null, limit: stop });

      // Admitting the follow-up leaves the count where the refusal left it.
      const identity = { receiptId: followUpId, bindingId: 'binding', ownerId: 'owner' };
      await store.claimStartBindingPreparation(identity);
      const admittedFollowUp = await store.completeStartBindingPreparation({
        ...identity,
        launch: resourceStartFixtures(
          CONFORMANCE_CODEBASE_ID,
          CONFORMANCE_CONVERSATION_ID
        ).launch(),
      });
      expect(admittedFollowUp?.status).toBe('admitted');
      expect(await standing(run?.item_id ?? '')).toMatchObject({ used: 2, left: 0 });
    } finally {
      await harness.close();
    }
  });

  test('an at-limit start keeps the pull request a pr-head binding starts on', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { start, admitted } = starts(harness);
      const limit = { name: 'check', starts: 1, atLimit: 'escalate' };
      const checkoutPr = { repo: { host: 'github.com', path: 'acme/widgets' }, number: 7 };
      await admitted('p', { limit });
      const refused = await start('p', { limit, checkoutPr });
      if (refused.result?.status !== 'refused' || refused.result.atLimitReceiptId === undefined)
        throw new Error('Expected a refusal that requested the at-limit workflow');
      const followUp = await store.getStartReceipt(refused.result.atLimitReceiptId);
      expect(followUp?.bindings[0]?.intent?.checkoutPr).toEqual(checkoutPr);
    } finally {
      await harness.close();
    }
  });

  test('an at-limit start refused before launch adds its refusal to the stop that names the limit', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { start, admitted } = starts(harness);
      const limit = { name: 'check', starts: 1, atLimit: 'escalate' };
      const ended = await admitted('y', { limit });
      const refused = await start('y', { limit }, { source: RUN_ENDED_SOURCE_ACTOR, id: ended });
      if (refused.result?.status !== 'refused' || refused.result.atLimitReceiptId === undefined)
        throw new Error('Expected a refusal that requested the at-limit workflow');
      const identity = {
        receiptId: refused.result.atLimitReceiptId,
        bindingId: 'binding',
        ownerId: 'owner',
      };
      await store.claimStartBindingPreparation(identity);
      await store.failStartBindingPreparation({
        ...identity,
        retryable: false,
        error: 'launch_preparation_failed',
        refusal: 'launch_preparation_failed',
      });
      const stop = readItemStopped((await store.getWorkflowRun(ended))?.metadata ?? {});
      expect(stop?.limit).toMatchObject({ name: 'check', used: 1 });
      expect(stop?.refused).toEqual([
        expect.objectContaining({ receiptId: identity.receiptId, workflow: 'escalate' }),
      ]);
    } finally {
      await harness.close();
    }
  });

  test('a linked start refused at its limit, and its failed at-limit start, show on the item it was for', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { start, admitted } = starts(harness);
      const limit = { name: 'check', starts: 1, atLimit: 'escalate' };
      // A run that ended on `source` causes starts on `target`, as a linked binding does.
      const ended = await admitted('source', {});
      const cause = { source: RUN_ENDED_SOURCE_ACTOR, id: ended };
      await admitted('target', { limit });
      const refused = await start('target', { limit }, cause);
      if (refused.result?.status !== 'refused' || refused.result.atLimitReceiptId === undefined)
        throw new Error('Expected a refusal that requested the at-limit workflow');
      const identity = {
        receiptId: refused.result.atLimitReceiptId,
        bindingId: 'binding',
        ownerId: 'owner',
      };
      await store.claimStartBindingPreparation(identity);
      await store.failStartBindingPreparation({
        ...identity,
        retryable: false,
        error: 'launch_preparation_failed',
        refusal: 'launch_preparation_failed',
      });

      // The source run's own item reached no limit: nothing of this is on its stop.
      expect(readItemStopped((await store.getWorkflowRun(ended))?.metadata ?? {})).toBeUndefined();
      const listed = (await listStoredRefusedStarts()).filter(entry => entry.itemKey === 'target');
      expect(listed.map(entry => [entry.receiptId, entry.refusal])).toEqual([
        [
          refused.receiptId,
          expect.objectContaining({
            reason: 'start_limit',
            limit: expect.objectContaining({ name: 'check' }),
            atLimit: { receiptId: identity.receiptId, workflow: 'escalate' },
          }),
        ],
        [identity.receiptId, { reason: 'launch_preparation_failed' }],
      ]);
      // A limit counts on the item it was for, so no run on another item caused these there.
      expect(listed.map(entry => entry.causedBy)).toEqual([null, null]);
    } finally {
      await harness.close();
    }
  });

  test('a refusal at a limit whose rejection cannot be written requests no at-limit start', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { claimed, admitted } = starts(harness);
      const limit = { name: 'check', starts: 1, atLimit: 'escalate' };
      await admitted('z', { limit });
      const identity = await claimed('z', { limit }, null);
      // The rejection is the last write of the refusing transaction; failing it must undo
      // the at-limit start written before it.
      await pool.query(
        getDatabaseType() === 'postgresql'
          ? `CREATE FUNCTION refuse_rejection() RETURNS trigger AS $$
               BEGIN RAISE EXCEPTION 'rejection refused'; END; $$ LANGUAGE plpgsql;
             CREATE TRIGGER refuse_rejection BEFORE UPDATE ON remote_agent_start_receipt_bindings
               FOR EACH ROW WHEN (NEW.preparation_status = 'rejected') EXECUTE FUNCTION refuse_rejection()`
          : `CREATE TRIGGER refuse_rejection BEFORE UPDATE ON remote_agent_start_receipt_bindings
               WHEN NEW.preparation_status = 'rejected' BEGIN SELECT RAISE(ABORT, 'rejection refused'); END`
      );
      await expect(
        store.completeStartBindingPreparation({
          ...identity,
          launch: resourceStartFixtures(
            CONFORMANCE_CODEBASE_ID,
            CONFORMANCE_CONVERSATION_ID
          ).launch(),
        })
      ).rejects.toThrow();
      const followUps = await pool.query(
        'SELECT 1 FROM remote_agent_start_receipts WHERE delivery_id = $1',
        [`at-limit:${identity.receiptId}:binding`]
      );
      expect(followUps.rows).toEqual([]);
      expect((await store.getStartReceipt(identity.receiptId))?.bindings[0]?.status).toBe(
        'preparing'
      );
    } finally {
      await harness.close();
    }
  });

  test('a start refused before launch records the stop on the run whose end caused it', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { claimed, admitted } = starts(harness);
      const ended = await admitted('s', {});
      const identity = await claimed('s', {}, { source: RUN_ENDED_SOURCE_ACTOR, id: ended });
      const failed = await store.failStartBindingPreparation({
        ...identity,
        retryable: false,
        error: 'launch_preparation_failed',
        refusal: 'no_default_provider',
      });
      expect(failed).toBe(true);
      const run = await store.getWorkflowRun(ended);
      expect(readItemStopped(run?.metadata ?? {})).toEqual({
        summary: null,
        refused: [
          {
            receiptId: identity.receiptId,
            bindingId: 'binding',
            workflow: 'w',
            reason: 'no_default_provider',
            refusedAt: expect.any(String),
          },
        ],
      });
      // Refused for good: no host prepares it again by itself.
      const pending = await store.listPendingStartBindings({
        hostId: 'host',
        receiptIds: [identity.receiptId],
      });
      expect(pending).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('every start one run end caused and that was refused stays on its stop', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { claimed, start, admitted } = starts(harness);
      const limit = { name: 'check', starts: 1 };
      const ended = await admitted('s', { limit });
      const source = { source: RUN_ENDED_SOURCE_ACTOR, id: ended };
      const refuse = async () => {
        const identity = await claimed('s', {}, source);
        await store.failStartBindingPreparation({
          ...identity,
          retryable: false,
          error: 'launch_preparation_failed',
          refusal: 'no_default_provider',
        });
        return identity.receiptId;
      };
      const first = await refuse();
      expect((await start('s', { limit }, source)).result?.status).toBe('refused');
      const second = await refuse();
      const stop = readItemStopped((await store.getWorkflowRun(ended))?.metadata ?? {});
      expect(stop?.limit).toMatchObject({ name: 'check', used: 1 });
      expect(stop?.refused?.map(refusal => refusal.receiptId)).toEqual([first, second]);
    } finally {
      await harness.close();
    }
  });

  test('a refusal whose stop cannot be written is not recorded either', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { claimed, admitted } = starts(harness);
      const ended = await admitted('s', {});
      const identity = await claimed('s', {}, { source: RUN_ENDED_SOURCE_ACTOR, id: ended });
      // The stop reads the receipt's cause; one that does not parse fails the stop's write.
      await pool.query(
        "UPDATE remote_agent_start_receipts SET source_actor = 'not json{' WHERE id = $1",
        [identity.receiptId]
      );
      await expect(
        store.failStartBindingPreparation({
          ...identity,
          retryable: false,
          error: 'launch_preparation_failed',
          refusal: 'no_default_provider',
        })
      ).rejects.toThrow();
      const binding = await pool.query<{ status: string }>(
        'SELECT preparation_status AS status FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1',
        [identity.receiptId]
      );
      expect(binding.rows).toEqual([{ status: 'preparing' }]);
    } finally {
      await harness.close();
    }
  });

  test('a start that waited in the queue across a reset counts in the new count', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { start, finish, admitted, plan, standing } = starts(harness);
      // The first start holds the resource, so the second waits behind it.
      const first = (await start('r', { limit: LIMIT })).result;
      const waiting = (await start('r', { limit: LIMIT })).result;
      if (first?.status !== 'admitted' || waiting?.status !== 'queued')
        throw new Error('Expected one admitted start and one queued');
      const { itemId } = await plan('r');
      // Only the waiting start is in the new count: it is promised, and it runs after the reset.
      expect(await standing(itemId)).toMatchObject({ used: 1, left: 2 });
      await finish(first.runId);
      const drained = await store.drainResourceStarts({ resource: 'resource', hostId: 'host' });
      expect(drained).toEqual([expect.objectContaining({ status: 'admitted' })]);
      expect(await standing(itemId)).toMatchObject({ used: 1, left: 2 });
      await finish(waiting.requestId);
      await admitted('r');
      await admitted('r');
      expect((await start('r', { limit: LIMIT })).result?.status).toBe('refused');
    } finally {
      await harness.close();
    }
  });

  test('a reset right after a start leaves the full allowance, and a grant before it is spent', async () => {
    const harness = await makeHarness();
    try {
      const { start, admitted, plan, standing } = starts(harness);
      // A start, then a grant, then the reset, with no time passing between them.
      await admitted('s');
      await admitted('s', { grants: 'check' });
      const { itemId } = await plan('s');
      expect(await standing(itemId)).toMatchObject({ granted: 0, used: 0, left: 3 });
      await admitted('s');
      await admitted('s');
      await admitted('s');
      expect((await start('s', { limit: LIMIT })).result?.status).toBe('refused');
    } finally {
      await harness.close();
    }
  });

  test("a grant made before the limited binding's first start on the item counts", async () => {
    const harness = await makeHarness();
    try {
      const { admitted, plan, standing } = starts(harness);
      const { itemId } = await plan('g');
      await admitted('g', { grants: 'check' });
      await admitted('g');
      expect(await standing(itemId)).toMatchObject({ granted: 1, used: 1, left: 3 });
    } finally {
      await harness.close();
    }
  });

  test('a queued start holds its place in the count until it is withdrawn', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { start } = starts(harness);
      const limit = { name: 'check', starts: 2 };
      expect((await start('q', { limit })).result?.status).toBe('admitted');
      const waiting = (await start('q', { limit })).result;
      if (waiting?.status !== 'queued') throw new Error('Expected the second start to queue');
      expect((await start('q', { limit })).result?.status).toBe('refused');
      await store.withdrawQueuedResourceStart(waiting.requestId);
      expect((await start('q', { limit })).result?.status).toBe('queued');
    } finally {
      await harness.close();
    }
  });
}
