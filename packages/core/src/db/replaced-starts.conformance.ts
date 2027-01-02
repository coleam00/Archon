/**
 * Conformance for what replaces a refused start (`replaced-starts.ts`), run by the SQLite and
 * PostgreSQL integration tests: the write that records later work stores the end, every read of
 * the start says so, and what no later work answers stands alone.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  ASKS_SETTLED_SOURCE_ACTOR,
  RUN_ENDED_SOURCE_ACTOR,
  RUN_FAILED_SOURCE_ACTOR,
  RUN_SOURCE_ACTOR,
  type SourceReceiptAcceptance,
  TIMER_SOURCE_ACTOR,
} from '@archon/workflows/schemas/resource-start';
import {
  RefusedStartReplacedError,
  type IStartAcceptanceStore,
} from '@archon/workflows/schemas/start-acceptance';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import { startStateOf } from '../workflows/start-state';
import { withdrawStart } from '../workflows/withdraw-start';
import { deleteByAge, type Harness } from './item-asks.conformance';
import { createOnItem, failOnItem } from './item-stops.conformance';
import { refusalStanding } from './refused-starts';
import { insertWorkflowRun } from './workflow-run-transitions';

const BINDING = 'rule';
const TIMER = { source: TIMER_SOURCE_ACTOR, id: BINDING };
/** An event's actor: its source instance and who did it there. */
const EVENT = { source: 'github', id: 'octocat' };

/** A start of `rule`: received in `minute`, on `item` or none; a fire by hand unless `actor`. */
interface Start {
  minute?: number;
  item?: string;
  actor?: { source: string; id: string } | null;
  retries?: string;
}

/** Record a start of `rule`; its receipt, or the one it replays. */
async function received(
  store: IStartAcceptanceStore,
  { minute = 0, item, actor = null, retries }: Start
): Promise<string> {
  const id = randomUUID();
  const accepted = await store.acceptStartReceipt({
    receipt: {
      id,
      sourceInstanceId: 'alerts',
      deliveryId: retries === undefined ? id : `${retries}:${BINDING}`,
      contentDigest: retries ?? id,
      receivedAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
      occurredAt: null,
      sourceActor: actor,
      ...(actor === null ? { firedSource: { file: '/rule.json', fix: 'fix' } } : {}),
      ...(item === undefined ? {} : { itemKey: item }),
      ...(retries === undefined ? {} : { retries }),
    },
    outcome: 'matched',
    bindings: [
      {
        bindingId: BINDING,
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: 'operator',
        resource: 'alerts',
        overlap: 'queue',
        launch: { cwd: '/c', workflowName: 'triage', inputs: {}, isolation: { kind: 'in-place' } },
      },
    ],
  });
  return accepted.receiptId;
}

/** Preparation refuses the start of `receiptId`. */
async function refuse({ store }: Harness, receiptId: string): Promise<string> {
  const identity = { receiptId, bindingId: BINDING, ownerId: 'owner' };
  expect(await store.claimStartBindingPreparation(identity)).toBe(true);
  await store.failStartBindingPreparation({
    ...identity,
    codebaseId: CONFORMANCE_CODEBASE_ID,
    error: 'workflow_unknown',
    refusal: 'workflow_unknown',
  });
  return receiptId;
}

const refused = async (harness: Harness, start: Start): Promise<string> =>
  refuse(harness, await received(harness.store, start));

const stateOf = async ({ store }: Harness, receiptId: string) =>
  startStateOf(await store.getStartReceipt(receiptId), BINDING);

const startIdOf = async ({ store }: Harness, receiptId: string) =>
  String((await store.getStartReceipt(receiptId))?.bindings[0]?.startId);

const listed = async ({ store }: Harness): Promise<string[]> =>
  (await store.listRefusedStarts()).map(start => start.receiptId).sort();

const standing = async (harness: Harness, receiptId: string, itemId: string) =>
  refusalStanding(harness.db.query.bind(harness.db), {
    receiptId,
    bindingId: BINDING,
    itemId,
  });

/** As a binary from before `item_ends_seen` recorded the refusal. */
const byOlderBinary = ({ db }: Harness, receiptId: string) =>
  db.query(
    'UPDATE remote_agent_start_receipt_bindings SET item_ends_seen = NULL WHERE receipt_id = $1',
    [receiptId]
  );

const itemOf = async ({ store }: Harness, runId: string) =>
  String((await store.getWorkflowRun(runId))?.item_id);

/**
 * A retry that commits while the write that replaces its refused start is still open, on a store
 * whose transactions overlap: neither sees the other, both commit, and the retry stands.
 */
export async function expectOverlappingRetryStands(harness: Harness): Promise<void> {
  const { store, db } = harness;
  await failOnItem(harness, 'plan', 'pr-1');
  const start = await refused(harness, { item: 'pr-1' });
  let retry = '';
  await db.withTransaction(async query => {
    await insertWorkflowRun(query, {
      workflow_name: 'triage',
      user_message: '',
      codebase_id: CONFORMANCE_CODEBASE_ID,
      item_key: 'pr-1',
    });
    retry = await received(store, { item: 'pr-1', retries: start });
  });
  const { rows } = await db.query<{ replaced_at: unknown }>(
    'SELECT replaced_at FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1',
    [start]
  );
  expect(rows[0]?.replaced_at).not.toBeNull();
  expect((await stateOf(harness, start)).status).toBe('refused');
  expect((await store.getStartReceipt(start))?.bindings[0]?.retriedBy).toBe(retry);
}

export function describeReplacedStartConformance(makeHarness: () => Promise<Harness>): void {
  const withHarness = async (body: (harness: Harness) => Promise<void>): Promise<void> => {
    const harness = await makeHarness();
    try {
      await body(harness);
    } finally {
      await harness.close();
    }
  };

  // What answers a start of `triage` refused on an item where a run of it had failed. `run` gives the
  // run that did. An older binary's refusal is answered by any work on the item.
  test.each<{
    by: string;
    older?: true;
    run: (harness: Harness, seen: string) => Promise<string>;
  }>([
    { by: 'a step of its workflow', run: harness => createOnItem(harness, 'triage', 'pr-1') },
    {
      by: 'a run of its workflow that observes the item',
      run: harness => createOnItem(harness, 'triage', 'pr-1', true),
    },
    {
      by: 'a resume of a run of its workflow it saw',
      run: async ({ store }, seen) => (await store.resumeWorkflowRun(seen)).id,
    },
    {
      by: 'any step, recorded by an older binary,',
      older: true,
      run: harness => createOnItem(harness, 'build', 'pr-1'),
    },
    {
      by: 'a sub-run below a step it saw, recorded by an older binary,',
      older: true,
      run: async ({ store }, seen) =>
        (
          await store.createWorkflowRun({
            workflow_name: 'part',
            user_message: '',
            codebase_id: CONFORMANCE_CODEBASE_ID,
            parent_run_id: seen,
          })
        ).id,
    },
    {
      by: 'a recovered fan-out child it saw, recorded by an older binary,',
      older: true,
      run: async ({ store, db }, seen) => {
        await db.query(
          "UPDATE remote_agent_workflow_runs SET status = 'cancelled', metadata = $2 WHERE id = $1",
          [seen, JSON.stringify({ cancelled_reason: 'fan_out_sibling' })]
        );
        return (await store.recoverCancelledFanOutRun(seen)).id;
      },
    },
  ])('$by closes a refused start on its item, and every read of it says so', ({ older, run }) =>
    withHarness(async harness => {
      const { store } = harness;
      const seen = await failOnItem(harness, 'triage', 'pr-1');
      const itemId = await itemOf(harness, seen);
      const start = await refused(harness, { item: 'pr-1' });
      const elsewhere = await refused(harness, { item: 'pr-2' });
      if (older) await byOlderBinary(harness, start);
      expect(await standing(harness, start, itemId)).toMatchObject({ state: 'outstanding' });

      const by = await run(harness, seen);
      expect(await stateOf(harness, start)).toEqual({ status: 'replaced', by });
      expect(await standing(harness, start, itemId)).toEqual({ state: 'replaced', by });
      expect(await store.refusedStartStanding(start, BINDING)).toMatchObject({
        standing: { state: 'replaced', by },
      });
      expect((await stateOf(harness, elsewhere)).status).toBe('refused');
      // Neither retried nor withdrawn any more, and each refusal names what replaced it.
      const retry = received(store, { item: 'pr-1', retries: start });
      await expect(retry).rejects.toBeInstanceOf(RefusedStartReplacedError);
      await expect(retry).rejects.toThrow(by);
      const act = { via: 'cli', by: null, byProof: null, fromRun: null } as const;
      expect(await withdrawStart(store, act, start)).toMatchObject({
        code: 'not_queued',
        message: expect.stringContaining(`later work replaced it: ${by}`),
      });
    })
  );

  test('a run on its item does not answer a refused start an event made: it stays listed, and its retry is recorded', () =>
    withHarness(async harness => {
      const { store, db } = harness;
      const itemId = await itemOf(harness, await failOnItem(harness, 'plan', 'pr-1'));
      const start = await refused(harness, { item: 'pr-1', actor: EVENT });
      const step = await failOnItem(harness, 'triage', 'pr-1');
      expect(await store.listRefusedStarts()).toMatchObject([
        { receiptId: start, standsAlone: true, withdrawable: true },
      ]);

      // One an older binary refused still leaves the list by that binary's rule, with no end stored.
      await db.query(
        `UPDATE remote_agent_start_receipt_bindings
            SET runs_seen_recorded = NULL, item_ends_seen = NULL, updated_at = '2020-01-01 00:00:00' WHERE receipt_id = $1`,
        [start]
      );
      await store.resumeWorkflowRun(step);
      expect((await standing(harness, start, itemId)).state).toBe('moved_on');
      expect(await listed(harness)).toEqual([]);
      expect((await stateOf(harness, start)).status).toBe('refused');

      const retry = await received(store, { item: 'pr-1', actor: EVENT, retries: start });
      expect((await store.getStartReceipt(start))?.bindings[0]?.retriedBy).toBe(retry);
    }));

  test('a refused start an event made is withdrawn only once a later run is on its item, and stays gone', () =>
    withHarness(async harness => {
      const { store } = harness;
      await failOnItem(harness, 'plan', 'pr-1');
      const start = await refused(harness, { item: 'pr-1', actor: EVENT });
      const act = { via: 'cli', by: null, byProof: null, fromRun: null } as const;
      expect(await withdrawStart(store, act, start)).toMatchObject({ code: 'stops_item' });
      await failOnItem(harness, 'by-hand', 'pr-1');
      expect(await withdrawStart(store, act, start)).toMatchObject({ from: 'refused' });
      expect(await listed(harness)).toEqual([]);
      await failOnItem(harness, 'by-hand', 'pr-1');
      expect(await listed(harness)).toEqual([]);
      expect(await stateOf(harness, start)).toMatchObject({ status: 'withdrawn' });
    }));

  test('deleting the run that replaced a refused start does not open it again', () =>
    withHarness(async harness => {
      const seen = await failOnItem(harness, 'plan', 'pr-1');
      const start = await refused(harness, { item: 'pr-1' });
      const by = await failOnItem(harness, 'triage', 'pr-1');
      await deleteByAge(harness, by);
      const itemId = await itemOf(harness, seen);
      expect(await standing(harness, start, itemId)).toEqual({ state: 'replaced', by });
      expect(await listed(harness)).toEqual([]);
    }));

  test('an operator ending the item after the refusal hides it and stores no end; work that opens the item shows it again', () =>
    withHarness(async harness => {
      const { store } = harness;
      const itemId = await itemOf(harness, await failOnItem(harness, 'plan', 'pr-1'));
      const start = await refused(harness, { item: 'pr-1' });
      await store.recordItemEnd({
        itemId,
        key: 'pr-1',
        reason: 'Done.',
        via: 'cli',
        by: null,
        byProof: null,
        fromRun: null,
      });
      expect((await standing(harness, start, itemId)).state).toBe('ended');
      expect(await listed(harness)).toEqual([]);
      expect((await stateOf(harness, start)).status).toBe('refused');
      await createOnItem(harness, 'build', 'pr-1');
      expect(await listed(harness)).toEqual([start]);
    }));

  test.each<{ item: string | undefined }>([{ item: undefined }, { item: 'pr-1' }])(
    'a timer refused on every tick shows its newest alone, and each older tick names the next (item: $item)',
    ({ item }) =>
      withHarness(async harness => {
        if (item !== undefined) await failOnItem(harness, 'plan', item);
        const tick = (minute: number, on = item) =>
          refused(harness, { minute, item: on, actor: TIMER });
        const first = await tick(1);
        const second = await tick(2);
        const third = await tick(3);
        expect(await listed(harness)).toEqual([third]);
        expect(await stateOf(harness, first)).toEqual({
          status: 'replaced',
          by: await startIdOf(harness, second),
        });
        expect(await stateOf(harness, second)).toEqual({
          status: 'replaced',
          by: await startIdOf(harness, third),
        });
        // The same rule's tick for another item is another thing.
        const other = await tick(4, 'pr-2');
        expect(await listed(harness)).toEqual([third, other].sort());

        // A tick refused only after the next one was recorded is closed as it is refused.
        const late = await received(harness.store, { minute: 5, item, actor: TIMER });
        const next = await received(harness.store, { minute: 6, item, actor: TIMER });
        await refuse(harness, late);
        expect(await stateOf(harness, late)).toEqual({
          status: 'replaced',
          by: await startIdOf(harness, next),
        });
        expect(await listed(harness)).toEqual([other]);
        // A fire of the rule by hand is its next start too.
        await refuse(harness, next);
        await received(harness.store, { minute: 7, item });
        expect((await stateOf(harness, next)).status).toBe('replaced');
      })
  );

  test.each([RUN_ENDED_SOURCE_ACTOR, RUN_FAILED_SOURCE_ACTOR, ASKS_SETTLED_SOURCE_ACTOR])(
    'a start of %s refused on an item is replaced by the next start of its rule there, and by none on another item',
    source =>
      withHarness(async harness => {
        const start = (minute: number, item: string) =>
          received(harness.store, { minute, item, actor: { source, id: randomUUID() } });
        const first = await refuse(harness, await start(1, 'pr-1'));
        await start(2, 'pr-2');
        expect(await listed(harness)).toEqual([first]);
        const next = await start(3, 'pr-1');
        expect(await stateOf(harness, first)).toEqual({
          status: 'replaced',
          by: await startIdOf(harness, next),
        });
        expect(await listed(harness)).toEqual([]);
      })
  );

  test('a later start of its rule does not answer a refused event, fire or run-caused start on no item', () =>
    withHarness(async harness => {
      const starts: string[] = [];
      for (const [minute, source] of [
        null,
        EVENT.source,
        RUN_SOURCE_ACTOR,
        RUN_ENDED_SOURCE_ACTOR,
        RUN_FAILED_SOURCE_ACTOR,
        ASKS_SETTLED_SOURCE_ACTOR,
      ].entries())
        starts.push(
          await refused(harness, {
            minute,
            actor: source === null ? null : { source, id: randomUUID() },
          })
        );
      await received(harness.store, { minute: 9, actor: EVENT });
      expect(await listed(harness)).toEqual(starts.sort());
      // Attention and the read of one start agree.
      for (const start of starts) expect((await stateOf(harness, start)).status).toBe('refused');
    }));

  test('a run of its workflow on its item never closes a message its source refused, which its kept content still starts', () =>
    withHarness(async harness => {
      const { store } = harness;
      const seen = await failOnItem(harness, 'plan', 'pr-1');
      const id = randomUUID();
      const message: SourceReceiptAcceptance = {
        receipt: {
          id,
          sourceInstanceId: 'alerts',
          deliveryId: id,
          contentDigest: id,
          receivedAt: new Date().toISOString(),
          occurredAt: null,
          sourceActor: null,
          itemKey: 'pr-1',
        },
        outcome: 'unmatched',
        bindings: [],
        evaluatedBindings: [
          {
            bindingId: BINDING,
            bindingRevision: null,
            status: 'rejected',
            reason: 'no field',
            intent: {
              bindingId: BINDING,
              bindingRevision: null,
              hostId: 'host',
              runAsUserId: 'operator',
              resource: 'alerts',
              overlap: 'queue',
              launch: {
                cwd: '/c',
                workflowName: 'triage',
                inputs: {},
                isolation: { kind: 'in-place' },
              },
            },
          },
        ],
      };
      await store.acceptStartReceipt(message, { body: '{}', headers: {} });
      await harness.db.query(
        'UPDATE remote_agent_start_receipt_bindings SET codebase_id = $1 WHERE receipt_id = $2',
        [CONFORMANCE_CODEBASE_ID, id]
      );
      const step = await createOnItem(harness, 'triage', 'pr-1');
      expect(await standing(harness, id, await itemOf(harness, seen))).toEqual({
        state: 'moved_on',
        runId: step,
      });
      expect((await stateOf(harness, id)).status).toBe('refused');
      expect(await store.keptMessage(id)).toMatchObject({ receiptId: id });
      await received(store, { item: 'pr-1', retries: id });
      expect((await store.getStartReceipt(id))?.bindings[0]?.retriedBy).not.toBeNull();
    }));

  test('a refusal an older binary recorded, or whose replacement it did not store, reads by the same rule', () =>
    withHarness(async harness => {
      const { db } = harness;
      const forgetEnd = (receiptId: string) =>
        db.query(
          `UPDATE remote_agent_start_receipt_bindings
              SET preparation_status = 'rejected', replaced_at = NULL, replaced_by = NULL
            WHERE receipt_id = $1`,
          [receiptId]
        );
      const itemId = await itemOf(harness, await failOnItem(harness, 'plan', 'pr-1'));
      const onItem = await refused(harness, { item: 'pr-1' });
      const step = await createOnItem(harness, 'triage', 'pr-1');
      await forgetEnd(onItem);
      // At the very time of the refusal: no clock tells them apart.
      await db.query(
        `UPDATE remote_agent_workflow_runs SET started_at = (SELECT updated_at
           FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1) WHERE id = $2`,
        [onItem, step]
      );
      expect(await standing(harness, onItem, itemId)).toEqual({ state: 'moved_on', runId: step });

      const tick = await refused(harness, { minute: 1, actor: TIMER });
      const next = await refused(harness, { minute: 2, actor: TIMER });
      await forgetEnd(tick);
      expect(await listed(harness)).toEqual([next]);

      // On no item, a refusal with no runs-seen mark keeps the rule of the binary that wrote it.
      const old = await refused(harness, { minute: 3 });
      await db.query(
        'UPDATE remote_agent_start_receipt_bindings SET runs_seen_recorded = NULL, item_ends_seen = NULL WHERE receipt_id = $1',
        [old]
      );
      expect(await listed(harness)).toEqual([old]);
      const later = await refused(harness, { minute: 4 });
      expect(await listed(harness)).toEqual([later]);
      expect((await stateOf(harness, old)).status).toBe('refused');
    }));

  test('a retry that committed beside the end stands: the start reads as refused and retried', () =>
    withHarness(async harness => {
      const { store, db } = harness;
      const start = await refused(harness, { item: 'pr-1' });
      const retry = await received(store, { item: 'pr-1', retries: start });
      const now = new Date().toISOString();
      await db.query(
        `UPDATE remote_agent_start_receipt_bindings
            SET preparation_status = 'complete', replaced_at = $2, replaced_by = $3 WHERE receipt_id = $1`,
        [start, now, randomUUID()]
      );
      expect((await stateOf(harness, start)).status).toBe('refused');
      expect((await store.getStartReceipt(start))?.bindings[0]).toMatchObject({
        status: 'rejected',
        retriedBy: retry,
      });
      // Retried again, it replays that retry.
      expect(await received(store, { item: 'pr-1', retries: start })).toBe(retry);
    }));
}
