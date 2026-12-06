/**
 * Conformance for stopped items on the SQL stores, run by the SQLite and PostgreSQL
 * integration tests: a completed run that recorded a stop (`itemStoppedMetadata`) puts its
 * item in the attention queue as `stopped` while it is the item's last run, the item takes
 * no answer, and any later run on the item, whatever its status, takes it out, as does a
 * merge recorded on the item. The runs follow each other at once, as fast stages do, so on
 * SQLite they share one second.
 */
import { observesItemMetadata } from '@archon/workflows/schemas/item-role';
import { expect, spyOn, test } from 'bun:test';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import { listAttentionQueue, readAttentionQueueItemByRef } from '@archon/workflows/attention-queue';
import { watchAttentionQueue, type AttentionStreamLine } from '@archon/workflows/attention-watch';
import { itemStoppedMetadata } from '@archon/workflows/schemas/run-metadata';
import { RUN_ENDED_SOURCE_ACTOR, RUN_SOURCE_ACTOR } from '@archon/workflows/schemas/resource-start';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
} from '@archon/workflows/store-conformance';
import { answerAttentionItem } from '../operations/attention-items';
import { watchSource } from '../operations/attention-queue';
import { itemsAffectedBy } from '@archon/workflows/work-order';
import { ask, itemDeps, openRefs, operator, type Harness } from './item-asks.conformance';

/** Create a run of `workflow` on item `key`, as a step of it unless it `observes` it. */
async function createOnItem(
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
async function failOnItem(harness: Harness, workflow: string, key = 'pr-7'): Promise<string> {
  const id = await createOnItem(harness, workflow, key);
  await harness.store.claimPendingWorkflowRun(id);
  await harness.store.failWorkflowRun(id, 'the queue run failed');
  return id;
}

/** Run `workflow` on item `key` to completion with `outcome`, recording a stop when `stop`. */
async function completeOnItem(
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
      const { deleteWorkflowRun } = await import('./workflow-run-writes');
      await deleteWorkflowRun(later);
      expect(await stopped()).toEqual([]);
      // Nothing about the stop was erased: its run still records it.
      expect((await harness.store.getWorkflowRun(stop))?.metadata).toHaveProperty('item_stopped');
    } finally {
      await harness.close();
    }
  });

  test('a stop is held back while a start the run caused on its item is queued, unless it observes', async () => {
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
      // A start that only reuses the run's id as its delivery id, one the run caused on
      // another item (a linked start), and an observer it caused on its own item hold
      // nothing back.
      await queue('fired', { deliveryId: planned, sourceActor: null, itemKey: 'pr-7' });
      await queue('linked', { deliveryId: 'x', sourceActor: endedBy, itemKey: 'pr-8' });
      const shadow = await queue(
        'shadow',
        { deliveryId: planned, sourceActor: endedBy, itemKey: 'pr-7' },
        true
      );
      expect(shadow?.status).toBe('queued');
      expect(await stopped()).toEqual([`stopped:${planned}`]);

      // A step its end started on the item holds the stop back while it waits in the queue.
      await queue('build', { deliveryId: 'y', sourceActor: endedBy, itemKey: 'pr-7' });
      expect(await stopped()).toEqual([]);
      // A read scoped to the run holds it back too.
      expect(await store.listStoppedItemRuns({ runs: [planned], items: [] })).toEqual([]);

      // So does a step one of its nodes fired onto the item.
      const again = await completeOnItem(harness, 'review', 'not_ready', 'Not ready.');
      expect(await stopped()).toEqual([`stopped:${again}`]);
      await queue('fix', {
        deliveryId: 'z',
        sourceActor: { source: RUN_SOURCE_ACTOR, id: again, display: 'fire' },
        itemKey: 'pr-7',
      });
      expect(await stopped()).toEqual([]);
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

      // A cancelled run is an operator's decision, and a failed run with a scheduled resume
      // moves on by itself: neither is listed.
      const cancelled = await createOnItem(harness, 'check');
      await harness.store.cancelWorkflowRun(cancelled);
      expect(await stopped()).toEqual([]);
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

  test('a quiet attention watch reads the run history once, then only the stops it shows', async () => {
    const harness = await makeHarness();
    const shown = await completeOnItem(harness, 'review', 'blocked', 'Blocked.');
    const reads = spyOn(harness.store, 'listStoppedItemRuns');
    const lines: AttentionStreamLine[] = [];
    const watch = await watchAttentionQueue(
      harness.store,
      watchSource(itemDeps(harness).queue),
      line => {
        lines.push(line);
      },
      { scope: { kind: 'all' }, pollIntervalMs: 5 }
    );
    try {
      expect(lines.map(line => line.type)).toEqual(['attention', 'ready']);
      while (reads.mock.calls.length < 4) await Bun.sleep(5);
      // The snapshot reads every stop; each quiet tick after it names the one it shows.
      const [snapshot, ...ticks] = reads.mock.calls.map(([scope]) => scope);
      expect(snapshot).toBeUndefined();
      expect(ticks).toEqual(ticks.map(() => ({ runs: [shown], items: [] })));
    } finally {
      await watch.close();
      reads.mockRestore();
      await harness.close();
    }
  });

  test('a run that closes the last open member of a nested work order shows the stop that waited on it, on that tick', async () => {
    const harness = await makeHarness();
    const projectKey = projectKeyForCodebase(
      { name: 'conformance', default_cwd: '/conformance' },
      ''
    );
    const link = (fromKey: string, toKey: string, kind: 'depends_on' | 'part_of') =>
      harness.store.recordItemLink({
        projectKey,
        fromKey,
        toKey,
        kind,
        via: 'cli',
        by: { declared: 'maintainer' },
        fromRun: null,
      });
    // pr-1 depends on work order pr-2, whose only member pr-3 is a work order of pr-4.
    await link('pr-1', 'pr-2', 'depends_on');
    await link('pr-3', 'pr-2', 'part_of');
    await link('pr-4', 'pr-3', 'part_of');
    const waiting = await completeOnItem(harness, 'review', 'blocked', 'Blocked.', 'pr-1');
    const member = await createOnItem(harness, 'deliver', 'pr-4');
    await harness.store.claimPendingWorkflowRun(member);
    const reads = spyOn(harness.store, 'listStoppedItemRuns');
    const lines: AttentionStreamLine[] = [];
    const watch = await watchAttentionQueue(
      harness.store,
      watchSource(itemDeps(harness).queue),
      line => {
        lines.push(line);
      },
      { scope: { kind: 'all' }, pollIntervalMs: 5 }
    );
    const isWaiting = (item: { kind?: string; stoppedIn?: { runId: string } }): boolean =>
      item.kind === 'stopped' && item.stoppedIn?.runId === waiting;
    const shown = (): boolean =>
      lines.some(line => line.type === 'attention' && isWaiting(line.item));
    try {
      // While pr-4 is open the stop on pr-1 waits, and is not shown.
      expect(lines.map(line => line.type)).toEqual(['ready']);
      while (reads.mock.calls.length < 3) await Bun.sleep(5);
      // A quiet tick reads no item, so no link.
      expect(reads.mock.calls.slice(1).map(([scope]) => scope?.items)).toEqual(
        reads.mock.calls.slice(1).map(() => [])
      );
      const dependent = (await harness.store.getWorkflowRun(waiting))?.item_id;

      await harness.store.completeWorkflowRun(member, { duration_ms: 1 }, undefined, {
        outcome: { kind: 'enum', value: 'close' },
        end: { reason: "Workflow 'deliver' ended the item with outcome 'close'", node: 'decide' },
      });
      // A fresh queue read shows it, and the watch shows it well inside the 30 s sweep.
      const queue = await listAttentionQueue(itemDeps(harness).queue);
      expect(queue.some(item => 'kind' in item && isWaiting(item))).toBe(true);
      for (let waited = 0; waited < 2000 && !shown(); waited += 5) await Bun.sleep(5);
      expect(shown()).toBe(true);
      // The tick that showed it named the dependent's item, which the member's end reached.
      expect(reads.mock.calls.some(([scope]) => scope?.items.includes(dependent ?? ''))).toBe(true);
    } finally {
      await watch.close();
      reads.mockRestore();
      await harness.close();
    }
  });

  test('a changed run that does not read keeps no other stop out of the read, and still names its item', async () => {
    const harness = await makeHarness();
    try {
      const stop = await completeOnItem(harness, 'review', 'blocked', 'Blocked.', 'pr-1');
      const broken = await failOnItem(harness, 'check', 'pr-2');
      await harness.db.query('UPDATE remote_agent_workflow_runs SET origin = $1 WHERE id = $2', [
        JSON.stringify({ conversationId: 7 }),
        broken,
      ]);
      const read =
        (await itemDeps(harness).queue.itemsWithoutRun?.({ shown: [], changed: [broken, stop] })) ??
        [];
      expect(read).toContainEqual(expect.objectContaining({ ref: `stopped:${stop}` }));
      // The unreadable run is reported in its place, as the whole read reports it.
      expect(read).toContainEqual({ type: 'degraded', reason: 'run_unreadable', runId: broken });

      // A changed run whose row does not read still names its item: the run that ended pr-4
      // releases the stop on pr-3, which depends on pr-4, on that tick.
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance' },
        ''
      );
      await harness.store.recordItemLink({
        projectKey,
        fromKey: 'pr-3',
        toKey: 'pr-4',
        kind: 'depends_on',
        via: 'cli',
        by: { declared: 'maintainer' },
        fromRun: null,
      });
      const waiting = await completeOnItem(harness, 'review', 'blocked', 'Blocked.', 'pr-3');
      const finisher = await createOnItem(harness, 'deliver', 'pr-4');
      await harness.store.claimPendingWorkflowRun(finisher);
      await harness.store.completeWorkflowRun(finisher, { duration_ms: 1 }, undefined, {
        outcome: { kind: 'enum', value: 'close' },
        end: { reason: "Workflow 'deliver' ended the item with outcome 'close'", node: 'decide' },
      });
      await harness.db.query('UPDATE remote_agent_workflow_runs SET origin = $1 WHERE id = $2', [
        JSON.stringify({ conversationId: 7 }),
        finisher,
      ]);
      const released =
        (await itemDeps(harness).queue.itemsWithoutRun?.({ shown: [], changed: [finisher] })) ?? [];
      expect(released).toContainEqual(expect.objectContaining({ ref: `stopped:${waiting}` }));
    } finally {
      await harness.close();
    }
  });

  test("a watch read checks a shown stop's dependencies from active links only", async () => {
    const harness = await makeHarness();
    const links = spyOn(harness.store, 'listItemLinks');
    try {
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance' },
        ''
      );
      const byCli = { via: 'cli', by: { declared: 'maintainer' }, fromRun: null } as const;
      // pr-1 once depended on pr-3, and depends on pr-2, which is done.
      const ended = await harness.store.recordItemLink({
        projectKey,
        fromKey: 'pr-1',
        toKey: 'pr-3',
        kind: 'depends_on',
        ...byCli,
      });
      await harness.store.endItemLink({ linkId: ended.link.id, projectKey, ...byCli });
      await harness.store.recordItemLink({
        projectKey,
        fromKey: 'pr-1',
        toKey: 'pr-2',
        kind: 'depends_on',
        ...byCli,
      });
      const blocker = await createOnItem(harness, 'deliver', 'pr-2');
      await harness.store.claimPendingWorkflowRun(blocker);
      await harness.store.completeWorkflowRun(blocker, { duration_ms: 1 }, undefined, {
        outcome: { kind: 'enum', value: 'close' },
        end: { reason: "Workflow 'deliver' ended the item with outcome 'close'", node: 'decide' },
      });
      const stop = await completeOnItem(harness, 'review', 'blocked', 'Blocked.', 'pr-1');
      const queue = itemDeps(harness).queue;
      for (const scope of [
        { shown: [stop], changed: [] },
        { shown: [stop], changed: [blocker] },
      ]) {
        links.mockClear();
        const read = (await queue.itemsWithoutRun?.(scope)) ?? [];
        expect(read).toContainEqual(expect.objectContaining({ ref: `stopped:${stop}` }));
        expect(links.mock.calls.length).toBeGreaterThan(0);
        expect(links.mock.calls.map(([, filter]) => filter)).toEqual(
          links.mock.calls.map(() => ({ active: true }))
        );
      }
    } finally {
      links.mockRestore();
      await harness.close();
    }
  });

  test('the items a change can show or hide a stop on follow active links up work orders to their dependents', async () => {
    const harness = await makeHarness();
    try {
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance' },
        ''
      );
      const link = async (fromKey: string, toKey: string, kind: 'depends_on' | 'part_of') =>
        (
          await harness.store.recordItemLink({
            projectKey,
            fromKey,
            toKey,
            kind,
            via: 'cli',
            by: { declared: 'maintainer' },
            fromRun: null,
          })
        ).link;
      const affected = async (...ids: string[]) =>
        (await itemsAffectedBy(harness.store, ids)).sort();
      // a depends on b directly.
      const direct = await link('a', 'b', 'depends_on');
      const [a, b] = [direct.from.id, direct.to.id];
      expect(await affected(b)).toEqual([a, b].sort());
      // c depends on work order d, whose member e is a work order of f.
      const dependsOnOrder = await link('c', 'd', 'depends_on');
      const [c, d] = [dependsOnOrder.from.id, dependsOnOrder.to.id];
      const e = (await link('e', 'd', 'part_of')).from.id;
      const f = (await link('f', 'e', 'part_of')).from.id;
      expect(await affected(f)).toEqual([c, d, e, f].sort());
      // A cycle of work orders ends the walk where it closes.
      await link('d', 'f', 'part_of');
      expect(await affected(f)).toEqual([c, d, e, f].sort());
      // An ended link reaches nothing: g once depended on b.
      const ended = await link('g', 'b', 'depends_on');
      await harness.store.endItemLink({
        linkId: ended.id,
        projectKey,
        via: 'cli',
        by: { declared: 'maintainer' },
        fromRun: null,
      });
      expect(await affected(b)).toEqual([a, b].sort());
      expect(await affected()).toEqual([]);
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

  test("a scoped read lists the stops of the named runs and of the named items' last steps", async () => {
    const harness = await makeHarness();
    try {
      const ids = async (scope?: { runs: string[]; items: string[] }): Promise<unknown[]> =>
        (await harness.store.listStoppedItemRuns(scope)).map(run => 'id' in run && run.id);
      const itemOf = async (runId: string) =>
        (await harness.store.getWorkflowRun(runId))?.item_id ?? '';
      // pr-1: a stop, then a run that observes the item, which leaves the stop listed.
      const stopped = await completeOnItem(harness, 'review', 'blocked', 'Blocked.', 'pr-1');
      const observer = await createOnItem(harness, 'shadow', 'pr-1', true);
      // pr-2: a stop, then a step that is still running, which ends it.
      const ended = await completeOnItem(harness, 'review', 'blocked', 'Blocked.', 'pr-2');
      await createOnItem(harness, 'build', 'pr-2');
      // pr-3: a stop nothing in the scopes below names by its item.
      const elsewhere = await completeOnItem(harness, 'review', 'blocked', 'Blocked.', 'pr-3');
      expect(await ids()).toEqual([stopped, elsewhere]);

      // An item's last step is the stop an observing run left listed.
      expect(await ids({ runs: [], items: [await itemOf(stopped)] })).toEqual([stopped]);
      // A later step is its item's last step, and stopped nothing.
      expect(await ids({ runs: [], items: [await itemOf(ended)] })).toEqual([]);
      // A named run is listed only for its own stop.
      expect(await ids({ runs: [observer, ended], items: [] })).toEqual([]);
      // In the whole read's order, whichever order the scope names them in.
      expect(await ids({ runs: [elsewhere], items: [await itemOf(stopped)] })).toEqual([
        stopped,
        elsewhere,
      ]);
      expect(await ids({ runs: [crypto.randomUUID()], items: [crypto.randomUUID()] })).toEqual([]);
      expect(await ids({ runs: [], items: [] })).toEqual([]);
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
}
