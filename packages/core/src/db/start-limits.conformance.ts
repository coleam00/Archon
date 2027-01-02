/**
 * Conformance for a binding's start limit on the SQL stores, run by the SQLite and
 * PostgreSQL integration tests: admission counts a limited binding's starts per item,
 * refuses the one past the limit with a reason, lets a grant allow one more, and starts the
 * count again when the limit's reset workflow completes on the item. A start refused at its
 * limit, or by preparation before launch, stops its item on the run whose end caused it;
 * when that run observes its item it has no stop, so the refusal is listed on its own on the
 * item (`refusalStopRun`).
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  CLAIMABLE_START_BINDING_STATUSES,
  OWED_START_BINDING_STATUSES,
  RUN_ENDED_SOURCE_ACTOR,
  startBindingPreparationStatusSchema,
  type ResourceStartBindingIntent,
  type SourceReceiptAcceptance,
  type SourceReceiptInput,
} from '@archon/workflows/schemas/resource-start';
import { StartGrantRefusedError, type StartGrant } from '@archon/workflows/schemas/start-grant';
import { readItemStopped } from '@archon/workflows/schemas/run-metadata';
import { observesItemMetadata } from '@archon/workflows/schemas/item-role';
import { pool } from './connection';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import { splitAttentionRead } from '@archon/workflows/schemas/attention-degraded';
import { attentionQueueSource } from '../operations/attention-queue';
import { ask, deleteByAge, itemDeps, type Harness } from './item-asks.conformance';
import { createOnItem } from './item-stops.conformance';
import { checks, HEAD } from './item-waits.conformance';
import { dropAnsweredRefusal } from './item-stops';
import { runEndStageOwed } from './item-tracker';
import { listStoredRefusedStarts } from './refused-starts';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
} from '@archon/workflows/store-conformance';

const LIMIT = { name: 'check', starts: 3, resetOn: 'plan' };

type LimitFields = Pick<
  ResourceStartBindingIntent,
  'limit' | 'grants' | 'eventInputs' | 'checkoutFrom' | 'checkoutPr'
> & { inputs?: Record<string, string>; cwd?: string };

/**
 * Starts on items through the real receipt, preparation and admission path. Nothing here
 * edits a timestamp: these run within one second, so on SQLite a start and the reset after
 * it share a timestamp, and the count must still order them. The item-end conformance
 * uses them too.
 */
export function starts(harness: Harness) {
  const { store } = harness;
  const { launch } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
  /**
   * A receipt of one start of `w` on `itemKey`, claimed for preparation. With `retry`, it
   * retries refusal `retry.refused` as `archon start retry` would, granted when `retry.grant`.
   */
  const claimed = async (
    itemKey: string | undefined,
    fields: LimitFields,
    sourceActor: SourceReceiptInput['sourceActor'],
    retry?: { refused: string; grant?: StartGrant }
  ) => {
    const identity = { receiptId: randomUUID(), bindingId: 'binding', ownerId: 'owner' };
    const accept = (acceptance: SourceReceiptAcceptance) =>
      retry?.grant === undefined
        ? store.acceptStartReceipt(acceptance)
        : store.acceptGrantedRetry(acceptance, retry.grant);
    await accept({
      receipt: {
        id: identity.receiptId,
        sourceInstanceId: 'source',
        deliveryId: retry === undefined ? null : `${retry.refused}:binding`,
        // A retry's digest is its refusal's, as `retryReceipt`'s, so a second one replays.
        contentDigest: retry?.refused ?? identity.receiptId,
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor,
        // With no actor it is a fire by hand, which stores the file it read.
        ...(sourceActor === null ? { firedSource: { file: '/binding.json', fix: 'fix' } } : {}),
        ...(itemKey === undefined ? {} : { itemKey }),
        ...(retry === undefined ? {} : { retries: retry.refused }),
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
            cwd: fields.cwd ?? '/c',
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
    sourceActor: SourceReceiptInput['sourceActor'] = null,
    retry?: { refused: string; grant?: StartGrant }
  ) => {
    const identity = await claimed(itemKey, fields, sourceActor, retry);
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
  return { claimed, launch, start, finish, admitted, plan, standing };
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
      await deleteByAge(harness, reset.runId);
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
        // The receipt it names is the one `archon start retry` takes.
        limit: {
          ...limit,
          granted: 0,
          used: 1,
          bindingId: 'binding',
          workflow: 'w',
          startId: expect.any(String),
          receiptId: refused.receiptId,
        },
      });
    } finally {
      await harness.close();
    }
  });

  test('a granted retry takes its limit off the stop; one refused again records its own', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { claimed, launch, start, admitted } = starts(harness);
      const limit = { name: 'check', starts: 1 };
      const ended = await admitted('gs', { limit });
      // The retry carries its refusal's source actor, as `archon start retry` writes it.
      const cause = { source: RUN_ENDED_SOURCE_ACTOR, id: ended };
      const refused = await start('gs', { limit }, cause);
      expect(refused.result?.status).toBe('refused');
      const run = await store.getWorkflowRun(ended);
      const stopped = async () =>
        readItemStopped((await store.getWorkflowRun(ended))?.metadata ?? {});
      const grant: StartGrant = {
        itemId: run?.item_id ?? '',
        limitName: 'check',
        act: { via: 'cli', by: { declared: 'maintainer' }, byProof: 'declared', fromRun: null },
      };

      // A run of the workflow starts on the item before the retry is admitted, so its grant is not
      // used: the retry is refused again, and the stop names that refusal, never none.
      const held = await claimed('gs', { limit }, cause, { refused: refused.receiptId, grant });
      const live = await store.createWorkflowRun({
        workflow_name: 'w',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        item_key: 'gs',
        metadata: observesItemMetadata({ observes: true }),
      });
      expect(
        (await store.completeStartBindingPreparation({ ...held, launch: launch() }))?.status
      ).toBe('refused');
      expect((await stopped())?.limit?.receiptId).toBe(held.receiptId);
      await store.cancelWorkflowRun(live.id);
      // A retry of another binding of that receipt is not its retry.
      const query = harness.db.query.bind(harness.db);
      await dropAnsweredRefusal(query, { receiptId: held.receiptId, bindingId: 'other' });
      expect((await stopped())?.limit?.receiptId).toBe(held.receiptId);

      const granted = await start('gs', { limit }, cause, { refused: held.receiptId, grant });
      expect(granted.result?.status).toBe('admitted');
      expect(await stopped()).toEqual({ summary: null });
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
        const stopped = {
          ...limit,
          granted: 0,
          used: 1,
          bindingId: 'binding',
          workflow: 'w',
          startId: expect.any(String),
          receiptId: refused.receiptId,
        };
        // Recorded at once, whatever the run left open.
        const run = await store.getWorkflowRun(ended);
        expect(readItemStopped(run?.metadata ?? {})?.limit).toEqual(stopped);
        const source = attentionQueueSource(store, {
          findLatestByCodebaseAndWorkingPath: async () => null,
          listActive: async () => [],
        });
        const stops = async () =>
          (await listAttentionQueue(source)).filter(
            item => 'kind' in item && item.kind === 'stopped'
          );
        // The open ask or wait is what the item waits on, so the stop waits for it, as every
        // stop does.
        expect(await stops()).toEqual([]);

        if (left === 'ask') {
          const [open] = await store.listOpenItemAsks();
          if (open === undefined || !('id' in open)) throw new Error('Expected an open ask');
          await store.withdrawItemAsk({
            askId: open.id,
            via: 'cli',
            by: null,
            byProof: null,
            fromRun: null,
          });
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

  test('a linked start refused at its limit shows on the item it was for', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { start, admitted } = starts(harness);
      const limit = { name: 'check', starts: 1 };
      // A run that ended on `source` causes starts on `target`, as a linked binding does.
      const ended = await admitted('source', {});
      const cause = { source: RUN_ENDED_SOURCE_ACTOR, id: ended };
      await admitted('target', { limit });
      const refused = await start('target', { limit }, cause);
      expect(refused.result?.status).toBe('refused');

      // The source run's own item reached no limit: nothing of this is on its stop.
      expect(readItemStopped((await store.getWorkflowRun(ended))?.metadata ?? {})).toBeUndefined();
      const listed = (await listStoredRefusedStarts()).filter(entry => entry.itemKey === 'target');
      expect(listed.map(entry => [entry.receiptId, entry.refusal])).toEqual([
        [
          refused.receiptId,
          expect.objectContaining({
            reason: 'start_limit',
            limit: expect.objectContaining({ name: 'check' }),
          }),
        ],
      ]);
      // A limit counts on the item it was for, so no run on another item caused it there.
      expect(listed.map(entry => entry.causedBy)).toEqual([null]);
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
        error: 'launch_preparation_failed',
        refusal: 'no_default_provider',
      });
      expect(failed).toBe(true);
      const run = await store.getWorkflowRun(ended);
      expect(readItemStopped(run?.metadata ?? {})).toEqual({
        summary: null,
        refused: [
          {
            startId: expect.any(String),
            receiptId: identity.receiptId,
            bindingId: 'binding',
            workflow: 'w',
            reason: 'no_default_provider',
            refusedAt: expect.any(String),
            retryable: true,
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

  test("a start an observing run's end caused and that was refused is listed on its item until a run of its workflow starts there", async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { claimed, start, admitted, finish } = starts(harness);
      const limit = { name: 'check', starts: 1 };
      const entriesOn = async (key: string) =>
        splitAttentionRead(await listAttentionQueue(itemDeps(harness).queue)).values.filter(
          entry => entry.item?.key === key
        );
      // A run of `watch`, which observes the item, ends on it and causes a start there.
      const observerOn = async (key: string) => {
        const observer = await createOnItem(harness, 'watch', key, true);
        await finish(observer);
        return { observer, cause: { source: RUN_ENDED_SOURCE_ACTOR, id: observer } };
      };
      const refusals = {
        // The item's one start is used by a step, so the observer's start is refused at it.
        'obs-limit': async (key: string) => {
          await admitted(key, { limit });
          const { observer, cause } = await observerOn(key);
          const refused = await start(key, { limit }, cause);
          expect(refused.result?.status).toBe('refused');
          return { observer, receiptId: refused.receiptId };
        },
        'obs-prep': async (key: string) => {
          const { observer, cause } = await observerOn(key);
          const identity = await claimed(key, {}, cause);
          await store.failStartBindingPreparation({
            ...identity,
            error: 'launch_preparation_failed',
            refusal: 'no_default_provider',
          });
          return { observer, receiptId: identity.receiptId };
        },
      };
      for (const [key, refuse] of Object.entries(refusals)) {
        const { observer, receiptId } = await refuse(key);
        // An observing run is never listed as stopped, so its stop records nothing.
        expect(
          readItemStopped((await store.getWorkflowRun(observer))?.metadata ?? {})
        ).toBeUndefined();
        const entries = await entriesOn(key);
        expect(entries).toContainEqual(
          expect.objectContaining({
            kind: 'refused_start',
            start: expect.objectContaining({
              receiptId,
              causedBy: { runId: observer, workflow: 'watch' },
            }),
          })
        );
        expect(
          entries.filter(entry => entry.kind === 'stopped' && entry.stoppedIn.runId === observer)
        ).toEqual([]);

        await finish(await createOnItem(harness, 'w', key));
        expect(
          (await entriesOn(key)).filter(
            entry => entry.kind === 'refused_start' && entry.start.receiptId === receiptId
          )
        ).toEqual([]);
      }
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

  test("an operator's grant lets its retry past a used limit once, while the refusal it retries still stands", async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { claimed, launch, start, finish, standing } = starts(harness);
      const once = { limit: { name: 'once', starts: 1 } };
      const first = (await start('gr', once)).result;
      if (first?.status !== 'admitted') throw new Error('Expected the first start admitted');
      await finish(first.runId);
      const itemId = (await store.getWorkflowRun(first.runId))?.item_id ?? '';
      const refusal = await start('gr', once);
      expect(refusal.result?.status).toBe('refused');
      const grant: StartGrant = {
        itemId,
        limitName: 'once',
        act: { via: 'cli', by: { declared: 'maintainer' }, byProof: 'declared', fromRun: null },
      };
      const grantRow = async () =>
        (
          await harness.db.query<{ request_id: string | null; by_declared: string | null }>(
            'SELECT request_id, by_declared FROM remote_agent_start_grants WHERE refusal_receipt_id = $1',
            [refusal.receiptId]
          )
        ).rows;

      // A run of its own workflow starts on the item before the retry is admitted: it stands in for
      // the refused start, so admission does not use the grant.
      const held = await claimed('gr', once, null, { refused: refusal.receiptId, grant });
      const live = await store.createWorkflowRun({
        workflow_name: 'w',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        item_key: 'gr',
        metadata: observesItemMetadata({ observes: true }),
      });
      expect(
        await store.completeStartBindingPreparation({ ...held, launch: launch() })
      ).toMatchObject({
        status: 'refused',
        reason: expect.stringContaining('Its grant was not used'),
      });
      expect(await grantRow()).toEqual([{ request_id: null, by_declared: 'maintainer' }]);
      await store.cancelWorkflowRun(live.id);

      // The unused grant moves to the retry of that refusal, which admission lets through.
      const granted = await start('gr', once, null, { refused: held.receiptId, grant });
      if (granted.result?.status !== 'admitted') throw new Error('Expected the grant admitted');
      expect(await grantRow()).toEqual([
        { request_id: granted.result.requestId, by_declared: 'maintainer' },
      ]);
      expect(await standing(itemId)).toMatchObject({ starts: 1, granted: 1, used: 2, left: 0 });
      await finish(granted.result.runId);

      // A second grant of a refusal already retried writes nothing.
      await expect(
        start('gr', once, null, { refused: held.receiptId, grant })
      ).rejects.toBeInstanceOf(StartGrantRefusedError);
      expect(await grantRow()).toHaveLength(1);
      // A plain retry carries no grant: the limit refuses it.
      const next = await start('gr', once);
      expect(next.result?.status).toBe('refused');
      expect((await start('gr', once, null, { refused: next.receiptId })).result?.status).toBe(
        'refused'
      );
    } finally {
      await harness.close();
    }
  });
  test('a run-ended stage is owed exactly while its binding is in a status the owner can still act on', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      for (const status of startBindingPreparationStatusSchema.options) {
        const runId = randomUUID();
        const identity = { receiptId: randomUUID(), bindingId: 'binding', ownerId: 'owner' };
        await store.acceptStartReceipt({
          receipt: {
            id: identity.receiptId,
            sourceInstanceId: 'source',
            deliveryId: runId,
            contentDigest: identity.receiptId,
            receivedAt: new Date().toISOString(),
            occurredAt: null,
            sourceActor: { source: RUN_ENDED_SOURCE_ACTOR, id: runId },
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
              launch: { cwd: '/c', workflowName: 'w', inputs: {}, isolation: { kind: 'in-place' } },
            },
          ],
        });
        // Set as a row is found, `failed` included: an older binary wrote it.
        await harness.db.query(
          'UPDATE remote_agent_start_receipt_bindings SET preparation_status = $1 WHERE receipt_id = $2',
          [status, identity.receiptId]
        );
        expect({ status, owed: await runEndStageOwed([runId]) }).toEqual({
          status,
          owed: OWED_START_BINDING_STATUSES.includes(status),
        });
        expect({ status, claimed: await store.claimStartBindingPreparation(identity) }).toEqual({
          status,
          claimed: CLAIMABLE_START_BINDING_STATUSES.includes(status),
        });
      }
    } finally {
      await harness.close();
    }
  });
}
