/**
 * The attention feed's conformance fixtures: every surface (core called directly, the CLI,
 * HTTP) runs them from `runOperatorConformance` and must return the same batch, or the same
 * refusal, for the same install. The install is shared with the other fixtures, so each case
 * reads what changed against a cursor it took itself, not the whole set.
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { askItemRef } from '@archon/workflows/attention-item-refs';
import { readAttentionQueueItem, type AttentionQueueItem } from '@archon/workflows/attention-queue';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import type { ItemAsk } from '@archon/workflows/schemas/item-ask';
import { encodeFeedCursor } from './attention-feed-cursor';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';

const ASK: ItemAsk = {
  question: 'Ship on Friday?',
  context: 'The release can go out this week or next.',
  options: [
    { id: 'friday', does: 'Ship this week.', cost: 'A weekend on call.' },
    { id: 'monday', does: 'Ship next week.', cost: 'Three days later.' },
  ],
  recommendation: { option: 'monday', why: 'Nobody is on call this weekend.' },
  artifacts: [],
};

type Batch =
  | {
      outcome: 'changed';
      cursor: string;
      items: AttentionQueueItem[];
      open: string[];
      degraded?: unknown[];
    }
  | { outcome: 'timeout'; cursor: string };

/** The attention feed's fixtures, over the install `host` opens. */
export function attentionFeedConformance(host: ConformanceHost): void {
  describe('attention feed', () => {
    let items = 0;
    /** A run on a fresh item, claimed so it can pause or complete. */
    async function runningRun(workflow: string): Promise<string> {
      items += 1;
      const run = await host.store.createWorkflowRun({
        workflow_name: workflow,
        user_message: '',
        codebase_id: host.codebaseId,
        item_key: `feed-${String(items)}`,
      });
      await host.store.claimPendingWorkflowRun(run.id);
      return run.id;
    }

    /** The ref of the one ask a completed run left. */
    async function openAsk(): Promise<string> {
      const runId = await runningRun('plan');
      await host.store.completeWorkflowRun(runId, { duration_ms: 1 }, undefined, { asks: [ASK] });
      const ask = (await host.store.listOpenItemAsks()).find(
        entry => !isAttentionDegraded(entry) && entry.runId === runId
      );
      if (ask === undefined || isAttentionDegraded(ask)) throw new Error('the ask did not open');
      return askItemRef(ask.id);
    }

    /** A run paused at a `wait: attention`, and the ref the queue lists it under. */
    async function pausedWait(): Promise<{ runId: string; ref: string }> {
      const runId = await runningRun('build');
      await host.store.pauseWorkflowRunForWait(
        runId,
        {
          owner: 'node',
          nodeId: 'decide',
          kind: 'attention',
          form: 'select',
          options: [{ id: 'apply' }, { id: 'discard' }],
          pauseId: 'decide-1',
          waitingSince: new Date().toISOString(),
          message: 'Apply the changes?',
        },
        { kind: 'started', stepName: 'decide' }
      );
      const item = await readAttentionQueueItem(host.deps.queue, runId);
      if (item === null || item === undefined) throw new Error('the wait is not in the queue');
      return { runId, ref: item.ref };
    }

    async function feed(input: Record<string, unknown>): Promise<Batch> {
      const outcome = await host.call('attentionFeed', input);
      if (!outcome.ok) throw new Error(`refused: ${JSON.stringify(outcome.refusal)}`);
      return outcome.result as Batch;
    }

    /** The current set's cursor, with no wait. */
    async function cursorNow(scope: Record<string, unknown> = {}): Promise<string> {
      return (await feed(scope)).cursor;
    }

    /** The batch since `after`, which must have changed, read at once. */
    async function changedSince(
      after: string,
      scope: Record<string, unknown> = {}
    ): Promise<Extract<Batch, { outcome: 'changed' }>> {
      const batch = await feed({ ...scope, after, timeout: 0 });
      if (batch.outcome !== 'changed') throw new Error('nothing changed');
      return batch;
    }

    const refs = (batch: Extract<Batch, { outcome: 'changed' }>) => batch.items.map(i => i.ref);

    test('without a cursor the batch is every open item, and the same cursor then times out', async () => {
      const ref = await openAsk();
      const first = await feed({});
      if (first.outcome !== 'changed') throw new Error('a batch without a cursor always changed');
      expect(refs(first)).toContain(ref);
      expect(first.open).toEqual(refs(first));
      // Nothing in the install changed, whatever kinds it holds: no item digests differently.
      expect(await feed({ after: first.cursor, timeout: 0 })).toEqual({
        outcome: 'timeout',
        cursor: first.cursor,
      });
    });

    test('a new ask is delivered once', async () => {
      const after = await cursorNow();
      const ref = await openAsk();
      const batch = await changedSince(after);
      expect(batch.items).toEqual([expect.objectContaining({ ref, message: ASK.question })]);
      expect(batch.open).toContain(ref);
      expect(await feed({ after: batch.cursor, timeout: 0 })).toMatchObject({
        outcome: 'timeout',
      });
    });

    test('a label and a priority on an open item each deliver it again', async () => {
      const { ref } = await pausedWait();
      const after = await cursorNow();
      expect(await host.call('attentionLabel', { ref, set: { lane: 'feed' } })).toMatchObject({
        ok: true,
      });
      const labeled = await changedSince(after);
      expect(labeled.items).toEqual([expect.objectContaining({ ref, labels: { lane: 'feed' } })]);
      const item = labeled.items[0]?.item;
      if (item === undefined) throw new Error('the wait has no item');
      await host.store.setItemPriority({ projectKey: item.projectKey, key: item.key });
      const prioritized = await changedSince(labeled.cursor);
      expect(prioritized.items).toEqual([expect.objectContaining({ ref, priority: true })]);
      // A label filter selects as the list does.
      const filtered = await feed({ label: { lane: 'feed' } });
      if (filtered.outcome !== 'changed') throw new Error('unreachable');
      expect(refs(filtered)).toEqual([ref]);
    });

    test("a project scope delivers its own project's asks and not another's", async () => {
      const { createCodebase } = await import('../db/codebases');
      const other = (
        await createCodebase({ name: 'feed-other', default_cwd: join(host.home, 'feed-other') })
      ).id;
      const elsewhere = await cursorNow({ project: other });
      const here = await cursorNow({ project: host.codebaseId });
      const ref = await openAsk();
      expect(await feed({ after: elsewhere, project: other, timeout: 0 })).toMatchObject({
        outcome: 'timeout',
      });
      expect(refs(await changedSince(here, { project: host.codebaseId }))).toEqual([ref]);
      expect(await host.call('attentionFeed', { project: other, all: true })).toEqual({
        ok: false,
        refusal: { code: 'input_invalid', message: expect.any(String) },
      });
    });

    // A project key no codebase has is refused too: a mistyped key must not read as empty.
    test.each(['no-such-project', 'acme/no-such-project'])(
      'a project that names nothing is unknown_project: %s',
      async project => {
        expect(await host.call('attentionFeed', { project })).toEqual({
          ok: false,
          refusal: { code: 'unknown_project', message: expect.any(String) },
        });
      }
    );

    test('a withdrawn ask is absent from the open refs', async () => {
      const ref = await openAsk();
      const after = await cursorNow();
      expect(await host.call('attentionWithdraw', { ref })).toMatchObject({ ok: true });
      const batch = await changedSince(after);
      // Its item stops, as an item does whose last ask closed unanswered.
      expect(batch.items).toEqual([expect.objectContaining({ kind: 'stopped' })]);
      expect(refs(batch)).not.toContain(ref);
      expect(batch.open).not.toContain(ref);
    });

    test('a usage limit pause, which opens with no event, is delivered', async () => {
      const after = await cursorNow();
      const runId = await runningRun('build');
      await host.store.pauseWorkflowRunForWait(
        runId,
        {
          owner: 'node',
          nodeId: 'implement',
          kind: 'quota',
          pauseId: 'limit-1',
          waitingSince: new Date().toISOString(),
          resumeAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        { kind: 'started', stepName: 'implement' }
      );
      const batch = await changedSince(after);
      expect(batch.items).toEqual([
        expect.objectContaining({
          kind: 'usage_limit',
          run: expect.objectContaining({ id: runId }),
        }),
      ]);
    });

    test('a cursor that does not parse, or another install signed, is cursor_invalid', async () => {
      const refused: SurfaceOutcome = {
        ok: false,
        // How to get a new cursor differs by surface: the CLI and HTTP read the feed again
        // without after, MCP calls attention_list (its own test pins that).
        refusal: {
          code: 'cursor_invalid',
          message: expect.stringContaining('not one this install handed out'),
        },
      };
      expect(await host.call('attentionFeed', { after: 'not-a-cursor' })).toEqual(refused);
      const foreign = encodeFeedCursor(
        { seed: 's', entries: [{ ref: 'x', digest: 'y' }] },
        randomBytes(32)
      );
      expect(await host.call('attentionFeed', { after: foreign, timeout: 0 })).toEqual(refused);
    });

    test('an item whose run stops reading stays open, and the row is reported degraded', async () => {
      const { runId, ref } = await pausedWait();
      const after = await cursorNow();
      // A row whose origin does not decode reads as degraded, as an older or damaged row can.
      const { getDatabase } = await import('../db/connection');
      const setOrigin = (origin: string | null) =>
        getDatabase().query('UPDATE remote_agent_workflow_runs SET origin = $1 WHERE id = $2', [
          origin,
          runId,
        ]);
      const origin = (
        await getDatabase().query<{ origin: string | null }>(
          'SELECT origin FROM remote_agent_workflow_runs WHERE id = $1',
          [runId]
        )
      ).rows[0]?.origin;
      await setOrigin('[]');
      try {
        // Unreadable is not closed: nothing changed.
        expect(await feed({ after, timeout: 0 })).toMatchObject({ outcome: 'timeout' });
        const ask = await openAsk();
        const batch = await changedSince(after);
        expect(refs(batch)).toEqual([ask]);
        expect(batch.open).toContain(ref);
        expect(batch.degraded).toContainEqual({
          type: 'degraded',
          reason: 'run_unreadable',
          runId,
        });
      } finally {
        await setOrigin(origin ?? null);
      }
    });

    test('a wait returns as soon as an ask opens, before its timeout', async () => {
      const after = await cursorNow();
      const started = Date.now();
      const waiting = feed({ after, timeout: 5 });
      await new Promise(resolve => setTimeout(resolve, 100));
      const ref = await openAsk();
      const batch = await waiting;
      expect(batch).toMatchObject({ outcome: 'changed' });
      if (batch.outcome === 'changed') expect(refs(batch)).toEqual([ref]);
      expect(Date.now() - started).toBeLessThan(5000);
    });
  });
}
