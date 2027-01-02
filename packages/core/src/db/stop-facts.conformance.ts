/**
 * Conformance for what attention shows beside a stop (`@archon/workflows/stop-facts`), run by the
 * SQLite and PostgreSQL integration tests: what else failed or was refused in the project within
 * the window, whatever became of it since, and the run that caused the stop with what it handed
 * over. The number of statements does not follow the number of stops.
 */
import { expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { registerSecret } from '@archon/paths/credential-redaction';
import { type AttentionQueueItem, listAttentionQueue } from '@archon/workflows/attention-queue';
import { watchAttentionQueue, type AttentionStreamLine } from '@archon/workflows/attention-watch';
import { readEndedRuns } from '@archon/workflows/run-ended-list';
import {
  RESOURCE_START_METADATA_KEY,
  RUN_ENDED_SOURCE_ACTOR,
  type ResourceStartBindingIntent,
} from '@archon/workflows/schemas/resource-start';
import { returnedSummaryMetadata } from '@archon/workflows/schemas/returned-summary';
import type { CausingRun } from '@archon/workflows/schemas/stop-facts';
import { type StopSubject, readStopFacts } from '@archon/workflows/stop-facts';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import type { IWorkflowStore } from '@archon/workflows/store';
import { feedEntry } from '../operations/attention-feed-cursor';
import { watchSource } from '../operations/attention-queue';
import { itemDeps, type Harness } from './item-asks.conformance';
import { createOnItem, failOnItem } from './item-stops.conformance';
import { starts } from './start-limits.conformance';

const MISSING = "fatal: path 'stages/land.md' exists on disk, but not in 'f00d'";
const UNREADABLE = 'error: unable to read sha1 file of stages/land.md (beef)';
const MINUTE = 60_000;

type WithFacts = Extract<AttentionQueueItem, { kind: 'stopped' | 'run_failed' | 'refused_start' }>;

export function describeSqlStopFactsConformance(makeHarness: () => Promise<Harness>): void {
  /** When the stop of each case ended: an hour ago, so that nothing else of the case is near it. */
  const stopAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 60 * MINUTE);
  const after = (minutes: number): Date => new Date(stopAt.getTime() + minutes * MINUTE);

  const stored = ({ db }: Harness, at: Date): string =>
    db.dialect === 'sqlite' ? at.toISOString().replace('T', ' ').slice(0, 19) : at.toISOString();

  /** A run that failed on item `key` with `error`, `minutes` after the stop. */
  const failed = async (harness: Harness, key: string, error: string, minutes = 0) => {
    const id = await createOnItem(harness, 'build', key);
    await harness.store.claimPendingWorkflowRun(id);
    await harness.store.failWorkflowRun(id, error);
    await harness.backdate(id, { completed_at: after(minutes) });
    return id;
  };

  /** A run that completed on item `key`, whose end caused a start of `w` there, `eventInputs` given. */
  const causedStart = async (
    harness: Harness,
    key: string,
    eventInputs: ResourceStartBindingIntent['eventInputs'] = {},
    summary = 'Done.'
  ) => {
    const cause = await createOnItem(harness, 'check', key);
    await harness.store.claimPendingWorkflowRun(cause);
    await harness.store.completeWorkflowRun(
      cause,
      { duration_ms: 1 },
      returnedSummaryMetadata(summary),
      { outcome: { kind: 'enum', value: 'approved' } }
    );
    const actor = { source: RUN_ENDED_SOURCE_ACTOR, id: cause };
    return { cause, start: await starts(harness).claimed(key, { eventInputs }, actor) };
  };

  /** A start the end of a run caused on item `key`, refused `minutes` after the stop. */
  const refused = async (harness: Harness, key: string, minutes: number) => {
    const { cause, start } = await causedStart(harness, key);
    await refuse(harness, start);
    await harness.db.query(
      'UPDATE remote_agent_start_receipt_bindings SET refused_at = $1 WHERE receipt_id = $2',
      [stored(harness, after(minutes)), start.receiptId]
    );
    return { cause, receiptId: start.receiptId };
  };
  const refuse = async (
    { store }: Harness,
    start: Awaited<ReturnType<typeof causedStart>>['start']
  ) => {
    const done = await store.failStartBindingPreparation({
      ...start,
      error: UNREADABLE,
      refusal: 'launch_preparation_failed',
      problem: UNREADABLE,
    });
    if (!done) throw new Error('Expected the start refused');
  };

  /** The entry attention lists for the stop run `runId` left, or for the start of receipt `runId`. */
  const entryOf = async (harness: Harness, id: string, store?: IWorkflowStore) => {
    const entry = (await listAttentionQueue(itemDeps(harness, store).queue)).find(
      (item): item is WithFacts =>
        'kind' in item &&
        ((item.kind === 'stopped' && item.stoppedIn.runId === id) ||
          (item.kind === 'refused_start' && item.start.receiptId === id))
    );
    if (entry?.facts === undefined) throw new Error(`No facts beside ${id}`);
    return { ...entry, facts: entry.facts };
  };

  test('a stop shows what else failed or was refused in its project around then, and the list that holds all of it', async () => {
    const harness = await makeHarness();
    try {
      const { store, db } = harness;
      const stop = await failed(harness, 'landing', MISSING);
      const before = await failed(harness, 'before', UNREADABLE, -5);
      const launch = await createOnItem(harness, 'build', 'launch');
      await store.failWorkflowRun(launch, UNREADABLE, { exitReason: 'launch_failed' });
      await harness.backdate(launch, { completed_at: after(-1) });
      const open = await refused(harness, 'open', 1);
      const replaced = await refused(harness, 'replaced', 2);
      // A later run of its workflow stands in for it, which closes the refusal and moves `updated_at`.
      await createOnItem(harness, 'w', 'replaced');
      const closed = await db.query<{ replaced_at: unknown }>(
        'SELECT replaced_at FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1',
        [replaced.receiptId]
      );
      expect(closed.rows[0]?.replaced_at).not.toBeNull();
      // An older binary stored no time of its own for a refusal.
      const older = await refused(harness, 'older', 0);
      await db.query(
        'UPDATE remote_agent_start_receipt_bindings SET refused_at = NULL, updated_at = $1 WHERE receipt_id = $2',
        [stored(harness, after(3)), older.receiptId]
      );

      // Outside the window, and in another project within it.
      await failed(harness, 'early', 'too early', -6);
      await failed(harness, 'late', 'too late', 6);
      await refused(harness, 'refused-late', 6);
      const other = randomUUID();
      await db.query(
        "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'other', '/other')",
        [other]
      );
      const elsewhere = await failed(harness, 'elsewhere', 'another project', 1);
      const startElsewhere = await refused(harness, 'start-elsewhere', 1);
      await db.query('UPDATE remote_agent_workflow_runs SET codebase_id = $1 WHERE id = $2', [
        other,
        elsewhere,
      ]);
      await db.query(
        'UPDATE remote_agent_start_receipt_bindings SET codebase_id = $1 WHERE receipt_id = $2',
        [other, startElsewhere.receiptId]
      );

      const { around, unread } = (await entryOf(harness, stop)).facts;
      expect(unread).toEqual([]);
      expect(around).toMatchObject({
        from: after(-5).toISOString(),
        to: after(5).toISOString(),
        total: 5,
        stops: [
          { kind: 'run_failed', runId: before, item: 'before', error: UNREADABLE },
          { runId: launch, item: 'launch', error: 'launch failed before the first node' },
          { kind: 'refused_start', receiptId: open.receiptId, workflow: 'w', item: 'open' },
          { receiptId: replaced.receiptId, at: after(2).toISOString() },
          { receiptId: older.receiptId, at: after(3).toISOString() },
        ],
      });
      for (const nearby of around?.stops.slice(2) ?? []) expect(nearby.error).toContain(UNREADABLE);

      // One more, as near as the nearest: the farthest leaves the stop, the count keeps it.
      const sixth = await failed(harness, 'sixth', UNREADABLE);
      const six = (await entryOf(harness, stop)).facts.around;
      expect(six?.total).toBe(6);
      expect(six?.stops).toHaveLength(5);
      expect(JSON.stringify(six?.stops)).not.toContain(before);
      const all = await readEndedRuns(
        store,
        {
          since: new Date(six?.from ?? ''),
          until: new Date(six?.to ?? ''),
          codebaseId: CONFORMANCE_CODEBASE_ID,
          limit: 20,
          ending: { kind: 'failed' },
        },
        () => null
      );
      expect(all.runs.map(run => run.id).sort()).toEqual([stop, before, launch, sixth].sort());
      expect(all).toMatchObject({ total: 4, refusedTotal: 3 });
      expect(all.refusedStarts?.map(start => start.receiptId)).toEqual([
        older.receiptId,
        replaced.receiptId,
        open.receiptId,
      ]);
    } finally {
      await harness.close();
    }
  });

  test('a stop shows the run that caused it with its outcome, its summary and an input it handed over empty', async () => {
    const harness = await makeHarness();
    try {
      const secret = `conformance-${randomUUID()}`;
      registerSecret(secret);
      const inputs = { branch: '', pr: 12, note: `uses ${secret}` };
      const summary = `All the work has landed with ${secret}.`;
      const causedBy = (runId: string, start: CausingRun['start']) => ({
        start,
        how: 'run_ended' as const,
        runId,
        workflow: 'check',
        status: 'completed' as const,
        outcome: 'approved',
        error: null,
        summary: expect.stringContaining('All the work has landed'),
        inputs: expect.arrayContaining([
          { name: 'branch', value: '' },
          { name: 'pr', value: '12' },
        ]),
      });

      const ran = await causedStart(harness, 'ran', inputs, summary);
      const launch = starts(harness).launch();
      const { receiptId, bindingId } = ran.start;
      launch.run.metadata = { [RESOURCE_START_METADATA_KEY]: { receiptId, bindingId } };
      const admitted = await harness.store.completeStartBindingPreparation({
        ...ran.start,
        launch,
      });
      if (admitted?.status !== 'admitted') throw new Error('Expected the start admitted');
      await harness.store.claimPendingWorkflowRun(admitted.runId);
      await harness.store.failWorkflowRun(admitted.runId, 'origin has no branch ""');
      const failedRun = (await entryOf(harness, admitted.runId)).facts;
      expect(failedRun.causedBy).toEqual([causedBy(ran.cause, null)]);

      const notRun = await causedStart(harness, 'not-run', inputs, summary);
      await refuse(harness, notRun.start);
      // The refusal shows on the stop of the run that caused it.
      const refusedStart = (await entryOf(harness, notRun.cause)).facts;
      const named = { startId: expect.any(String), receiptId: notRun.start.receiptId };
      expect(refusedStart.causedBy).toEqual([
        causedBy(notRun.cause, { ...named, bindingId: 'binding', workflow: 'w' }),
      ]);

      expect(JSON.stringify([failedRun, refusedStart])).not.toContain(secret);
    } finally {
      await harness.close();
    }
  });

  test('a stop is listed when what is beside it cannot be read, and names the part', async () => {
    const harness = await makeHarness();
    try {
      const stop = await failed(harness, 'landing', MISSING);
      const broken = async () => {
        throw new Error('the database is busy');
      };
      const entry = await entryOf(harness, stop, { ...harness.store, listFailedRunMarks: broken });
      expect(entry).toMatchObject({
        failed: { error: MISSING },
        facts: { around: null, causedBy: [], unread: ['around'] },
      });
    } finally {
      await harness.close();
    }
  });

  test('as many statements read what is beside twenty stops as beside two', async () => {
    const harness = await makeHarness();
    try {
      const subjects: StopSubject[] = [];
      for (let index = 0; index < 20; index += 1) {
        // Each has failures and refusals of others near it, and a run that caused it.
        const { receiptId } = await refused(harness, `item-${String(index)}`, -2 * index);
        const start = { receiptId, bindingId: 'binding' };
        subjects.push({
          codebaseId: CONFORMANCE_CODEBASE_ID,
          at: null,
          runId: await failed(harness, `failed-${String(index)}`, UNREADABLE, -2 * index),
          failed: true,
          refused: [start],
        });
      }
      const query = spyOn(harness.db, 'query');
      const statements = async (stops: readonly StopSubject[]) => {
        query.mockClear();
        const facts = await readStopFacts(harness.store, stops);
        for (const { around, causedBy } of facts) {
          expect(new Set(around?.stops.map(({ kind }) => kind)).size).toBe(2);
          expect(causedBy).toHaveLength(1);
        }
        return query.mock.calls.length;
      };
      try {
        expect(await statements(subjects)).toBe(await statements(subjects.slice(0, 2)));
      } finally {
        query.mockRestore();
      }
    } finally {
      await harness.close();
    }
  });

  test('a failure that joins a burst sends no stop again that the stream or the feed already sent', async () => {
    const harness = await makeHarness();
    const lines: AttentionStreamLine[] = [];
    const stop = await failOnItem(harness, 'land', 'landing');
    const shown = await entryOf(harness, stop);
    const watch = await watchAttentionQueue(
      harness.store,
      watchSource(itemDeps(harness).queue),
      line => {
        lines.push(line);
      },
      { scope: { kind: 'all' }, pollIntervalMs: 5 }
    );
    const sent = (runId: string): number =>
      lines.filter(
        line =>
          line.type === 'attention' &&
          line.item.kind === 'stopped' &&
          line.item.stoppedIn.runId === runId
      ).length;
    try {
      const joins = await failOnItem(harness, 'build', 'joins');
      for (let waited = 0; waited < 5000 && sent(joins) === 0; waited += 10) await Bun.sleep(10);
      expect([sent(joins), sent(stop)]).toEqual([1, 1]);
      const now = await entryOf(harness, stop);
      expect([shown.facts.around?.total, now.facts.around?.total]).toEqual([0, 1]);
      expect(feedEntry(now).digest).toBe(feedEntry(shown).digest);
    } finally {
      await watch.close();
      await harness.close();
    }
  });
}
