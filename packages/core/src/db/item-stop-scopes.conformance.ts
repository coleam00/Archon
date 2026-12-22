/**
 * Conformance for the scoped stopped-item read on the SQL stores, run by the SQLite and
 * PostgreSQL integration tests: a scope reads the stops the whole read would list among its
 * named runs and its named items' last steps, an attention watch reads the run history only at
 * its snapshot and sweep, and a change reaches the stops it can show or hide through the queue's
 * dependency rule (`itemsAffectedBy`), work orders however nested.
 */
import { expect, spyOn, test } from 'bun:test';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import { watchAttentionQueue, type AttentionStreamLine } from '@archon/workflows/attention-watch';
import { itemsAffectedBy } from '@archon/workflows/work-order';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import { watchSource } from '../operations/attention-queue';
import { answerAttentionItem } from '../operations/attention-items';
import {
  ask,
  completeWithAsks,
  itemDeps,
  openRefs,
  operator,
  type Harness,
} from './item-asks.conformance';
import { completeOnItem, createOnItem, failOnItem } from './item-stops.conformance';
import { ATTENTION_SEQUENCE_ADVANCE_SQL } from './adapters/attention-sequence-sql';

/**
 * Tick the watch until `reads` has seen `count` reads. A quiet watch reads only when the
 * attention sequence moves, so each turn moves it with no write a reader sees, as the host's
 * observer does.
 */
async function ticked(harness: Harness, reads: { mock: { calls: unknown[] } }, count: number) {
  while (reads.mock.calls.length < count) {
    await harness.db.query(ATTENTION_SEQUENCE_ADVANCE_SQL[harness.db.dialect]);
    await Bun.sleep(20);
  }
}

export function describeSqlItemStopScopeConformance(makeHarness: () => Promise<Harness>): void {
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
      await ticked(harness, reads, 4);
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
      { name: 'conformance', default_cwd: '/conformance', storage_key: null },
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
        byProof: 'declared',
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
      await ticked(harness, reads, 3);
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
        { name: 'conformance', default_cwd: '/conformance', storage_key: null },
        ''
      );
      await harness.store.recordItemLink({
        projectKey,
        fromKey: 'pr-3',
        toKey: 'pr-4',
        kind: 'depends_on',
        via: 'cli',
        by: { declared: 'maintainer' },
        byProof: 'declared',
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

  test("a changed child run reaches its root's item", async () => {
    const harness = await makeHarness();
    try {
      const stop = await completeOnItem(harness, 'review', 'blocked', 'Blocked.', 'pr-5');
      const child = await harness.store.createWorkflowRun({
        workflow_name: 'writer',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        parent_run_id: stop,
      });
      const itemId = (await harness.store.getWorkflowRun(stop))?.item_id ?? '';
      expect(itemId).not.toBe('');
      expect(await harness.store.getWorkflowRunItemIds([child.id])).toEqual([itemId]);
      // A child's event, such as its resume, can reopen its root's item, so the read reaches it.
      const read =
        (await itemDeps(harness).queue.itemsWithoutRun?.({ shown: [], changed: [child.id] })) ?? [];
      expect(read).toContainEqual(expect.objectContaining({ ref: `stopped:${stop}` }));
    } finally {
      await harness.close();
    }
  });

  test("a watch read checks a shown stop's dependencies from active links only", async () => {
    const harness = await makeHarness();
    const links = spyOn(harness.store, 'listItemLinks');
    try {
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance', storage_key: null },
        ''
      );
      const byCli = {
        via: 'cli',
        by: { declared: 'maintainer' },
        byProof: 'declared',
        fromRun: null,
      } as const;
      // pr-1 once depended on pr-3, and depends on pr-2, which is done.
      const ended = await harness.store.recordItemLink({
        projectKey,
        fromKey: 'pr-1',
        toKey: 'pr-3',
        kind: 'depends_on',
        ...byCli,
      });
      await harness.store.withdrawItemLink({ linkId: ended.link.id, projectKey, ...byCli });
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
        { name: 'conformance', default_cwd: '/conformance', storage_key: null },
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
            byProof: 'declared',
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
      await harness.store.withdrawItemLink({
        linkId: ended.id,
        projectKey,
        via: 'cli',
        by: { declared: 'maintainer' },
        byProof: 'declared',
        fromRun: null,
      });
      expect(await affected(b)).toEqual([a, b].sort());
      expect(await affected()).toEqual([]);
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

  test('a scoped read lists a cancelled run, and an asking run once its asks close, as the whole read does', async () => {
    const harness = await makeHarness();
    try {
      const ids = async (scope?: { runs: string[]; items: string[] }): Promise<unknown[]> =>
        (await harness.store.listStoppedItemRuns(scope)).map(run => 'id' in run && run.id);
      const cancelled = await createOnItem(harness, 'build', 'pr-1');
      await harness.store.cancelWorkflowRun(cancelled);
      expect(await ids({ runs: [cancelled], items: [] })).toEqual([cancelled]);

      const asked = await completeWithAsks(harness, [ask('Keep the flag?')], { item: 'pr-2' });
      expect(await ids({ runs: [asked], items: [] })).toEqual([]);
      const [ref] = await openRefs(harness);
      await answerAttentionItem(
        itemDeps(harness),
        ref ?? '',
        { choose: ['keep'] },
        operator,
        'cli'
      );
      expect(await ids({ runs: [asked], items: [] })).toEqual([asked]);
      expect(await ids()).toEqual([cancelled, asked]);
    } finally {
      await harness.close();
    }
  });
}
