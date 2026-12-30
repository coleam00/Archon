/**
 * Conformance for whether a refused start still stops its item (`refusalStanding`), run by
 * the SQLite and PostgreSQL integration tests. Each refusal writer records the runs the
 * refusal saw; work it did not see moves the item on, by run identity and execution claim,
 * never by clock. A timestamp is set only to pin the clock a case is about. Then which refused
 * hand starts on no item are listed (`listStoredRefusedStarts`), by what their
 * caller was answered (`answerStart`), and how messages a source refused are one entry per
 * binding and fault.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import type { MappingFault } from '@archon/workflows/schemas/mapping-fault';
import { observesItemMetadata } from '@archon/workflows/schemas/item-role';
import {
  OPERATOR_START_BINDING_ID,
  OPERATOR_START_SOURCE_ACTOR,
  RESOURCE_START_METADATA_KEY,
  RUN_ENDED_SOURCE_ACTOR,
  RUN_FAILED_SOURCE_ACTOR,
  TIMER_SOURCE_ACTOR,
} from '@archon/workflows/schemas/resource-start';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
} from '@archon/workflows/store-conformance';
import { answerStart } from '../operations/start-read-back';
import { ask, completeWithAsks, type Harness } from './item-asks.conformance';
import { refusalStanding, refusedMessagesUpTo } from './refused-starts';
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
      // The step starts at the very time the refusal was written: no clock tells them apart.
      await harness.db.query(
        `UPDATE remote_agent_workflow_runs SET started_at = (SELECT updated_at
           FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1) WHERE id = $2`,
        [receiptId, step.id]
      );
      expect(await standing(harness, receiptId, itemId)).toEqual({
        state: 'replaced',
        by: step.id,
      });
      // Nor when the end was not stored, and the read works it out.
      await harness.db.query(
        "UPDATE remote_agent_start_receipt_bindings SET preparation_status = 'rejected', replaced_at = NULL WHERE receipt_id = $1",
        [receiptId]
      );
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
      expect(await standing(harness, receiptId, itemId)).toEqual({
        state: 'replaced',
        by: failedFirst.id,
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

  test('a live step of another workflow, and a queued start of its own, hold it', () =>
    withHarness(async harness => {
      const { start, claimed } = starts(harness);
      // The first round is still live when the refusal is written.
      const first = (await start('pr-10', ONCE)).result;
      if (first?.status !== 'admitted') throw new Error(`Expected admitted: ${first?.status}`);
      const { result, receiptId } = await start('pr-10', ONCE);
      if (result?.status !== 'refused') throw new Error(`Expected refused, got ${result?.status}`);
      const itemId = (await harness.store.getWorkflowRun(first.runId))?.item_id ?? '';
      expect(await standing(harness, receiptId, itemId)).toEqual({
        state: 'held',
        blocker: { kind: 'run', runId: first.runId, status: 'pending' },
      });

      // A start of its own workflow, queued behind the live round for the resource.
      const { launch } = resourceStartFixtures(
        CONFORMANCE_CODEBASE_ID,
        CONFORMANCE_CONVERSATION_ID
      );
      const own = await claimed('pr-10', {}, null);
      const base = launch();
      const queued = await harness.store.completeStartBindingPreparation({
        ...own,
        launch: { ...base, run: { ...base.run, workflow_name: 'w' } },
      });
      if (queued?.status !== 'queued') throw new Error(`Expected queued: ${queued?.status}`);
      await harness.store.cancelWorkflowRun(first.runId);
      expect(await standing(harness, receiptId, itemId)).toEqual({
        state: 'held',
        blocker: { kind: 'same_workflow_queued', requestId: queued.requestId },
      });
    }));

  test('a dependency that recorded its merge holds the refusal and every quiet stop while its step is live, and a failure shows', () =>
    withHarness(async harness => {
      const { store } = harness;
      const { admitted, start } = starts(harness);
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance', storage_key: null },
        ''
      );
      const dependsOnLanding = (fromKey: string) =>
        store.recordItemLink({
          projectKey,
          fromKey,
          toKey: 'landing',
          kind: 'depends_on',
          via: 'cli',
          by: null,
          byProof: null,
          fromRun: null,
        });
      const onItem = (key: string) =>
        store.createWorkflowRun({
          workflow_name: 'plan',
          user_message: '',
          codebase_id: CONFORMANCE_CODEBASE_ID,
          item_key: key,
        });
      // The limit's round ran on dep-1, and its end's next start was refused at the limit.
      const round = await admitted('dep-1', ONCE);
      const caused = await start('dep-1', ONCE, { source: RUN_ENDED_SOURCE_ACTOR, id: round });
      expect(caused.result?.status).toBe('refused');
      const itemId = (await store.getWorkflowRun(round))?.item_id ?? '';
      // A quiet stop on dep-2, and a failure on dep-3.
      const quiet = await onItem('dep-2');
      await store.cancelWorkflowRun(quiet.id);
      const failed = await onItem('dep-3');
      await store.claimPendingWorkflowRun(failed.id);
      await store.failWorkflowRun(failed.id, 'failed');
      // The landing run of the item all three depend on records its merge while it runs.
      const landing = await onItem('landing');
      await store.claimPendingWorkflowRun(landing.id);
      for (const key of ['dep-1', 'dep-2', 'dep-3']) await dependsOnLanding(key);
      await store.recordItemMerge({
        projectKey,
        key: 'landing',
        change: 'https://example.test/pull/9',
        commit: null,
        at: new Date().toISOString(),
        via: 'cli',
        fromRun: null,
      });
      const stops = async () =>
        (await store.listStoppedItemRuns()).flatMap(run => ('type' in run ? [] : [run.id])).sort();

      expect(await standing(harness, caused.receiptId, itemId)).toMatchObject({
        state: 'held',
        blocker: { kind: 'depends_on', item: { key: 'landing' } },
      });
      expect(await stops()).toEqual([failed.id]);

      await store.completeWorkflowRun(landing.id, { duration_ms: 1 });
      expect(await standing(harness, caused.receiptId, itemId)).toEqual({ state: 'outstanding' });
      expect(await stops()).toEqual([round, quiet.id, failed.id].sort());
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
      // An end that does not read closes nothing: the refusal still stands.
      await harness.db.query('UPDATE remote_agent_item_ends SET reason = $1 WHERE id = $2', [
        '',
        end.id,
      ]);
      expect(await standing(harness, ended.receiptId, ended.itemId)).toEqual({
        state: 'outstanding',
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

  test('a step started by the same engine event is no answer to it; another source with the same delivery id is', () =>
    withHarness(async harness => {
      const { admitted } = starts(harness);
      const firstRun = await admitted('pr-7', ONCE);
      const itemId = (await harness.store.getWorkflowRun(firstRun))?.item_id ?? '';
      // One run end, two trigger files: one receipt each, under the same engine actor.
      const ended = { source: RUN_ENDED_SOURCE_ACTOR, id: randomUUID() };
      const refused = await startOne(harness, 'build-file', ended.id, ended, true);
      expect(refused.result?.status).toBe('refused');
      await finish(harness, await startOne(harness, 'review-file', ended.id, ended, false));
      expect(await standing(harness, refused.receiptId, itemId)).toEqual({ state: 'outstanding' });
      // An independent source that happens to use the same delivery id is new work.
      const other = await startOne(harness, 'webhook', ended.id, null, false);
      await finish(harness, other);
      expect(await standing(harness, refused.receiptId, itemId)).toMatchObject({
        state: 'replaced',
      });
    }));

  test('a later failure of the same run is a delivery of its own, so a step it starts is new work', () =>
    withHarness(async harness => {
      const { admitted } = starts(harness);
      const firstRun = await admitted('pr-7', ONCE);
      const itemId = (await harness.store.getWorkflowRun(firstRun))?.item_id ?? '';
      const failed = { source: RUN_FAILED_SOURCE_ACTOR, id: randomUUID() };
      const refused = await startOne(harness, 'build-file', `${failed.id}:1`, failed, true);
      expect(refused.result?.status).toBe('refused');
      await finish(
        harness,
        await startOne(harness, 'review-file', `${failed.id}:1`, failed, false)
      );
      expect(await standing(harness, refused.receiptId, itemId)).toEqual({ state: 'outstanding' });
      await finish(
        harness,
        await startOne(harness, 'review-file', `${failed.id}:2`, failed, false)
      );
      expect(await standing(harness, refused.receiptId, itemId)).toMatchObject({
        state: 'replaced',
      });
    }));

  test('a refusal an older binary recorded is read by the time its row was written', () =>
    withHarness(async harness => {
      const { receiptId, itemId } = await refusedOn(harness, 'pr-11');
      await harness.db.query(
        "UPDATE remote_agent_start_receipt_bindings SET runs_seen_recorded = NULL, updated_at = '2999-01-01 00:00:00' WHERE receipt_id = $1",
        [receiptId]
      );
      // An older binary writes no snapshot either.
      await harness.db.query('DELETE FROM remote_agent_refused_start_runs WHERE receipt_id = $1', [
        receiptId,
      ]);
      expect(await standing(harness, receiptId, itemId)).toEqual({ state: 'outstanding' });
      const step = await harness.store.createWorkflowRun({
        workflow_name: 'hand',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        item_key: 'pr-11',
      });
      await harness.db.query(
        "UPDATE remote_agent_workflow_runs SET started_at = '3000-01-01 00:00:00' WHERE id = $1",
        [step.id]
      );
      expect(await standing(harness, receiptId, itemId)).toEqual({
        state: 'moved_on',
        runId: step.id,
      });
    }));

  test('a refusal in preparation and one at the hand-off record the runs they saw', () =>
    withHarness(async harness => {
      const { admitted, claimed } = starts(harness);
      const earlier = await admitted('pr-8', {});
      const failing = await claimed('pr-8', {}, null);
      await harness.store.failStartBindingPreparation({
        ...failing,
        error: 'launch_preparation_failed',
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

  test('a hand start on no item refused after its caller was answered is listed by itself until it is retried', () =>
    withHarness(async harness => {
      const [first, second, told] = [
        await handStart(harness),
        await handStart(harness),
        await handStart(harness),
      ];
      for (const waiting of [first, second]) await answered(harness, waiting);
      for (const start of [first, second, told]) await refuseStart(harness, start);
      // The caller of `told` waited for the answer, and reads the refusal in it.
      await answered(harness, told);
      expect(await listedReceipts(harness)).toEqual([first, second].sort());

      // A retry takes only the refusal it retries off the list. Refused at once, its caller is
      // told; held and refused later, it is listed itself.
      const retried = await handStart(harness, { retries: first });
      expect(await listedReceipts(harness)).toEqual([second]);
      await refuseStart(harness, retried);
      await answered(harness, retried);
      expect(await listedReceipts(harness)).toEqual([second]);
      const held = await handStart(harness, { retries: second });
      await answered(harness, held);
      await refuseStart(harness, held);
      expect(await listedReceipts(harness)).toEqual([held]);

      // Shown the refusal since, as a follow shows it, its caller is owed nothing.
      await harness.store.recordAnswerOwed(held, false);
      expect(await listedReceipts(harness)).toEqual([]);
    }));

  test('a refused start on no item that is withdrawn leaves the list alone, and brings no earlier refusal back', () =>
    withHarness(async harness => {
      const withdraw = async (receiptId: string, bindingId: string) =>
        expect(
          await harness.store.withdrawStartBinding({
            receiptId,
            bindingId,
            from: 'refused',
            act: { via: 'cli', by: null, byProof: null, fromRun: null },
          })
        ).toBe(true);
      const [dropped, other] = [await handStart(harness), await handStart(harness)];
      for (const start of [dropped, other]) {
        await answered(harness, start);
        await refuseStart(harness, start);
      }
      await withdraw(dropped, OPERATOR_START_BINDING_ID);
      expect(await listedReceipts(harness)).toEqual([other]);
      await withdraw(other, OPERATOR_START_BINDING_ID);

      await refusedTick(harness, 1);
      const newest = await refusedTick(harness, 2);
      expect(await listedReceipts(harness)).toEqual([newest]);
      await withdraw(newest, 'tick');
      expect(await listedReceipts(harness)).toEqual([]);
      const next = await refusedTick(harness, 3);
      expect(await listedReceipts(harness)).toEqual([next]);
    }));

  test('messages refused on no item are one entry per source, binding and fault, a resent one once, beside the refusal of a schedule', () =>
    withHarness(async harness => {
      const tick = await refusedTick(harness, 0);
      const first = await refusedMessage(harness, 1);
      const second = await refusedMessage(harness, 2);
      await refusedMessage(harness, 3, { fault: { ...NO_SERVICE, field: '/name' } });
      await refusedMessage(harness, 4, { bindingId: 'other' });
      await refusedMessage(harness, 5, { source: 'mail' });
      const entries = async () =>
        (await harness.store.listRefusedStarts()).map(({ receiptId, messages }) => [
          receiptId,
          messages?.count,
          messages?.firstReceivedAt,
          messages?.lastReceivedAt,
        ]);
      const one = (minute: number) => [expect.any(String), 1, at(minute), at(minute)];
      const others = [one(3), one(4), one(5)];
      const listed = await entries();
      expect(listed).toHaveLength(5);
      expect(listed).toEqual(
        expect.arrayContaining([
          [tick, undefined, undefined, undefined],
          [second, 2, at(1), at(2)],
          ...others,
        ])
      );

      // Sent again twice and refused each time, the first message is still one, from when it came.
      const again = await refusedMessage(harness, 6, { retries: first });
      const last = await refusedMessage(harness, 7, { retries: again });
      expect(await entries()).toContainEqual([last, 2, at(1), at(2)]);
      // Refused for another fault once its rule was partly fixed, it is in that fault's entry.
      const moved = await refusedMessage(harness, 8, {
        retries: last,
        fault: { ...NO_SERVICE, field: '/name' },
      });
      const after = await entries();
      expect(after).toHaveLength(5);
      expect(after).toContainEqual([second, 1, at(2), at(2)]);
      expect(after).toContainEqual([moved, 2, at(1), at(3)]);
    }));

  test('the messages up to a named one are those of its entry received no later, also once it left', () =>
    withHarness(async harness => {
      const first = await refusedMessage(harness, 1);
      const second = await refusedMessage(harness, 2);
      await refusedMessage(harness, 2, { bindingId: 'other' });
      const later = await refusedMessage(harness, 3);
      const upTo = (receiptId: string, bindingId = 'alerts') =>
        refusedMessagesUpTo({ receiptId, bindingId });
      expect(await upTo(second)).toEqual([first, second]);
      await refusedMessage(harness, 4, { retries: second });
      expect(await upTo(second)).toEqual([first]);
      expect(await upTo(later)).toEqual([first, later]);
      expect(await upTo(await refusedTick(harness, 5), 'tick')).toBeNull();
    }));

  test('an answer leaves its caller owed the outcome unless it refuses the start or names its run', () =>
    withHarness(async harness => {
      const { launch } = resourceStartFixtures(
        CONFORMANCE_CODEBASE_ID,
        CONFORMANCE_CONVERSATION_ID
      );
      const admission = async () => {
        const receiptId = await handStart(harness);
        const identity = { receiptId, bindingId: OPERATOR_START_BINDING_ID, ownerId: 'owner' };
        await harness.store.claimStartBindingPreparation(identity);
        const result = await harness.store.completeStartBindingPreparation({
          ...identity,
          launch: launch(),
        });
        return [receiptId, result?.status] as const;
      };
      const owed = async (receiptId: string) => {
        await answered(harness, receiptId);
        const { rows } = await harness.db.query<{ answer_owed: unknown }>(
          'SELECT answer_owed FROM remote_agent_start_receipts WHERE id = $1',
          [receiptId]
        );
        return Boolean(rows[0]?.answer_owed);
      };

      const [admitted, admittedStatus] = await admission();
      const [queued, queuedStatus] = await admission();
      expect([admittedStatus, queuedStatus]).toEqual(['admitted', 'queued']);
      const refused = await handStart(harness);
      await refuseStart(harness, refused);
      const unreadable = await handStart(harness);
      await harness.db.query(
        `UPDATE remote_agent_start_receipt_bindings SET intent = '"damaged"' WHERE receipt_id = $1`,
        [unreadable]
      );
      expect(await owed(admitted)).toBe(false);
      expect(await owed(refused)).toBe(false);
      expect(await owed(queued)).toBe(true);
      expect(await owed(await handStart(harness))).toBe(true);
      expect(await owed(unreadable)).toBe(true);
    }));

  test('reads inside a caller transaction through its query alone', () =>
    withHarness(async harness => {
      const { receiptId, itemId, firstRun } = await refusedOn(harness, 'pr-9');
      // Uncommitted in the caller's transaction: only its query sees the snapshot gone.
      expect(
        await harness.db.withTransaction(async query => {
          await query('DELETE FROM remote_agent_refused_start_runs WHERE receipt_id = $1', [
            receiptId,
          ]);
          return refusalStanding(query, { receiptId, bindingId: 'binding', itemId, workflow: 'w' });
        })
      ).toEqual({ state: 'moved_on', runId: firstRun });
    }));

  /** An operator's start on no item, or its retry; its receipt. */
  async function handStart(
    harness: Harness,
    { retries }: { retries?: string } = {}
  ): Promise<string> {
    const id = randomUUID();
    await harness.store.acceptStartReceipt({
      receipt: {
        id,
        sourceInstanceId: OPERATOR_START_SOURCE_ACTOR,
        deliveryId: retries === undefined ? null : `${retries}:${OPERATOR_START_BINDING_ID}`,
        contentDigest: retries ?? id,
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: { source: OPERATOR_START_SOURCE_ACTOR, id },
        ...(retries === undefined ? {} : { retries }),
      },
      outcome: 'matched',
      bindings: [
        {
          bindingId: OPERATOR_START_BINDING_ID,
          bindingRevision: null,
          hostId: 'host',
          runAsUserId: 'operator',
          resource: 'hand',
          overlap: 'queue',
          launch: { cwd: '/c', workflowName: 'plan', inputs: {}, isolation: { kind: 'in-place' } },
        },
      ],
    });
    return id;
  }

  /** The `minute`th tick of timer binding `tick`, on no item, refused at the hand-off; its receipt. */
  async function refusedTick(harness: Harness, minute: number): Promise<string> {
    const id = randomUUID();
    await harness.store.acceptStartReceipt({
      receipt: {
        id,
        sourceInstanceId: 'schedule',
        deliveryId: id,
        contentDigest: id,
        receivedAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
        occurredAt: null,
        sourceActor: { source: TIMER_SOURCE_ACTOR, id: 'tick' },
      },
      outcome: 'unmatched',
      bindings: [],
      evaluatedBindings: [
        {
          bindingId: 'tick',
          bindingRevision: null,
          status: 'rejected',
          reason: 'its workflow is gone',
          refused: { workflow: 'gone', reason: 'workflow_unknown' },
        },
      ],
    });
    return id;
  }

  const NO_SERVICE = {
    kind: 'input',
    input: 'service',
    field: '/service',
    problem: 'missing',
  } as const satisfies MappingFault;

  const at = (minute: number): string => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

  /** A message a source refused on no item in `minute`, or its resend; its receipt. */
  async function refusedMessage(
    harness: Harness,
    minute: number,
    {
      fault = NO_SERVICE,
      bindingId = 'alerts',
      source = 'pager',
      retries,
    }: { fault?: MappingFault; bindingId?: string; source?: string; retries?: string } = {}
  ): Promise<string> {
    const id = randomUUID();
    await harness.store.acceptStartReceipt({
      receipt: {
        id,
        sourceInstanceId: source,
        deliveryId: id,
        contentDigest: id,
        receivedAt: at(minute),
        occurredAt: null,
        sourceActor: null,
        ...(retries === undefined ? {} : { retries }),
      },
      outcome: 'unmatched',
      bindings: [],
      evaluatedBindings: [
        { bindingId, bindingRevision: id, status: 'rejected', reason: 'did not fit', fault },
      ],
    });
    return id;
  }

  /** Preparation refuses the start `receiptId` records: its workflow is gone. */
  async function refuseStart(harness: Harness, receiptId: string): Promise<void> {
    const identity = { receiptId, bindingId: OPERATOR_START_BINDING_ID, ownerId: 'owner' };
    await harness.store.claimStartBindingPreparation(identity);
    await harness.store.failStartBindingPreparation({
      ...identity,
      error: 'workflow_unknown',
      refusal: 'workflow_unknown',
    });
  }

  /** The operation that wrote the start answers its caller now. */
  const answered = (harness: Harness, receiptId: string) =>
    answerStart({ hostWaking: 'wakes_none', drainsHost: () => false }, harness.store, receiptId, {
      outcome: 'matched',
    });

  const listedReceipts = async (harness: Harness) =>
    (await harness.store.listRefusedStarts()).map(start => start.receiptId).sort();

  /**
   * A start of one binding (`binding`, limited, or `sibling`) on item `pr-7`, received from
   * `sourceInstanceId` under `deliveryId` and `sourceActor`, prepared as its host does: the
   * run records the receipt that started it.
   */
  async function startOne(
    harness: Harness,
    sourceInstanceId: string,
    deliveryId: string,
    sourceActor: { source: string; id: string } | null,
    limited: boolean
  ) {
    const receiptId = randomUUID();
    const bindingId = limited ? 'binding' : 'sibling';
    await harness.store.acceptStartReceipt({
      receipt: {
        id: receiptId,
        sourceInstanceId,
        deliveryId,
        contentDigest: receiptId,
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor,
        itemKey: 'pr-7',
      },
      outcome: 'matched',
      bindings: [
        {
          bindingId,
          bindingRevision: null,
          hostId: 'host',
          runAsUserId: 'operator',
          resource: `resource-${sourceInstanceId}`,
          overlap: 'queue',
          launch: { cwd: '/c', workflowName: 'w', inputs: {}, isolation: { kind: 'in-place' } },
          ...(limited ? ONCE : {}),
        },
      ],
    });
    const identity = { receiptId, bindingId, ownerId: 'owner' };
    await harness.store.claimStartBindingPreparation(identity);
    const { launch } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
    const base = launch();
    const metadata = { [RESOURCE_START_METADATA_KEY]: { receiptId, bindingId } };
    const result = await harness.store.completeStartBindingPreparation({
      ...identity,
      launch: { ...base, run: { ...base.run, metadata } },
    });
    return { receiptId, result };
  }

  async function finish(harness: Harness, started: Awaited<ReturnType<typeof startOne>>) {
    if (started.result?.status !== 'admitted')
      throw new Error(`Expected admitted: ${started.result?.status}`);
    await harness.store.claimPendingWorkflowRun(started.result.runId);
    await harness.store.completeWorkflowRun(started.result.runId, { duration_ms: 1 });
  }
}
