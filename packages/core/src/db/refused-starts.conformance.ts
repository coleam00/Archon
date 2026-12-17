/**
 * Conformance for whether a refused start still stops its item (`refusalStanding`), run by
 * the SQLite and PostgreSQL integration tests. Each refusal writer records the runs the
 * refusal saw; work it did not see moves the item on, by run identity and execution claim,
 * never by clock. Nothing here edits a timestamp: a refusal and the work after it share a
 * second on SQLite.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { observesItemMetadata } from '@archon/workflows/schemas/item-role';
import {
  RESOURCE_START_METADATA_KEY,
  RUN_ENDED_SOURCE_ACTOR,
} from '@archon/workflows/schemas/resource-start';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
} from '@archon/workflows/store-conformance';
import { ask, completeWithAsks, type Harness } from './item-asks.conformance';
import { refusalStanding } from './refused-starts';
import { starts } from './start-limits.conformance';

const ONCE = { limit: { name: 'once', starts: 1 } };

export function describeRefusalStandingConformance(makeHarness: () => Promise<Harness>): void {
  /** The harness, and a start on item `key` refused at its used limit after one round ran. */
  async function refusedOn(harness: Harness, key: string) {
    const { admitted, start } = starts(harness);
    const firstRun = await admitted(key, ONCE);
    const { result, receiptId } = await start(key, ONCE);
    if (result?.status !== 'refused') throw new Error(`Expected refused, got ${result?.status}`);
    const itemId = (await harness.store.getWorkflowRun(firstRun))?.item_id ?? '';
    return { receiptId, itemId, firstRun };
  }

  const standing = (harness: Harness, receiptId: string, itemId: string, bindingId = 'binding') =>
    refusalStanding(harness.db.query.bind(harness.db), {
      receiptId,
      bindingId,
      itemId,
      workflow: 'w',
    });

  const seen = async (harness: Harness, receiptId: string) =>
    (
      await harness.db.query<{ run_id: string; marked: unknown }>(
        `SELECT k.run_id, b.runs_seen_recorded AS marked
           FROM remote_agent_start_receipt_bindings b
           LEFT JOIN remote_agent_refused_start_runs k
             ON k.receipt_id = b.receipt_id AND k.binding_id = b.binding_id
          WHERE b.receipt_id = $1`,
        [receiptId]
      )
    ).rows;

  async function withHarness(body: (harness: Harness) => Promise<void>): Promise<void> {
    const harness = await makeHarness();
    try {
      await body(harness);
    } finally {
      await harness.close();
    }
  }

  test('a refusal at a limit records the runs it saw, and a step in its own second moves it on', () =>
    withHarness(async harness => {
      const { receiptId, itemId, firstRun } = await refusedOn(harness, 'pr-1');
      expect((await seen(harness, receiptId)).map(row => row.run_id)).toEqual([firstRun]);
      expect(await standing(harness, receiptId, itemId)).toEqual({ state: 'outstanding' });
      const step = await harness.store.createWorkflowRun({
        workflow_name: 'hand',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        item_key: 'pr-1',
      });
      expect(await standing(harness, receiptId, itemId)).toEqual({
        state: 'moved_on',
        runId: step.id,
      });
    }));

  test('resuming a run the refusal saw moves it on', () =>
    withHarness(async harness => {
      const { start, admitted } = starts(harness);
      await admitted('pr-2', ONCE);
      // A failed round, then the refusal: the refusal saw the failed run with its claim.
      const failedFirst = await harness.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        item_key: 'pr-2',
      });
      await harness.store.claimPendingWorkflowRun(failedFirst.id);
      await harness.store.failWorkflowRun(failedFirst.id, 'failed');
      const { result, receiptId } = await start('pr-2', ONCE);
      if (result?.status !== 'refused') throw new Error(`Expected refused, got ${result?.status}`);
      const itemId = failedFirst.item_id ?? '';
      expect(await standing(harness, receiptId, itemId)).toEqual({ state: 'outstanding' });
      await harness.store.resumeWorkflowRun(failedFirst.id);
      expect(await standing(harness, receiptId, itemId)).toMatchObject({
        state: 'moved_on',
        runId: failedFirst.id,
      });
    }));

  test('a run of its own workflow that observes the item holds it while live; another workflow does not', () =>
    withHarness(async harness => {
      const { receiptId, itemId } = await refusedOn(harness, 'pr-3');
      const observe = (workflow: string) =>
        harness.store.createWorkflowRun({
          workflow_name: workflow,
          user_message: '',
          codebase_id: CONFORMANCE_CODEBASE_ID,
          item_key: 'pr-3',
          metadata: observesItemMetadata({ observes: true }),
        });
      const other = await observe('watch');
      expect(await standing(harness, receiptId, itemId)).toEqual({ state: 'outstanding' });
      await harness.store.cancelWorkflowRun(other.id);
      const same = await observe('w');
      expect(await standing(harness, receiptId, itemId)).toEqual({
        state: 'held',
        blocker: { kind: 'same_workflow_run', runId: same.id, status: 'pending' },
      });
      // An observer moves nothing on: once it ends, the refusal stands again.
      await harness.store.cancelWorkflowRun(same.id);
      expect(await standing(harness, receiptId, itemId)).toEqual({ state: 'outstanding' });
    }));

  test('an open ask on the item holds it, and an end that holds ends it', () =>
    withHarness(async harness => {
      const { admitted, start } = starts(harness);
      await admitted('pr-4', ONCE);
      const asking = await completeWithAsks(harness, [ask('Keep the flag?')], { item: 'pr-4' });
      const { result, receiptId } = await start('pr-4', ONCE);
      if (result?.status !== 'refused') throw new Error(`Expected refused, got ${result?.status}`);
      const itemId = (await harness.store.getWorkflowRun(asking))?.item_id ?? '';
      expect(await standing(harness, receiptId, itemId)).toMatchObject({
        state: 'held',
        blocker: { kind: 'open_ask' },
      });

      const ended = await refusedOn(harness, 'pr-5');
      const end = await harness.store.recordItemEnd({
        itemId: ended.itemId,
        key: 'pr-5',
        reason: 'Done.',
        via: 'cli',
        by: null,
        byProof: null,
        fromRun: null,
      });
      expect(await standing(harness, ended.receiptId, ended.itemId)).toEqual({
        state: 'ended',
        endId: end.id,
      });
    }));

  test('a sibling binding of the same receipt that starts after the refusal is no answer to it', () =>
    withHarness(async harness => {
      const { admitted } = starts(harness);
      const firstRun = await admitted('pr-6', ONCE);
      const { launch } = resourceStartFixtures(
        CONFORMANCE_CODEBASE_ID,
        CONFORMANCE_CONVERSATION_ID
      );
      const receiptId = randomUUID();
      const binding = (bindingId: string, limited: boolean) => ({
        bindingId,
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: 'operator',
        resource: `resource-${bindingId}`,
        overlap: 'queue' as const,
        launch: {
          cwd: '/c',
          workflowName: 'w',
          inputs: {},
          isolation: { kind: 'in-place' as const },
        },
        ...(limited ? ONCE : {}),
      });
      await harness.store.acceptStartReceipt({
        receipt: {
          id: receiptId,
          sourceInstanceId: 'source',
          deliveryId: null,
          contentDigest: receiptId,
          receivedAt: new Date().toISOString(),
          occurredAt: null,
          sourceActor: null,
          itemKey: 'pr-6',
        },
        outcome: 'matched',
        bindings: [binding('binding', true), binding('sibling', false)],
      });
      const prepare = async (bindingId: string) => {
        const identity = { receiptId, bindingId, ownerId: 'owner' };
        await harness.store.claimStartBindingPreparation(identity);
        const base = launch();
        // As the host records it: the run names the receipt and binding that started it.
        const metadata = { [RESOURCE_START_METADATA_KEY]: { receiptId, bindingId } };
        return harness.store.completeStartBindingPreparation({
          ...identity,
          launch: { ...base, run: { ...base.run, metadata } },
        });
      };
      expect((await prepare('binding'))?.status).toBe('refused');
      const sibling = await prepare('sibling');
      if (sibling?.status !== 'admitted') throw new Error(`Expected admitted: ${sibling?.status}`);
      await harness.store.claimPendingWorkflowRun(sibling.runId);
      await harness.store.completeWorkflowRun(sibling.runId, { duration_ms: 1 });
      const itemId = (await harness.store.getWorkflowRun(firstRun))?.item_id ?? '';
      expect(await standing(harness, receiptId, itemId)).toEqual({ state: 'outstanding' });
    }));

  test('a refusal an older binary recorded is unrecorded', () =>
    withHarness(async harness => {
      const { receiptId, itemId } = await refusedOn(harness, 'pr-7');
      await harness.db.query(
        'UPDATE remote_agent_start_receipt_bindings SET runs_seen_recorded = NULL WHERE receipt_id = $1',
        [receiptId]
      );
      expect(await standing(harness, receiptId, itemId)).toEqual({ state: 'unrecorded' });
    }));

  test('a refusal in preparation and one at the hand-off record the runs they saw', () =>
    withHarness(async harness => {
      const { admitted, claimed } = starts(harness);
      const earlier = await admitted('pr-8', {});
      const failing = await claimed('pr-8', {}, null);
      await harness.store.failStartBindingPreparation({
        ...failing,
        error: 'launch_preparation_failed',
        retryable: false,
        refusal: 'no_default_provider',
      });
      expect(await seen(harness, failing.receiptId)).toEqual([
        { run_id: earlier, marked: expect.anything() },
      ]);

      const handedOff = randomUUID();
      await harness.store.acceptStartReceipt({
        receipt: {
          id: handedOff,
          sourceInstanceId: 'run-ended',
          deliveryId: earlier,
          contentDigest: handedOff,
          receivedAt: new Date().toISOString(),
          occurredAt: null,
          sourceActor: { source: RUN_ENDED_SOURCE_ACTOR, id: earlier },
          itemKey: 'pr-8',
        },
        outcome: 'unmatched',
        bindings: [],
        evaluatedBindings: [
          {
            bindingId: 'next',
            bindingRevision: null,
            status: 'rejected',
            reason: 'an input did not map',
            refused: { workflow: 'next', reason: 'inputs_unmapped' },
          },
        ],
      });
      expect(await seen(harness, handedOff)).toEqual([
        { run_id: earlier, marked: expect.anything() },
      ]);
    }));

  test('reads inside a caller transaction through its query alone', () =>
    withHarness(async harness => {
      const { receiptId, itemId } = await refusedOn(harness, 'pr-9');
      expect(
        await harness.db.withTransaction(query =>
          refusalStanding(query, { receiptId, bindingId: 'binding', itemId, workflow: 'w' })
        )
      ).toEqual({ state: 'outstanding' });
    }));
}
