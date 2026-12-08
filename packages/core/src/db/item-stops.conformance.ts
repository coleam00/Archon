/**
 * Conformance for stopped items on the SQL stores, run by the SQLite and PostgreSQL
 * integration tests: a completed run that recorded a stop (`itemStoppedMetadata`) puts its
 * item in the attention queue as `stopped` while it is the item's last run, the item takes
 * no answer, and any later run on the item, whatever its status, takes it out, as does a
 * merge recorded on the item. The runs follow each other at once, as fast stages do, so on
 * SQLite they share one second.
 */
import { observesItemMetadata } from '@archon/workflows/schemas/item-role';
import { expect, test } from 'bun:test';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import { listAttentionQueue, readAttentionQueueItemByRef } from '@archon/workflows/attention-queue';
import { itemStoppedMetadata } from '@archon/workflows/schemas/run-metadata';
import { RUN_ENDED_SOURCE_ACTOR } from '@archon/workflows/schemas/resource-start';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
} from '@archon/workflows/store-conformance';
import { readItemOfRun } from '@archon/workflows/item-read';
import { answerAttentionItem, withdrawAttentionItem } from '../operations/attention-items';
import {
  ask,
  completeWithAsks,
  itemDeps,
  openRefs,
  operator,
  type Harness,
} from './item-asks.conformance';
import { checks, completeWithWaits } from './item-waits.conformance';

/** Create a run of `workflow` on item `key`, as a step of it unless it `observes` it. */
export async function createOnItem(
  harness: Harness,
  workflow: string,
  key = 'pr-7',
  observes = false
): Promise<string> {
  const run = await harness.store.createWorkflowRun({
    workflow_name: workflow,
    user_message: '',
    codebase_id: CONFORMANCE_CODEBASE_ID,
    item_key: key,
    metadata: observesItemMetadata({ observes }),
  });
  return run.id;
}

/** Fail a new run of `workflow` on item `key`. */
export async function failOnItem(
  harness: Harness,
  workflow: string,
  key = 'pr-7'
): Promise<string> {
  const id = await createOnItem(harness, workflow, key);
  await harness.store.claimPendingWorkflowRun(id);
  await harness.store.failWorkflowRun(id, 'the queue run failed');
  return id;
}

/** Run `workflow` on item `key` to completion with `outcome`, recording a stop when `stop`. */
export async function completeOnItem(
  harness: Harness,
  workflow: string,
  outcome: string,
  stop?: string,
  key = 'pr-7'
): Promise<string> {
  const id = await createOnItem(harness, workflow, key);
  await harness.store.claimPendingWorkflowRun(id);
  await harness.store.completeWorkflowRun(
    id,
    { duration_ms: 1 },
    stop === undefined ? undefined : itemStoppedMetadata(stop),
    { outcome: { kind: 'enum', value: outcome } }
  );
  return id;
}

/**
 * Where the item of run `runId` stands, and the stops attention lists on it, read together:
 * the two must agree.
 */
async function standingAndStops(harness: Harness, runId: string) {
  const { queue } = itemDeps(harness);
  const read = await readItemOfRun(queue, runId);
  const stops = (await listAttentionQueue(queue)).flatMap(item =>
    'kind' in item &&
    item.kind === 'stopped' &&
    item.item !== undefined &&
    item.item.key === read?.item.key
      ? [{ runId: item.stoppedIn.runId, cancelled: item.cancelled }]
      : []
  );
  return { state: read?.standing.state, stops };
}

export function describeSqlItemStopConformance(makeHarness: () => Promise<Harness>): void {
  test('a run that stopped its item lists it as stopped until another run starts on it', async () => {
    const harness = await makeHarness();
    try {
      const deps = itemDeps(harness);
      const stopped = async () =>
        (await listAttentionQueue(deps.queue)).filter(
          item => 'kind' in item && item.kind === 'stopped'
        );

      // A completion that recorded no stop lists nothing, and an older run does not hide a stop.
      await completeOnItem(harness, 'deliver', 'landed');
      expect(await stopped()).toEqual([]);
      const ended = await completeOnItem(
        harness,
        'deliver',
        'replan',
        'The plan missed the schema change.'
      );
      const [item] = await stopped();
      expect(item).toMatchObject({
        kind: 'stopped',
        ref: `stopped:${ended}`,
        item: { key: 'pr-7' },
        stoppedIn: { runId: ended, workflow: 'deliver', outcome: 'replan' },
        summary: 'The plan missed the schema change.',
        checkout: '/conformance',
        pausedAt: expect.any(String),
      });
      if (item === undefined || !('ref' in item)) throw new Error('No stopped item');
      expect(
        await answerAttentionItem(deps, item.ref, { choose: ['replan'] }, operator, 'cli')
      ).toMatchObject({ kind: 'takes_no_answer' });

      // A later run on the item, still pending, takes it out; so does its end.
      const next = await createOnItem(harness, 'plan');
      expect(await stopped()).toEqual([]);
      expect(await readAttentionQueueItemByRef(deps.queue, item.ref)).toEqual({ kind: 'none' });
      await harness.store.claimPendingWorkflowRun(next);
      await harness.store.completeWorkflowRun(next, { duration_ms: 1 }, undefined, {
        outcome: { kind: 'enum', value: 'landed' },
      });
      expect(await stopped()).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('deleting the run that moved an item on keeps its earlier stop closed', async () => {
    const harness = await makeHarness();
    try {
      const deps = itemDeps(harness);
      const stopped = async () =>
        (await listAttentionQueue(deps.queue)).filter(
          item => 'kind' in item && item.kind === 'stopped'
        );
      const stop = await completeOnItem(harness, 'deliver', 'replan', 'The plan missed it.');
      const later = await completeOnItem(harness, 'plan', 'landed');
      expect(await stopped()).toEqual([]);
      // The stored marker is the deleted run's own tie value, which older binaries also read:
      // SQLite's rowid, PostgreSQL's id.
      const { getDatabaseType } = await import('./connection');
      const tie = getDatabaseType() === 'sqlite' ? 'rowid' : 'id';
      const deletedTie = (
        await harness.db.query<{ tie: unknown }>(
          `SELECT ${tie} AS tie FROM remote_agent_workflow_runs WHERE id = $1`,
          [later]
        )
      ).rows[0]?.tie;
      const { deleteWorkflowRun } = await import('./workflow-run-writes');
      await deleteWorkflowRun(later);
      expect(await stopped()).toEqual([]);
      const stored = await harness.db.query<{ moved_on_tie: unknown }>(
        `SELECT i.moved_on_tie FROM remote_agent_items i
          JOIN remote_agent_workflow_runs r ON r.item_id = i.id WHERE r.id = $1`,
        [stop]
      );
      expect(String(stored.rows[0]?.moved_on_tie)).toBe(String(deletedTie));
      // Nothing about the stop was erased: its run still records it.
      expect((await harness.store.getWorkflowRun(stop))?.metadata).toHaveProperty('item_stopped');
    } finally {
      await harness.close();
    }
  });

  test('the item read and attention agree on whether a failed item is stopped', async () => {
    const harness = await makeHarness();
    try {
      const deps = itemDeps(harness);
      const reads = async (runId: string) => {
        const read = await readItemOfRun(deps.queue, runId);
        const stops = (await listAttentionQueue(deps.queue)).filter(
          item =>
            'kind' in item &&
            item.kind === 'stopped' &&
            item.item !== undefined &&
            item.item.key === read?.item.key
        );
        const [stop] = stops;
        return {
          state: read?.standing.state,
          stops: stops.length,
          // A failed item stands at the run its listed stop names.
          ...(read?.standing.state === 'failed'
            ? {
                runId: read.standing.runId,
                stopRunId: stop !== undefined && 'stoppedIn' in stop ? stop.stoppedIn.runId : null,
              }
            : {}),
        };
      };
      const schedule = () => {
        const resumeAt = new Date(Date.now() + 60_000).toISOString();
        return { reason: 'quota', attempt: 1, maxAttempts: 3, resumeAt, deadlineAt: resumeAt };
      };

      // The rule both read: a failed last step is stopped, and the item stands failed.
      const plain = await failOnItem(harness, 'build', 'plain');
      expect(await reads(plain)).toEqual({
        state: 'failed',
        stops: 1,
        runId: plain,
        stopRunId: plain,
      });

      // A failed run with a scheduled resume resumes by itself: it waits.
      const scheduled = await failOnItem(harness, 'build', 'scheduled');
      await harness.store.updateWorkflowRun(scheduled, {
        metadata: { scheduled_resume: schedule() },
      });
      expect(await reads(scheduled)).toEqual({ state: 'waiting', stops: 0 });

      // An older scheduled failure does not hide a newer failure attention lists.
      const older = await failOnItem(harness, 'build', 'older');
      await harness.store.updateWorkflowRun(older, {
        metadata: { scheduled_resume: schedule() },
      });
      const newer = await failOnItem(harness, 'plan', 'older');
      expect(await reads(newer)).toEqual({
        state: 'failed',
        stops: 1,
        runId: newer,
        stopRunId: newer,
      });

      // A merge recorded on an item whose failed step waits for a scheduled resume is done.
      const merging = await failOnItem(harness, 'build', 'merging');
      await harness.store.updateWorkflowRun(merging, {
        metadata: { scheduled_resume: schedule() },
      });
      const projectKey = (await readItemOfRun(deps.queue, merging))?.item.projectKey ?? '';
      await harness.store.recordItemMerge({
        projectKey,
        key: 'merging',
        change: 'https://example.test/pull/2',
        commit: null,
        at: new Date().toISOString(),
        via: 'cli',
        fromRun: null,
      });
      expect(await reads(merging)).toEqual({ state: 'done', stops: 0 });

      // A failure with an unknown outcome stays listed after a later run completes: the item
      // stands failed, at the failed run.
      const unknown = await createOnItem(harness, 'build', 'unknown');
      await harness.store.claimPendingWorkflowRun(unknown);
      await harness.store.failWorkflowRun(unknown, 'write timed out', {
        exitReason: 'outcome_unknown',
      });
      const after = await completeOnItem(harness, 'plan', 'planned', undefined, 'unknown');
      expect(await reads(after)).toEqual({
        state: 'failed',
        stops: 1,
        runId: unknown,
        stopRunId: unknown,
      });

      // The same holds when the run that failed observes the item.
      const observing = await createOnItem(harness, 'check', 'observed', true);
      await harness.store.claimPendingWorkflowRun(observing);
      await harness.store.failWorkflowRun(observing, 'write timed out', {
        exitReason: 'outcome_unknown',
      });
      const next = await completeOnItem(harness, 'plan', 'planned', undefined, 'observed');
      expect(await reads(next)).toEqual({
        state: 'failed',
        stops: 1,
        runId: observing,
        stopRunId: observing,
      });

      // A later run moved the item on, and deleting it does not undo that.
      const failed = await failOnItem(harness, 'build', 'moved');
      const later = await completeOnItem(harness, 'plan', 'landed', undefined, 'moved');
      const { deleteWorkflowRun } = await import('./workflow-run-writes');
      await deleteWorkflowRun(later);
      expect(await reads(failed)).toEqual({ state: 'resting', stops: 0 });
    } finally {
      await harness.close();
    }
  });

  test('a stop is held back while a step start on its item is queued, whoever caused it, unless it observes', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const stopped = async () =>
        (await listAttentionQueue(itemDeps(harness).queue)).flatMap(item =>
          'kind' in item && item.kind === 'stopped' ? [item.ref] : []
        );
      const { launch } = resourceStartFixtures(
        CONFORMANCE_CODEBASE_ID,
        CONFORMANCE_CONVERSATION_ID
      );
      const binding = (bindingId: string) => ({
        bindingId,
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: 'operator',
        // One resource for every start, held below, so each start stays queued.
        resource: 'busy',
        overlap: 'queue' as const,
        launch: {
          cwd: '/c',
          workflowName: bindingId,
          inputs: {},
          isolation: { kind: 'in-place' as const },
        },
      });
      // A prepared start on `itemKey` whose receipt names `sourceActor` and `deliveryId`.
      const queue = async (
        bindingId: string,
        receipt: { deliveryId: string | null; sourceActor: unknown; itemKey: string },
        observes = false
      ) => {
        const receiptId = crypto.randomUUID();
        await store.acceptStartReceipt({
          receipt: {
            id: receiptId,
            sourceInstanceId: bindingId,
            contentDigest: receiptId,
            receivedAt: new Date().toISOString(),
            occurredAt: null,
            ...receipt,
          } as Parameters<typeof store.acceptStartReceipt>[0]['receipt'],
          outcome: 'matched',
          bindings: [binding(bindingId)],
        });
        const identity = { receiptId, bindingId, ownerId: 'owner' };
        await store.claimStartBindingPreparation(identity);
        const base = launch();
        return store.completeStartBindingPreparation({
          ...identity,
          launch: {
            ...base,
            run: { ...base.run, metadata: observesItemMetadata({ observes }) },
          },
        });
      };
      const holder = await queue('holder', {
        deliveryId: null,
        sourceActor: null,
        itemKey: 'pr-9',
      });
      expect(holder?.status).toBe('admitted');

      const planned = await completeOnItem(harness, 'plan', 'planned', 'Planned.');
      const endedBy = { source: RUN_ENDED_SOURCE_ACTOR, id: planned, display: 'planned' };
      // A start the run caused on another item (a linked start), and an observer it caused on
      // its own item, hold nothing back.
      await queue('linked', { deliveryId: 'x', sourceActor: endedBy, itemKey: 'pr-8' });
      const shadow = await queue(
        'shadow',
        { deliveryId: planned, sourceActor: endedBy, itemKey: 'pr-7' },
        true
      );
      expect(shadow?.status).toBe('queued');
      expect(await stopped()).toEqual([`stopped:${planned}`]);
      // Standing reads the observer the same way: it does not make the item queued.
      expect(await standingAndStops(harness, planned)).toEqual({
        state: 'stopped',
        stops: [{ runId: planned, cancelled: undefined }],
      });

      // A step queued on the item holds the stop back while it waits, even one no run caused:
      // the item waits for it, and stands `queued`.
      await queue('fired', { deliveryId: planned, sourceActor: null, itemKey: 'pr-7' });
      expect(await standingAndStops(harness, planned)).toEqual({ state: 'queued', stops: [] });
      // A read scoped to the run holds it back too.
      expect(await store.listStoppedItemRuns({ runs: [planned], items: [] })).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('a run that observes its item neither closes its stop nor is listed when it fails', async () => {
    const harness = await makeHarness();
    try {
      const deps = itemDeps(harness);
      const stopped = async () =>
        (await listAttentionQueue(deps.queue)).flatMap(item =>
          'kind' in item && item.kind === 'stopped' ? [item.ref] : []
        );
      // A failed observing run alone is no stop.
      const failedShadow = await createOnItem(harness, 'shadow', 'pr-7', true);
      await harness.store.claimPendingWorkflowRun(failedShadow);
      await harness.store.failWorkflowRun(failedShadow, 'boom');
      expect(await stopped()).toEqual([]);

      const stop = await completeOnItem(harness, 'review', 'not_ready', 'Tests are missing.');
      const live = await createOnItem(harness, 'shadow', 'pr-7', true);
      expect(await stopped()).toEqual([`stopped:${stop}`]);
      await harness.store.claimPendingWorkflowRun(live);
      await harness.store.completeWorkflowRun(live, { duration_ms: 1 }, undefined, {
        outcome: { kind: 'enum', value: 'agree' },
      });
      const failed = await createOnItem(harness, 'advice', 'pr-7', true);
      await harness.store.claimPendingWorkflowRun(failed);
      await harness.store.failWorkflowRun(failed, 'boom');
      expect(await stopped()).toEqual([`stopped:${stop}`]);

      // Deleting an observing run moved nothing on, so the stop stays listed.
      const { deleteWorkflowRun } = await import('./workflow-run-writes');
      await deleteWorkflowRun(live);
      expect(await stopped()).toEqual([`stopped:${stop}`]);
    } finally {
      await harness.close();
    }
  });

  test('a failed run that is the newest on its item is listed as stopped with why it failed', async () => {
    const harness = await makeHarness();
    try {
      const deps = itemDeps(harness);
      const stopped = async () =>
        (await listAttentionQueue(deps.queue)).filter(
          item => 'kind' in item && item.kind === 'stopped'
        );
      const failed = await createOnItem(harness, 'check');
      await harness.store.claimPendingWorkflowRun(failed);
      await harness.store.failWorkflowRun(failed, 'no pr input given');
      expect(await stopped()).toMatchObject([
        {
          ref: `stopped:${failed}`,
          item: { key: 'pr-7' },
          stoppedIn: { runId: failed, workflow: 'check', outcome: null },
          failed: { error: 'no pr input given' },
          summary: null,
        },
      ]);
      // A quiet watch read that shows it lists it as the whole read does.
      const shown = (
        (await deps.queue.itemsWithoutRun?.({ shown: [failed], changed: [] })) ?? []
      ).filter(item => 'kind' in item && item.kind === 'stopped');
      expect(shown).toEqual(await stopped());

      // Any later run on the item closes it, as its restart does.
      await createOnItem(harness, 'check');
      expect(await stopped()).toEqual([]);

      // A failed run with a scheduled resume moves on by itself: it is not listed.
      const scheduled = await createOnItem(harness, 'check');
      await harness.store.claimPendingWorkflowRun(scheduled);
      await harness.store.failWorkflowRun(scheduled, 'usage limit');
      await harness.store.updateWorkflowRun(scheduled, {
        metadata: { scheduled_resume: { resumeAt: new Date(Date.now() + 60_000).toISOString() } },
      });
      expect(await stopped()).toEqual([]);

      // A run that failed with an unknown outcome names the nodes from its terminal record,
      // and only its resume or abandon closes it: a later run on the item does not, and a
      // child run with no item is listed too.
      const unknown = await createOnItem(harness, 'check');
      await harness.store.claimPendingWorkflowRun(unknown);
      await harness.store.persistWorkflowEvent({
        workflow_run_id: unknown,
        event_type: 'node_failed',
        step_name: 'fan__b__write',
        data: { error: 'timed out', failure_kind: 'outcome_unknown' },
      });
      await harness.store.failWorkflowRun(unknown, 'write timed out', {
        exitReason: 'outcome_unknown',
      });
      await createOnItem(harness, 'check');
      const child = await harness.store.createWorkflowRun({
        workflow_name: 'writer',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        parent_run_id: unknown,
      });
      await harness.store.claimPendingWorkflowRun(child.id);
      await harness.store.failWorkflowRun(child.id, 'write timed out', {
        exitReason: 'outcome_unknown',
      });
      const listed = await stopped();
      expect(listed).toMatchObject([
        {
          stoppedIn: { runId: unknown },
          item: { key: 'pr-7' },
          failed: { outcomeUnknown: ['fan__b__write'] },
        },
        { stoppedIn: { runId: child.id }, failed: { outcomeUnknown: [] } },
      ]);
      expect(listed[1]).not.toHaveProperty('item');
    } finally {
      await harness.close();
    }
  });

  test('a stop waits while its run still has an open ask, and lists once the ask closes', async () => {
    const harness = await makeHarness();
    try {
      const deps = itemDeps(harness);
      const stopped = async () =>
        (await listAttentionQueue(deps.queue)).filter(
          item => 'kind' in item && item.kind === 'stopped'
        );
      const run = await createOnItem(harness, 'deliver');
      await harness.store.claimPendingWorkflowRun(run);
      await harness.store.completeWorkflowRun(
        run,
        { duration_ms: 1 },
        itemStoppedMetadata('The plan missed the schema change.'),
        {
          outcome: { kind: 'enum', value: 'replan' },
          asks: [ask('Keep the flag?')],
        }
      );

      // The ask is what needs someone; the stop it also leaves is not listed beside it.
      expect(await stopped()).toEqual([]);
      // Nor by a read scoped to the run, as a quiet attention watch reads.
      expect(await harness.store.listStoppedItemRuns({ runs: [run], items: [] })).toEqual([]);
      const [askRef] = await openRefs(harness);
      expect(askRef).toBeDefined();

      await answerAttentionItem(deps, askRef ?? '', { choose: ['keep'] }, operator, 'cli');
      // The stop case above already pins the ref, workflow and outcome; this one pins that
      // the answered-ask path puts the run's own stop back in the list.
      expect(await stopped()).toMatchObject([{ stoppedIn: { runId: run } }]);
      const scoped = await harness.store.listStoppedItemRuns({ runs: [run], items: [] });
      expect(scoped.map(listed => 'id' in listed && listed.id)).toEqual([run]);
    } finally {
      await harness.close();
    }
  });

  test('a refused start is listed beside an open wait; a stop with nothing refused waits for it', async () => {
    const harness = await makeHarness();
    try {
      const deps = itemDeps(harness);
      const stopped = async () =>
        (await listAttentionQueue(deps.queue)).filter(
          item => 'kind' in item && item.kind === 'stopped'
        );
      const wait = { event: 'checks', about: 'a'.repeat(40), subject: null, within_minutes: 60 };
      const leaving = async (stop: Record<string, unknown>) => {
        const id = await createOnItem(harness, 'host');
        await harness.store.claimPendingWorkflowRun(id);
        await harness.store.completeWorkflowRun(id, { duration_ms: 1 }, stop, { waits: [wait] });
        return id;
      };
      // A stop that names no refused start waits for its run's open wait to close.
      await leaving(itemStoppedMetadata('waiting'));
      expect(await stopped()).toEqual([]);
      // A refused start beside the wait would show nowhere else, so it is listed now.
      const refused = {
        receiptId: crypto.randomUUID(),
        bindingId: 'land',
        workflow: 'land',
        reason: 'no_default_provider' as const,
        refusedAt: new Date().toISOString(),
      };
      const run = await leaving(itemStoppedMetadata(null, { refused: [refused] }));
      expect(await stopped()).toEqual([
        expect.objectContaining({
          stoppedIn: expect.objectContaining({ runId: run }),
          refused: [refused],
        }),
      ]);
    } finally {
      await harness.close();
    }
  });

  test('of two stops on an item only the later run is listed', async () => {
    const harness = await makeHarness();
    try {
      const deps = itemDeps(harness);
      // Repeated so a tie broken by random ids would show; insertion order breaks it truly.
      for (let round = 0; round < 5; round++) {
        const first = await completeOnItem(harness, 'deliver', 'replan', 'first');
        const later = await completeOnItem(harness, 'review', 'blocked', 'second');
        const listed = (await listAttentionQueue(deps.queue)).filter(
          item => 'kind' in item && item.kind === 'stopped'
        );
        expect(listed).toMatchObject([{ stoppedIn: { runId: later }, summary: 'second' }]);
        // A read scoped to the item lists its last step, which a tie within the second
        // orders as the whole read does; one scoped to the earlier run lists nothing.
        const itemId = (await harness.store.getWorkflowRun(first))?.item_id ?? '';
        const scoped = async (scope: { runs: string[]; items: string[] }) =>
          (await harness.store.listStoppedItemRuns(scope)).map(run => 'id' in run && run.id);
        expect(await scoped({ runs: [], items: [itemId] })).toEqual([later]);
        expect(await scoped({ runs: [first], items: [] })).toEqual([]);
      }
    } finally {
      await harness.close();
    }
  });

  test('a merged item is not listed as stopped, whether its newest run came before or after the merge', async () => {
    const harness = await makeHarness();
    try {
      const deps = itemDeps(harness);
      const stopped = async () =>
        (await listAttentionQueue(deps.queue)).filter(
          item => 'kind' in item && item.kind === 'stopped'
        );
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance' },
        ''
      );
      // pr-7 merges at 08:00Z; its first run failed before that, the later ones run now.
      const failed = await failOnItem(harness, 'build');
      await harness.db.query(
        'UPDATE remote_agent_workflow_runs SET started_at = $2, completed_at = $3 WHERE id = $1',
        [failed, '2026-11-17T06:00:00.000Z', '2026-11-17T07:00:00.000Z']
      );
      // pr-8 never merges and stops the same way, so it stays listed throughout.
      await failOnItem(harness, 'build', 'pr-8');
      const unmerged = await completeOnItem(harness, 'deliver', 'replan', 'Not yet.', 'pr-8');
      expect(await stopped()).toHaveLength(2);

      expect(
        await harness.store.recordItemMerge({
          projectKey,
          key: 'pr-7',
          change: 'https://example.test/pull/1',
          commit: null,
          at: '2026-11-17T10:00:00+02:00',
          via: 'cli',
          fromRun: null,
        })
      ).toMatchObject({ recorded: true });
      const onlyUnmerged = [{ item: { key: 'pr-8' }, stoppedIn: { runId: unmerged } }];
      expect(await stopped()).toMatchObject(onlyUnmerged);
      // Reading the queue wrote nothing: the item has no end and its run is as it was.
      const read = await harness.store.getItemRuns(projectKey, 'pr-7');
      expect(read?.runs).toMatchObject([{ id: failed, status: 'failed' }]);
      const itemId = read?.item.id ?? '';
      expect(await harness.store.getHoldingItemEnd(itemId)).toBeNull();

      // A run that fails after the merge, or completes and records a stop, leaves it done.
      await failOnItem(harness, 'build-queue');
      expect(await stopped()).toMatchObject(onlyUnmerged);
      const stop = await completeOnItem(harness, 'deliver', 'replan', 'The plan missed it.');
      expect(await stopped()).toMatchObject(onlyUnmerged);

      // A merge row that cannot be read does not hide the stop, and the item read reports it.
      await harness.db.query("UPDATE remote_agent_item_merges SET via = '' WHERE item_id = $1", [
        itemId,
      ]);
      expect(await harness.store.getItemMerge(itemId)).toEqual({
        type: 'degraded',
        reason: 'merge_unreadable',
        itemId,
      });
      const listed = await stopped();
      expect(listed).toHaveLength(2);
      expect(listed).toContainEqual(
        expect.objectContaining({ stoppedIn: expect.objectContaining({ runId: stop }) })
      );
    } finally {
      await harness.close();
    }
  });

  test('an item that nothing moves after its asks close or its run is cancelled is listed as stopped', async () => {
    const harness = await makeHarness();
    try {
      const deps = itemDeps(harness);
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance' },
        ''
      );
      const reads = (runId: string) => standingAndStops(harness, runId);
      const answerOpenAsk = async () => {
        const [ref] = await openRefs(harness);
        await answerAttentionItem(deps, ref ?? '', { choose: ['keep'] }, operator, 'cli');
      };
      const endItem = async (key: string) => {
        const itemId = (await harness.store.getItemRuns(projectKey, key))?.item.id ?? '';
        await harness.store.recordItemEnd({
          itemId,
          key,
          reason: 'Not needed.',
          via: 'cli',
          by: { declared: 'maintainer' },
          fromRun: null,
        });
      };

      // Asks answered with no asks-settled binding: while open the item waits; once they
      // settle nothing follows, so the asking run stops it.
      const asked = await completeWithAsks(harness, [ask('Keep the flag?')], { item: 'asked' });
      expect(await reads(asked)).toEqual({ state: 'waiting', stops: [] });
      await answerOpenAsk();
      expect(await reads(asked)).toEqual({
        state: 'stopped',
        stops: [{ runId: asked, cancelled: undefined }],
      });
      const [listed] = (await listAttentionQueue(deps.queue)).filter(
        item => 'kind' in item && item.kind === 'stopped' && item.stoppedIn.runId === asked
      );
      expect(listed).toMatchObject({ summary: null, item: { key: 'asked' } });
      // The operator's end is the decision: it closes the stop, and the item rests.
      await endItem('asked');
      expect(await reads(asked)).toEqual({ state: 'resting', stops: [] });

      // A withdrawn ask leaves the item the same way.
      const withdrawn = await completeWithAsks(harness, [ask('Rename it?')], { item: 'withdrawn' });
      const [ref] = await openRefs(harness);
      await withdrawAttentionItem(deps, ref ?? '', operator, 'cli');
      expect(await reads(withdrawn)).toEqual({
        state: 'stopped',
        stops: [{ runId: withdrawn, cancelled: undefined }],
      });
      // A later step on the item closes it.
      await createOnItem(harness, 'plan', 'withdrawn');
      expect((await reads(withdrawn)).stops).toEqual([]);

      // A wait withdrawn with no wake start leaves its item the same way.
      const waited = await completeWithWaits(harness, [checks('ci')], { item: 'waited' });
      expect(await reads(waited)).toEqual({ state: 'waiting', stops: [] });
      await harness.store.withdrawItemWaits(waited);
      expect(await reads(waited)).toEqual({
        state: 'stopped',
        stops: [{ runId: waited, cancelled: undefined }],
      });
      // A recorded merge closes it.
      await harness.store.recordItemMerge({
        projectKey,
        key: 'waited',
        change: 'https://example.test/pull/3',
        commit: null,
        at: new Date().toISOString(),
        via: 'cli',
        fromRun: null,
      });
      expect(await reads(waited)).toEqual({ state: 'done', stops: [] });

      // A cancel or abandon ends the run and decides nothing about its item.
      const cancelled = await createOnItem(harness, 'build', 'cancelled');
      await harness.store.claimPendingWorkflowRun(cancelled);
      await harness.store.cancelWorkflowRun(cancelled);
      expect(await reads(cancelled)).toEqual({
        state: 'stopped',
        stops: [{ runId: cancelled, cancelled: true }],
      });
      // A cancelled child run, which belongs to its root's item, is no step of it.
      const parent = await completeOnItem(harness, 'deliver', 'landed', undefined, 'parent');
      const child = await harness.store.createWorkflowRun({
        workflow_name: 'writer',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        parent_run_id: parent,
      });
      await harness.store.cancelWorkflowRun(child.id);
      expect((await reads(parent)).stops).toEqual([]);

      // An engine end stands the item done, its settled asks notwithstanding.
      const ending = await createOnItem(harness, 'deliver', 'ending');
      await harness.store.claimPendingWorkflowRun(ending);
      await harness.store.completeWorkflowRun(ending, { duration_ms: 1 }, undefined, {
        outcome: { kind: 'enum', value: 'close' },
        asks: [ask('Tell upstream?')],
        end: { reason: 'Closed upstream.', node: 'decide' },
      });
      await answerOpenAsk();
      expect(await reads(ending)).toEqual({ state: 'done', stops: [] });

      // An item whose work goes on in its parts rests; one that depends on an open item waits.
      await harness.store.recordItemLink({
        projectKey,
        fromKey: 'member',
        toKey: 'order',
        kind: 'part_of',
        via: 'cli',
        by: { declared: 'maintainer' },
        fromRun: null,
      });
      const order = await createOnItem(harness, 'split', 'order');
      await harness.store.cancelWorkflowRun(order);
      expect(await reads(order)).toEqual({ state: 'resting', stops: [] });
      await harness.store.recordItemLink({
        projectKey,
        fromKey: 'dependent',
        toKey: 'open',
        kind: 'depends_on',
        via: 'cli',
        by: { declared: 'maintainer' },
        fromRun: null,
      });
      const dependent = await completeWithAsks(harness, [ask('Wait for it?')], {
        item: 'dependent',
      });
      await answerOpenAsk();
      expect(await reads(dependent)).toEqual({ state: 'waiting', stops: [] });

      // A completed run that left nothing and recorded no stop, as before stops were
      // recorded, is no stop.
      const old = await completeOnItem(harness, 'deliver', 'landed', undefined, 'old');
      expect(await reads(old)).toEqual({ state: 'resting', stops: [] });
    } finally {
      await harness.close();
    }
  });

  test('a cancelled last step is no stop while anything else on its item still moves it', async () => {
    const harness = await makeHarness();
    try {
      const deps = itemDeps(harness);
      const reads = (runId: string) => standingAndStops(harness, runId);
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance' },
        ''
      );
      const cancelOnItem = async (key: string) => {
        const id = await createOnItem(harness, 'stop', key);
        await harness.store.cancelWorkflowRun(id);
        return id;
      };

      // An earlier stage's ask is open: the item waits on it, and the ask stays actionable.
      await completeWithAsks(harness, [ask('Keep the flag?')], { item: 'asking' });
      const afterAsk = await cancelOnItem('asking');
      expect(await reads(afterAsk)).toEqual({ state: 'waiting', stops: [] });
      const [ref] = await openRefs(harness);
      expect(
        await answerAttentionItem(deps, ref ?? '', { choose: ['keep'] }, operator, 'cli')
      ).toMatchObject({ kind: 'ask_answered' });
      // Once the last blocker closes with no start after it, the cancelled step stops it.
      expect(await reads(afterAsk)).toEqual({
        state: 'stopped',
        stops: [{ runId: afterAsk, cancelled: true }],
      });

      // An earlier stage's wait is open: the item waits until it closes.
      const waiting = await completeWithWaits(harness, [checks('ci')], { item: 'waiting' });
      const afterWait = await cancelOnItem('waiting');
      expect(await reads(afterWait)).toEqual({ state: 'waiting', stops: [] });
      await harness.store.withdrawItemWaits(waiting);
      expect((await reads(afterWait)).stops).toEqual([{ runId: afterWait, cancelled: true }]);

      // An earlier stage is still pending, then running: the item is queued, then running.
      const earlier = await createOnItem(harness, 'build', 'live');
      const afterLive = await cancelOnItem('live');
      expect(await reads(afterLive)).toEqual({ state: 'queued', stops: [] });
      // No process runs the claimed run here, so standing reads its lost owner, not a stop.
      await harness.store.claimPendingWorkflowRun(earlier);
      expect((await reads(afterLive)).stops).toEqual([]);
      await harness.store.cancelWorkflowRun(earlier);
      expect((await reads(afterLive)).stops).toEqual([{ runId: afterLive, cancelled: true }]);

      // The item depends on an open item: it waits for it, and shows once that item merges,
      // or once an operator ends it. Standing and attention read one rule (`waitsOn`) for both.
      const dependsOn = async (from: string, to: string) => {
        await harness.store.recordItemLink({
          projectKey,
          fromKey: from,
          toKey: to,
          kind: 'depends_on',
          via: 'cli',
          by: { declared: 'maintainer' },
          fromRun: null,
        });
        const run = await cancelOnItem(from);
        expect(await reads(run)).toEqual({ state: 'waiting', stops: [] });
        return run;
      };
      const merged = await dependsOn('blocked', 'blocker');
      await harness.store.recordItemMerge({
        projectKey,
        key: 'blocker',
        change: 'https://example.test/pull/4',
        commit: null,
        at: new Date().toISOString(),
        via: 'cli',
        fromRun: null,
      });
      expect(await reads(merged)).toEqual({
        state: 'stopped',
        stops: [{ runId: merged, cancelled: true }],
      });
      const ended = await dependsOn('blocked-too', 'dropped');
      await harness.store.recordItemEnd({
        itemId: (await harness.store.getItemRuns(projectKey, 'dropped'))?.item.id ?? '',
        key: 'dropped',
        reason: 'Not needed.',
        via: 'cli',
        by: { declared: 'maintainer' },
        fromRun: null,
      });
      expect(await reads(ended)).toEqual({
        state: 'stopped',
        stops: [{ runId: ended, cancelled: true }],
      });
    } finally {
      await harness.close();
    }
  });
}
