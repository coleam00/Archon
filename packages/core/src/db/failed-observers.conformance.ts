/**
 * Conformance for failed runs that observe their item, on the SQL stores: attention lists each
 * as `observer_failed` until something closes it, and the item stands where its steps put it
 * throughout. Runs follow each other at once, so on SQLite they share one second.
 */
import { expect, test } from 'bun:test';
import {
  listAttentionQueue,
  readAttentionQueueItemByRef,
  type AttentionQueueItem,
} from '@archon/workflows/attention-queue';
import { watchAttentionQueue, type AttentionStreamLine } from '@archon/workflows/attention-watch';
import { readItemOfRun } from '@archon/workflows/item-read';
import { answerAttentionItem } from '../operations/attention-items';
import { watchSource } from '../operations/attention-queue';
import { itemDeps, operator, type Harness } from './item-asks.conformance';
import { completeOnItem, createOnItem, failOnItem } from './item-stops.conformance';

/** Claim and fail the pending run `runId`. */
async function failObserving(
  { store }: Harness,
  runId: string,
  options?: Parameters<Harness['store']['failWorkflowRun']>[2]
): Promise<string> {
  await store.claimPendingWorkflowRun(runId);
  await store.failWorkflowRun(runId, 'the provider refused the request', options);
  return runId;
}

/** Fail a new run of `workflow` that observes item `key`. */
async function observe(harness: Harness, workflow = 'inspect', key = 'pr-7'): Promise<string> {
  return failObserving(harness, await createOnItem(harness, workflow, key, true));
}

async function listed(harness: Harness): Promise<AttentionQueueItem[]> {
  return (await listAttentionQueue(itemDeps(harness).queue)).flatMap(item =>
    'kind' in item ? [item] : []
  );
}

async function failures(harness: Harness): Promise<string[]> {
  return (await listed(harness)).flatMap(item =>
    item.kind === 'observer_failed' ? [item.failedIn.runId] : []
  );
}

export function describeSqlFailedObserverConformance(makeHarness: () => Promise<Harness>): void {
  const withHarness = (name: string, body: (harness: Harness) => Promise<void>): void => {
    test(name, async () => {
      const harness = await makeHarness();
      try {
        await body(harness);
      } finally {
        await harness.close();
      }
    });
  };

  withHarness('a failed observing run is listed and takes no answer', async harness => {
    const deps = itemDeps(harness);
    const failed = await observe(harness);
    const ref = `observer-failed:${failed}`;
    const [item, ...others] = await listed(harness);
    expect(others).toEqual([]);
    expect(item).toMatchObject({
      kind: 'observer_failed',
      ref,
      item: { key: 'pr-7' },
      pausedAt: expect.any(String),
      failedIn: { runId: failed, workflow: 'inspect' },
      failed: { error: 'the provider refused the request' },
      checkout: '/conformance',
    });
    expect(await readAttentionQueueItemByRef(deps.queue, ref)).toEqual({ kind: 'found', item });
    expect(
      await answerAttentionItem(deps, ref, { choose: ['again'] }, operator, 'cli')
    ).toMatchObject({ kind: 'takes_no_answer', item: { ref } });
  });

  withHarness('it neither moves its item nor hides a stop on it', async harness => {
    // At rest after a completed step, and stopped by a failed one.
    const rested = await completeOnItem(harness, 'deliver', 'landed', undefined, 'pr-1');
    const stopped = await failOnItem(harness, 'build', 'pr-2');
    const standing = async (runId: string) =>
      (await readItemOfRun(itemDeps(harness).queue, runId))?.standing;
    const before = [await standing(rested), await standing(stopped)];
    expect(before).toMatchObject([
      { state: 'resting', runId: rested },
      { state: 'failed', runId: stopped },
    ]);
    const onRested = await observe(harness, 'inspect', 'pr-1');
    const onStopped = await observe(harness, 'inspect', 'pr-2');
    expect(await failures(harness)).toEqual([onRested, onStopped]);
    expect([await standing(rested), await standing(stopped)]).toEqual(before);
    expect((await listed(harness)).map(item => item.ref)).toContain(`stopped:${stopped}`);
  });

  withHarness('only a later run of its own workflow on its item closes it', async harness => {
    const failed = await observe(harness);
    await observe(harness, 'inspect', 'pr-8');
    await createOnItem(harness, 'audit', 'pr-7', true);
    await createOnItem(harness, 'deliver');
    expect(await failures(harness)).toContain(failed);

    // The next run closes it from its creation on, and by completing lists nothing itself.
    const next = await createOnItem(harness, 'inspect', 'pr-7', true);
    expect(await failures(harness)).not.toContain(failed);
    await harness.store.claimPendingWorkflowRun(next);
    await harness.store.completeWorkflowRun(next, { duration_ms: 1 });
    expect(await failures(harness)).toHaveLength(1);

    // Deleting the run that closed it does not open it again, also beside a failed run whose
    // stored metadata does not parse (text on SQLite; PostgreSQL stores no such value).
    const { getDatabaseType } = await import('./connection');
    const broken = await failOnItem(harness, 'build', 'pr-9');
    const setMetadata = (metadata: string) =>
      harness.db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
        metadata,
        broken,
      ]);
    if (getDatabaseType() === 'sqlite') await setMetadata('{');
    const { deleteWorkflowRun } = await import('./workflow-run-writes');
    await deleteWorkflowRun(next);
    await setMetadata('{}');
    expect(await failures(harness)).not.toContain(failed);
    expect(await failures(harness)).toHaveLength(1);
  });

  withHarness(
    'a resume or an abandon closes it, and failing again lists it again',
    async harness => {
      const { store } = harness;
      const failed = await observe(harness);
      await store.resumeWorkflowRun(failed);
      expect(await failures(harness)).toEqual([]);
      await store.failWorkflowRun(failed, 'again');
      expect(await failures(harness)).toEqual([failed]);
      await store.cancelWorkflowRun(failed);
      expect(await failures(harness)).toEqual([]);
    }
  );

  withHarness('an item that is done lists none', async harness => {
    const failed = await observe(harness);
    const itemId = (await harness.store.getWorkflowRun(failed))?.item_id ?? '';
    expect(await failures(harness)).toEqual([failed]);
    await harness.store.recordItemEnd({
      itemId,
      key: 'pr-7',
      reason: 'Not needed.',
      via: 'cli',
      by: { declared: 'maintainer' },
      fromRun: null,
    });
    expect(await failures(harness)).toEqual([]);
  });

  withHarness(
    'a run with no recorded fact, a scheduled resume or an unknown outcome is not listed',
    async harness => {
      const { store } = harness;
      const old = await observe(harness, 'inspect', 'pr-1');
      await store.updateWorkflowRun(old, { metadata: { observer_failed: null } });
      const scheduled = await observe(harness, 'inspect', 'pr-2');
      const resumeAt = new Date(Date.now() + 60_000).toISOString();
      await store.updateWorkflowRun(scheduled, {
        metadata: {
          scheduled_resume: {
            reason: 'quota',
            attempt: 1,
            maxAttempts: 3,
            resumeAt,
            deadlineAt: resumeAt,
          },
        },
      });
      // It stays the stop it already was.
      const unknown = await failObserving(
        harness,
        await createOnItem(harness, 'inspect', 'pr-3', true),
        { exitReason: 'outcome_unknown' }
      );
      // Only `true` is the fact.
      const other = await observe(harness, 'inspect', 'pr-4');
      await store.updateWorkflowRun(other, { metadata: { observer_failed: 'yes' } });
      expect((await listed(harness)).map(item => item.ref)).toEqual([`stopped:${unknown}`]);
    }
  );

  withHarness(
    'a watch shows the failure, keeps it open between sweeps and closes it once',
    async harness => {
      const lines: AttentionStreamLine[] = [];
      const reads: unknown[] = [];
      const source = watchSource(itemDeps(harness).queue);
      const watch = await watchAttentionQueue(
        harness.store,
        {
          ...source,
          itemsWithoutRun: async scope => {
            const read = (await source.itemsWithoutRun?.(scope)) ?? [];
            reads.push(scope);
            return read;
          },
        },
        line => {
          lines.push(line);
        },
        { scope: { kind: 'all' }, pollIntervalMs: 5 }
      );
      const until = async (done: () => boolean): Promise<void> => {
        for (let waited = 0; waited < 2000 && !done(); waited += 5) await Bun.sleep(5);
        expect(done()).toBe(true);
      };
      const about = (ref: string): string[] =>
        lines.flatMap(line =>
          (line.type === 'attention' && line.item.ref === ref) ||
          (line.type === 'resolved' && line.ref === ref)
            ? [line.type]
            : []
        );
      try {
        const failed = await observe(harness);
        const ref = `observer-failed:${failed}`;
        await until(() => about(ref).length > 0);
        // Quiet ticks name the shown run, so none of them reads the entry as closed.
        const seen = reads.length;
        await until(() => reads.length >= seen + 3);
        expect(reads.at(-1)).toEqual({ shown: [failed], changed: [] });
        expect(about(ref)).toEqual(['attention']);
        await createOnItem(harness, 'inspect', 'pr-7', true);
        await until(() => about(ref).length > 1);
        expect(about(ref)).toEqual(['attention', 'resolved']);
      } finally {
        await watch.close();
      }
    }
  );
}
