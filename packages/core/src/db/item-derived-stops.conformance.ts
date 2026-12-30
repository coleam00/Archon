/**
 * Conformance for the stops nothing writes, on the SQL stores, run by the SQLite and
 * PostgreSQL integration tests: a run whose asks or waits all closed with no step after them,
 * and a cancelled or abandoned top-level run, stop their item (`listStoppedItemRuns`), but
 * only while nothing else on the item still moves it. A failure with an unknown outcome stays
 * listed past an end or a merge, and the item stands failed with it. Each case reads standing
 * and attention together, since both read the one stop rule.
 */
import { expect, test } from 'bun:test';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import { itemStoppedMetadata } from '@archon/workflows/schemas/run-metadata';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import { answerAttentionItem, withdrawAttentionItem } from '../operations/attention-items';
import {
  ask,
  completeWithAsks,
  itemDeps,
  openRefs,
  operator,
  type Harness,
} from './item-asks.conformance';
import { readItemOfRun } from '@archon/workflows/item-read';
import { completeOnItem, createOnItem, standingAndStops } from './item-stops.conformance';
import { checks, completeWithWaits } from './item-waits.conformance';

export function describeSqlDerivedItemStopConformance(makeHarness: () => Promise<Harness>): void {
  test('an item that nothing moves after its asks close or its run is cancelled is listed as stopped', async () => {
    const harness = await makeHarness();
    try {
      const deps = itemDeps(harness);
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance', storage_key: null },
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
          byProof: 'declared',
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
        byProof: 'declared',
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
        byProof: 'declared',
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
        { name: 'conformance', default_cwd: '/conformance', storage_key: null },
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
          byProof: 'declared',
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
        byProof: 'declared',
        fromRun: null,
      });
      expect(await reads(ended)).toEqual({
        state: 'stopped',
        stops: [{ runId: ended, cancelled: true }],
      });

      // A stop that names a refused start waits on an open item it depends on as well: one
      // dependency rule for every stop but a failure. It shows once the blocker merges.
      await harness.store.recordItemLink({
        projectKey,
        fromKey: 'refused',
        toKey: 'refused-blocker',
        kind: 'depends_on',
        via: 'cli',
        by: { declared: 'maintainer' },
        byProof: 'declared',
        fromRun: null,
      });
      const refused = await createOnItem(harness, 'review', 'refused');
      await harness.store.claimPendingWorkflowRun(refused);
      await harness.store.completeWorkflowRun(
        refused,
        { duration_ms: 1 },
        itemStoppedMetadata('Blocked.', {
          refused: [
            {
              receiptId: 'receipt-1',
              bindingId: 'build',
              workflow: 'build',
              reason: 'inputs_unmapped',
              refusedAt: new Date().toISOString(),
            },
          ],
        }),
        { outcome: { kind: 'enum', value: 'blocked' } }
      );
      expect(await reads(refused)).toEqual({ state: 'waiting', stops: [] });
      await harness.store.recordItemMerge({
        projectKey,
        key: 'refused-blocker',
        change: 'https://example.test/pull/5',
        commit: null,
        at: new Date().toISOString(),
        via: 'cli',
        fromRun: null,
      });
      expect(await reads(refused)).toEqual({
        state: 'stopped',
        stops: [{ runId: refused, cancelled: undefined }],
      });
    } finally {
      await harness.close();
    }
  });

  test('an ended or merged item stands failed while attention lists its failure with an unknown outcome', async () => {
    const harness = await makeHarness();
    try {
      const deps = itemDeps(harness);
      const reads = async (runId: string) => {
        const { state, stops } = await standingAndStops(harness, runId);
        const read = await readItemOfRun(deps.queue, runId);
        return { state, runId: read?.standing.runId, stops: stops.map(stop => stop.runId) };
      };
      const failUnknown = async (key: string) => {
        const id = await createOnItem(harness, 'build', key);
        await harness.store.claimPendingWorkflowRun(id);
        await harness.store.failWorkflowRun(id, 'write timed out', {
          exitReason: 'outcome_unknown',
        });
        return id;
      };
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance', storage_key: null },
        ''
      );
      const itemId = async (key: string) =>
        (await harness.store.getItemRuns(projectKey, key))?.item.id ?? '';
      const endByOperator = async (key: string) => {
        await harness.store.recordItemEnd({
          itemId: await itemId(key),
          key,
          reason: 'Done by hand.',
          via: 'cli',
          by: null,
          byProof: null,
          fromRun: null,
        });
        expect(await harness.store.getHoldingItemEnd(await itemId(key))).toMatchObject({
          via: 'cli',
        });
      };

      // An operator's end: attention still lists the failure, so the item stands at it.
      // Abandoning the run closes the stop, and the end decides: at rest.
      const operatorEnded = await failUnknown('operator-ended');
      await endByOperator('operator-ended');
      expect(await reads(operatorEnded)).toEqual({
        state: 'failed',
        runId: operatorEnded,
        stops: [operatorEnded],
      });
      await harness.store.cancelWorkflowRun(operatorEnded);
      expect(await reads(operatorEnded)).toMatchObject({ state: 'resting', stops: [] });

      // An end a later run's outcome recorded: the item stands at the failed run, not the
      // ending one, until that run is abandoned and the engine's end finishes it.
      const engineEnded = await failUnknown('engine-ended');
      const ending = await createOnItem(harness, 'deliver', 'engine-ended');
      await harness.store.claimPendingWorkflowRun(ending);
      await harness.store.completeWorkflowRun(ending, { duration_ms: 1 }, undefined, {
        outcome: { kind: 'enum', value: 'close' },
        end: { reason: "Workflow 'deliver' ended the item with outcome 'close'", node: 'decide' },
      });
      expect(await harness.store.getHoldingItemEnd(await itemId('engine-ended'))).toMatchObject({
        via: 'engine',
      });
      expect(await reads(ending)).toEqual({
        state: 'failed',
        runId: engineEnded,
        stops: [engineEnded],
      });
      await harness.store.cancelWorkflowRun(engineEnded);
      expect(await reads(ending)).toMatchObject({ state: 'done', stops: [] });

      // Resuming the run also closes the stop, but it opens the item again rather than leaving
      // the end to decide (an end holds only while nothing was resumed since), so standing
      // reads the resumed run, not the end.
      const resumed = await failUnknown('resumed');
      await endByOperator('resumed');
      await harness.store.resumeWorkflowRun(resumed);
      expect(await harness.store.getHoldingItemEnd(await itemId('resumed'))).toBeNull();
      const afterResume = await reads(resumed);
      // No process owns the resumed run here, so attention asks about its owner instead
      // (`owner_lost`); a real resume reads `running`. Either way the failure is no stop.
      expect(await harness.store.getWorkflowRunStatus(resumed)).toBe('running');
      expect(afterResume).toMatchObject({ runId: resumed, stops: [] });

      // A merge does not settle it either: attention lists the failure past the merge.
      const merged = await failUnknown('merged');
      await harness.store.recordItemMerge({
        projectKey,
        key: 'merged',
        change: 'https://example.test/pull/3',
        commit: null,
        at: new Date().toISOString(),
        via: 'cli',
        fromRun: null,
      });
      expect(await reads(merged)).toEqual({ state: 'failed', runId: merged, stops: [merged] });
    } finally {
      await harness.close();
    }
  });
}
