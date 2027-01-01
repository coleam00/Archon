/**
 * Conformance for event retention on the SQL stores, run by the SQLite and PostgreSQL
 * integration tests: the disposable provider events of guarded runs past the window go from
 * the events table and the archive in bounded batches, and every other event, every read of
 * those runs and the event feed stay as they were. Then the cleanup of deleted runs: their
 * events go from both tables, and the event feed goes on.
 *
 * The fixtures name what goes and what stays by hand, not from the production list, so a
 * type wrongly added to that list fails here.
 */
import { randomUUID } from 'node:crypto';
import { expect, test } from 'bun:test';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { WorkflowStoreHarness } from '@archon/workflows/store-conformance';
import type { IDatabase } from './adapters/types';
import { sqlInList } from './sql-in-list';

type Harness = WorkflowStoreHarness & { db: IDatabase };

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

/** A `provider_event` row holding `event`, in the engine envelope. */
export function providerEvent(
  runId: string,
  event: Record<string, unknown>,
  seq = 0,
  attemptId = 'attempt-1'
) {
  return {
    workflow_run_id: runId,
    event_type: 'provider_event' as const,
    step_name: 'agent',
    data: { attemptId, seq, observedAt: new Date().toISOString(), event },
  };
}

/**
 * A streamed reply block after its attempt's first event: the kind of row retention deletes.
 * An attempt's first event (`seq` 0) stays whatever it is.
 */
export const replyChunk = (runId: string, seq = 1) =>
  providerEvent(runId, { type: 'agent_message_chunk', text: 'block' }, seq);

/** Run every batch of one pass, as the retention pass does; returns each batch's count. */
export function retentionPass(
  store: Pick<IWorkflowStore, 'deleteRunEventsPastRetention'>,
  days: number,
  limit = 1000
): Promise<number[]> {
  return retentionPassFrom(store, null, limit, days);
}

/** Run every batch of the sweep of deleted runs' events; returns how many rows went. */
async function sweep(
  store: Pick<IWorkflowStore, 'sweepDeletedRunEvents'>,
  limit: number
): Promise<number> {
  let removed = 0;
  let after: string | null = null;
  let batches = 0;
  do {
    const batch = await store.sweepDeletedRunEvents({ after, limit });
    if (batch.kind !== 'events') throw new Error('Expected a SQL store');
    removed += batch.events;
    after = batch.next;
    if (++batches > 200) throw new Error('Sweep did not reach the end');
  } while (after !== null);
  return removed;
}

/** The batches of a pass from `start` on. */
async function retentionPassFrom(
  store: Pick<IWorkflowStore, 'deleteRunEventsPastRetention'>,
  start: string | null,
  limit: number,
  days = 7
): Promise<number[]> {
  const batches: number[] = [];
  let after = start;
  do {
    const batch = await store.deleteRunEventsPastRetention(days, { after, limit });
    if (batch.kind !== 'events') throw new Error('Expected a SQL store');
    batches.push(batch.events);
    after = batch.next;
    // A pass that restarted instead of moving on would never end.
    if (batches.length > 200) throw new Error('Retention pass did not reach the end');
  } while (after !== null);
  return batches;
}

const sum = (batches: readonly number[]) => batches.reduce((total, n) => total + n, 0);

async function running(
  store: IWorkflowStore,
  input: Partial<Parameters<IWorkflowStore['createWorkflowRun']>[0]> = {}
): Promise<string> {
  const run = await store.createWorkflowRun({
    workflow_name: 'retention',
    user_message: '',
    ...input,
  });
  await store.claimPendingWorkflowRun(run.id);
  return run.id;
}

async function endLongAgo(harness: Harness, id: string): Promise<void> {
  await harness.store.completeWorkflowRun(id, { duration_ms: 1 }, undefined, {
    outcome: { kind: 'boolean', value: 'succeeded' },
  });
  await harness.backdate(id, {
    started_at: daysAgo(21),
    active_phase_started_at: daysAgo(21),
    completed_at: daysAgo(10),
  });
}

/** Results, answers, audit and progress records an ended run keeps. */
const KEPT_TYPES = [
  'workflow_notice',
  'integration_operation',
  'ask_answered',
  'writeback_applied',
  'script_tool_call',
  'workflow.checkout_shared',
  'workflow_cleanup_warning',
  'workflow_parse_warnings',
  'stall_message',
] as const;

/** Provider events that stay: tool calls, hooks and warnings are the run's record. */
const KEPT_PROVIDER_EVENTS = [
  { type: 'tool_call', toolCallId: 'call-1', name: 'Bash', title: 'ls' },
  {
    type: 'hook',
    hookId: 'hook-1',
    hookName: 'policy',
    hookEvent: 'PreToolUse',
    status: 'failed',
    exitCode: 2,
  },
  { type: 'warning', code: 'claude.retry', message: 'retried' },
] as const;

/** Rows older Archon versions wrote for provider activity; none is streamed text. */
const LEGACY_ROWS = [
  ['tool_called', { tool_name: 'Bash', tool_call_id: 'legacy-call' }],
  ['tool_completed', { tool_name: 'Bash', tool_call_id: 'legacy-call', output: 'ok' }],
  ['task_activity', { task_id: 'task-1', activity: 'started' }],
  [
    'hook_activity',
    {
      hook_id: 'legacy-hook',
      hook_name: 'policy',
      hook_event: 'PreToolUse',
      outcome: 'error',
      exit_code: 2,
    },
  ],
] as const;

/**
 * An attempt that opens with a heartbeat, which stays as the attempt's first event, then three
 * disposable rows, then one of every kept kind.
 */
async function writeEvents(harness: Harness, runId: string): Promise<void> {
  const { store, db } = harness;
  await store.createWorkflowEvent(providerEvent(runId, { type: 'heartbeat' }, 0));
  await store.createWorkflowEvent(replyChunk(runId, 1));
  await store.createWorkflowEvent(
    providerEvent(runId, { type: 'agent_thought_chunk', text: 'thinking' }, 2)
  );
  await store.createWorkflowEvent(providerEvent(runId, { type: 'heartbeat' }, 3));
  for (const [index, event] of KEPT_PROVIDER_EVENTS.entries())
    await store.createWorkflowEvent(providerEvent(runId, event, 4 + index));
  for (const event_type of KEPT_TYPES)
    await store.createWorkflowEvent({
      workflow_run_id: runId,
      event_type,
      data: event_type === 'workflow_parse_warnings' ? { warnings: ['unknown key'] } : {},
    });
  await store.persistWorkflowEvent({
    workflow_run_id: runId,
    event_type: 'node_retry_scheduled',
    step_name: 'agent',
    data: { retry_attempt: 1 },
  });
  await store.persistWorkflowEvent({
    workflow_run_id: runId,
    event_type: 'node_completed',
    step_name: 'agent',
    data: { node_output: 'the result' },
  });
  for (const [event_type, data] of LEGACY_ROWS)
    await db.query(
      `INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, step_name, data)
       VALUES ($1, $2, $3, 'agent', $4)`,
      [randomUUID(), runId, event_type, JSON.stringify(data)]
    );
}

/** The provider events the pass deletes, named here rather than read from production. */
const STREAMED = ['agent_message_chunk', 'agent_thought_chunk', 'heartbeat'] as const;

/** Whether the pass deletes a row, by the fixture's own reading of it. */
function disposable(event: { event_type: string; data: Record<string, unknown> }): boolean {
  const inner = event.data.event as { type?: unknown } | undefined;
  return (
    event.event_type === 'provider_event' &&
    event.data.seq !== 0 &&
    STREAMED.some(type => type === inner?.type)
  );
}

/** Delete events as an earlier cleanup did: the trigger moves them to the archive. */
async function archive(db: IDatabase, ids: readonly string[]): Promise<void> {
  const params: unknown[] = [];
  await db.query(
    `DELETE FROM remote_agent_workflow_events
      WHERE CAST(id AS TEXT) IN (${sqlInList(params, ids)})`,
    params
  );
}

async function archived(db: IDatabase, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const params: unknown[] = [];
  const result = await db.query<{ n: number | string }>(
    `SELECT COUNT(*) AS n FROM remote_agent_workflow_event_archive
      WHERE CAST(id AS TEXT) IN (${sqlInList(params, ids)})`,
    params
  );
  return Number(result.rows[0]?.n ?? 0);
}

/** Every id of `table` in `event_order`, the order batches examine them in. */
async function orderedIds(db: IDatabase, table: string): Promise<string[]> {
  const result = await db.query<{ id: string }>(
    `SELECT id FROM ${table} WHERE event_order IS NOT NULL ORDER BY event_order`
  );
  return result.rows.map(row => String(row.id));
}

/** Write a reply chunk on `runId` and move it to the archive; returns its id. */
async function archivedChunk(harness: Harness, runId: string, seq: number): Promise<string> {
  await harness.store.createWorkflowEvent(replyChunk(runId, seq));
  const id = (await harness.store.listWorkflowEvents(runId)).filter(disposable).at(-1)?.id ?? '';
  await archive(harness.db, [id]);
  return id;
}

export function describeSqlRunEventRetentionConformance(makeHarness: () => Promise<Harness>): void {
  test('event retention removes disposable provider events of guarded runs past the window for good', async () => {
    const harness = await makeHarness();
    try {
      const { store, db } = harness;
      // A run deleted earlier: its archive rows are not this pass's.
      const deleted = await running(store);
      await writeEvents(harness, deleted);
      await endLongAgo(harness, deleted);
      const deletedEvents = (await store.listWorkflowEvents(deleted)).map(event => event.id);
      expect((await store.deleteOldWorkflowRuns(7)).runs.map(run => run.id)).toEqual([deleted]);
      const start = await store.getWorkflowEventHead();

      const old = await running(store);
      const retired = await running(store);
      const recent = await running(store);
      const notEnded = await running(store);
      const parent = await running(store);
      await running(store, { parent_run_id: parent });
      const source = await running(store);
      for (const id of [old, retired, recent, notEnded, parent, source])
        await writeEvents(harness, id);
      for (const id of [old, retired, parent, source]) await endLongAgo(harness, id);
      // Started three weeks ago, ended yesterday: the window counts from its end.
      await store.completeWorkflowRun(recent, { duration_ms: 1 });
      await harness.backdate(recent, {
        started_at: daysAgo(21),
        active_phase_started_at: daysAgo(21),
        completed_at: daysAgo(1),
      });
      await harness.backdate(notEnded, { started_at: daysAgo(21), active_phase_started_at: null });
      await running(store, { adopted_from_run_id: source });
      // A run whose files were retired still loses its disposable events.
      expect((await store.retireRunFiles([retired], 7)).runIds).toEqual([retired]);
      // Rows an earlier cleanup moved to the archive while the run row stayed: a chunk of an
      // eligible run, a chunk of a run with a live sub-run, and a kept row.
      const oldChunk = await archivedChunk(harness, old, 99);
      const guardedChunk = await archivedChunk(harness, parent, 99);
      await store.createWorkflowEvent({ workflow_run_id: old, event_type: 'workflow_notice' });
      const notice = (await store.listWorkflowEvents(old)).at(-1)?.id ?? '';
      await archive(db, [notice]);
      // A type this build does not know, live and archived, and a legacy row from before
      // event order was recorded: retention deletes only what it names, so all three stay.
      const unknown = randomUUID();
      const unknownArchived = randomUUID();
      const unordered = randomUUID();
      for (const [id, type] of [
        [unknown, 'future_audit_record'],
        [unknownArchived, 'future_audit_record'],
        [unordered, 'tool_called'],
      ] as const)
        await db.query(
          `INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, step_name, data)
           VALUES ($1, $2, $3, 'agent', $4)`,
          [id, old, type, JSON.stringify({ record: id })]
        );
      await db.query('UPDATE remote_agent_workflow_events SET event_order = NULL WHERE id = $1', [
        unordered,
      ]);
      await archive(db, [unknownArchived]);

      const reads = async (id: string) => ({
        run: await store.getWorkflowRun(id),
        listed: (await store.listWorkflowRuns()).runs.find(run => run.id === id),
        resume: await store.getDagResumeSnapshot(id),
        providerHistory: await store.listProviderEvents(id),
      });
      const before = { old: await reads(old), retired: await reads(retired) };
      const eventsBefore = new Map(
        await Promise.all(
          [old, retired, recent, notEnded, parent, source].map(
            async id => [id, await store.listWorkflowEvents(id)] as const
          )
        )
      );
      const liveGone = [old, retired].flatMap(id =>
        (eventsBefore.get(id) ?? []).filter(disposable).map(event => event.id)
      );
      expect(liveGone).toHaveLength(6);
      const gone = [...liveGone, oldChunk];
      const head = await store.getWorkflowEventHead();
      // A position saved inside the rows the pass removes, and what the feed held after it.
      const feed = (await store.readWorkflowEventsAfter(start, { limit: 1000 })).events;
      const saved = feed.find(({ event }) => event.id === liveGone[0])?.cursor;
      expect(saved).toBeDefined();
      const after = feed.slice(feed.findIndex(({ cursor }) => cursor === saved) + 1);

      expect(await store.countRunEventsPastRetention(7)).toEqual({ kind: 'events', events: 7 });
      expect(sum(await retentionPass(store, 7, 5))).toBe(7);
      expect(await store.countRunEventsPastRetention(7)).toEqual({ kind: 'events', events: 0 });
      expect(sum(await retentionPass(store, 7, 5))).toBe(0);

      // The unknown types and the unordered legacy row are still there, payloads and all.
      const payloads = await db.query<{ id: string; data: unknown }>(
        `SELECT id, data FROM remote_agent_workflow_events WHERE id IN ($1, $2)
         UNION ALL
         SELECT id, data FROM remote_agent_workflow_event_archive WHERE CAST(id AS TEXT) = $3`,
        [unknown, unordered, unknownArchived]
      );
      expect(
        payloads.rows
          .map(row => ({
            id: String(row.id),
            record: (typeof row.data === 'string' ? JSON.parse(row.data) : row.data)?.record,
          }))
          .sort((a, b) => a.id.localeCompare(b.id))
      ).toEqual([unknown, unordered, unknownArchived].sort().map(id => ({ id, record: id })));

      // Gone from the events table and the archive. The kept archived row, the guarded
      // run's archived chunk and the archive rows of a deleted run stay.
      expect(await archived(db, gone)).toBe(0);
      expect(await archived(db, [notice, guardedChunk])).toBe(2);
      expect(await archived(db, deletedEvents)).toBe(deletedEvents.length);
      for (const id of [old, retired]) {
        const kept = (eventsBefore.get(id) ?? []).filter(event => !disposable(event));
        const remaining = await store.listWorkflowEvents(id);
        expect(remaining).toEqual(kept);
        expect(remaining.map(event => event.event_type)).toEqual(
          expect.arrayContaining<string>([
            ...KEPT_TYPES,
            ...LEGACY_ROWS.map(([type]) => type),
            'node_retry_scheduled',
            'node_completed',
            'workflow_completed',
          ])
        );
        expect(remaining.find(event => event.event_type === 'node_completed')?.data).toEqual({
          node_output: 'the result',
        });
        expect(
          remaining.find(event => event.event_type === 'workflow_parse_warnings')?.data
        ).toEqual({ warnings: ['unknown key'] });
      }
      // Run reads are the same as before, and provider history lost only the streamed text
      // and heartbeats: the current and the legacy failed PreToolUse hook are still served.
      for (const [id, read] of [
        [old, before.old],
        [retired, before.retired],
      ] as const) {
        const now = await reads(id);
        expect({ ...now, providerHistory: [] }).toEqual({ ...read, providerHistory: [] });
        expect(now.providerHistory).toEqual(
          read.providerHistory.filter(
            record =>
              record.seq === 0 || !STREAMED.includes(record.event.type as (typeof STREAMED)[number])
          )
        );
        const failedHooks = now.providerHistory.filter(
          record =>
            record.event.type === 'hook' &&
            record.event.status === 'failed' &&
            record.event.hookEvent === 'PreToolUse'
        );
        expect(failedHooks.map(record => record.attemptId).sort()).toEqual(['attempt-1', null]);
      }
      // Inside the window, not ended, with a live sub-run or a live continuation: untouched.
      for (const id of [recent, notEnded, parent, source])
        expect(await store.listWorkflowEvents(id)).toEqual(eventsBefore.get(id) ?? []);

      // The feed: a saved position reads the events that remain, in order, with no error;
      // both failed hooks and the cleanup warning are among them.
      expect(await store.getWorkflowEventHead()).toBe(head);
      const page = await store.readWorkflowEventsAfter(saved ?? head, { limit: 1000 });
      expect(page.events).toEqual(after.filter(({ event }) => !gone.includes(event.id)));
      const oldEvents = page.events
        .filter(({ event }) => event.workflow_run_id === old)
        .map(({ event }) => event);
      expect(oldEvents.map(event => event.event_type)).toEqual(
        expect.arrayContaining(['workflow_cleanup_warning', 'hook_activity'])
      );
      expect(
        oldEvents.some(
          event => (event.data.event as { type?: string } | undefined)?.type === 'hook'
        )
      ).toBe(true);
      expect(
        await rejection(store.deleteRunEventsPastRetention(7, { after: null, limit: 0 }))
      ).toBeInstanceOf(Error);
      expect(
        await rejection(store.deleteRunEventsPastRetention(7, { after: 'elsewhere', limit: 5 }))
      ).toBeInstanceOf(Error);
    } finally {
      await harness.close();
    }
  });

  test('a batch examines at most its limit of the events table, and deletes only what it examined', async () => {
    const harness = await makeHarness();
    try {
      const { store, db } = harness;
      const old = await running(store);
      for (let seq = 1; seq <= 3; seq++) {
        await store.createWorkflowEvent(replyChunk(old, seq));
        await store.createWorkflowEvent({ workflow_run_id: old, event_type: 'workflow_notice' });
      }
      await endLongAgo(harness, old);
      const table = await orderedIds(db, 'remote_agent_workflow_events');
      const chunks = (await store.listWorkflowEvents(old)).filter(disposable).map(e => e.id);
      const examined = table.slice(0, 4);

      const first = await store.deleteRunEventsPastRetention(7, { after: null, limit: 4 });
      expect(first).toMatchObject({
        kind: 'events',
        events: chunks.filter(id => examined.includes(id)).length,
      });
      const left = (await store.listWorkflowEvents(old)).map(event => event.id);
      expect(chunks.filter(id => left.includes(id))).toEqual(
        chunks.filter(id => !examined.includes(id))
      );
    } finally {
      await harness.close();
    }
  });

  test('a saved provider-history cursor reaches a later attempt after its own attempt was compacted', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const old = await running(store);
      // The first attempt streamed only text and heartbeats; the retry ran a hook that failed.
      for (const [seq, event] of [
        [0, { type: 'agent_message_chunk', text: 'first' }],
        [1, { type: 'heartbeat' }],
        [2, { type: 'agent_message_chunk', text: 'more' }],
      ] as const)
        await store.createWorkflowEvent(providerEvent(old, event, seq, 'attempt-1'));
      await store.createWorkflowEvent(
        providerEvent(old, { type: 'agent_message_chunk', text: 'retry' }, 0, 'attempt-2')
      );
      await store.createWorkflowEvent(
        providerEvent(
          old,
          {
            type: 'hook',
            hookId: 'hook-2',
            hookName: 'policy',
            hookEvent: 'PreToolUse',
            status: 'failed',
            exitCode: 2,
          },
          1,
          'attempt-2'
        )
      );
      await endLongAgo(harness, old);
      // A console that read the first attempt to its end saved this cursor.
      const hooksAfterCursor = async () =>
        (
          await store.listProviderEvents(old, {
            stepName: 'agent',
            after: { attemptId: 'attempt-1', seq: 2 },
          })
        )
          .filter(record => record.event.type === 'hook')
          .map(record => record.attemptId);

      expect(await hooksAfterCursor()).toEqual(['attempt-2']);
      // Each attempt's first event stays; the first attempt's later text and heartbeat go.
      expect(sum(await retentionPass(store, 7))).toBe(2);
      expect(await hooksAfterCursor()).toEqual(['attempt-2']);
    } finally {
      await harness.close();
    }
  });

  test('batches step through the archive a limit at a time, past rows they keep', async () => {
    const harness = await makeHarness();
    try {
      const { store, db } = harness;
      // First an archived chunk of a run that has not ended, so the pass passes it by.
      const late = await running(store);
      const lateChunk = await archivedChunk(harness, late, 1);
      // Most of the archive belongs to a run deleted earlier, which no batch deletes.
      const deleted = await running(store);
      for (let seq = 0; seq < 12; seq++) await store.createWorkflowEvent(replyChunk(deleted, seq));
      await endLongAgo(harness, deleted);
      // `late` has not ended, so the sweep keeps it.
      expect((await store.deleteOldWorkflowRuns(7)).runs.map(run => run.id)).toEqual([deleted]);
      // Then three disposable rows of an eligible run, in the archive only.
      const old = await running(store);
      const chunks: string[] = [];
      for (let seq = 1; seq <= 3; seq++) chunks.push(await archivedChunk(harness, old, seq));
      await endLongAgo(harness, old);
      const kept = await store.listWorkflowEvents(old);

      // Two rows a batch: every window of the events table, the empty window that ends it,
      // and every window of the archive before the first chunk remove nothing.
      const live = (await orderedIds(db, 'remote_agent_workflow_events')).length;
      const archive = await orderedIds(db, 'remote_agent_workflow_event_archive');
      const firstChunk = archive.findIndex(id => chunks.includes(id));
      const windowStart = firstChunk - (firstChunk % 2);
      const inWindow = archive.slice(windowStart, windowStart + 2);
      const batches: number[] = [];
      let after: string | null = null;
      do {
        const batch = await store.deleteRunEventsPastRetention(7, { after, limit: 2 });
        if (batch.kind !== 'events') throw new Error('Expected a SQL store');
        batches.push(batch.events);
        after = batch.next;
      } while (after !== null && batches.at(-1) === 0);
      expect(batches.slice(0, -1)).toEqual(
        Array(Math.ceil(live / 2) + 1 + windowStart / 2).fill(0)
      );
      // The first batch that deletes takes only the chunks of its window.
      expect(batches.at(-1)).toBe(chunks.filter(id => inWindow.includes(id)).length);
      const remaining = chunks.filter(id => !inWindow.includes(id));
      expect(await archived(db, remaining)).toBe(remaining.length);

      // The run whose chunk the pass already passed ends now. The rest of this pass does not
      // go back for it: a batch deletes only from the rows it examines, after its position.
      await endLongAgo(harness, late);
      const rest = await retentionPassFrom(store, after, 2);
      expect(sum(rest) + (batches.at(-1) ?? 0)).toBe(3);
      expect(await archived(db, chunks)).toBe(0);
      expect(await archived(db, [lateChunk])).toBe(1);
      expect(await store.listWorkflowEvents(old)).toEqual(kept);
      // The next pass starts from the beginning and takes it.
      expect(sum(await retentionPass(store, 7, 2))).toBe(1);
      expect(await archived(db, [lateChunk])).toBe(0);
    } finally {
      await harness.close();
    }
  });

  test('a cleanup of old runs leaves none of their events, nor what earlier cleanups left, and the feed goes on', async () => {
    const harness = await makeHarness();
    try {
      const { store, db } = harness;
      const start = await store.getWorkflowEventHead();
      const rowsOf = async (runs: readonly string[]): Promise<number> => {
        const params: unknown[] = [];
        const list = sqlInList(params, runs);
        const result = await db.query<{ n: number | string }>(
          `SELECT COUNT(*) AS n FROM (
             SELECT workflow_run_id FROM remote_agent_workflow_events
             UNION ALL
             SELECT workflow_run_id FROM remote_agent_workflow_event_archive) stored
            WHERE workflow_run_id IN (${list})`,
          params
        );
        return Number(result.rows[0]?.n ?? 0);
      };
      // A run an earlier cleanup deleted, with one event from before event order was recorded.
      const earlier = await running(store);
      for (let seq = 1; seq <= 3; seq++) await store.createWorkflowEvent(replyChunk(earlier, seq));
      await endLongAgo(harness, earlier);
      expect((await store.deleteOldWorkflowRuns(7)).runs.map(run => run.id)).toEqual([earlier]);
      await db.query(
        `UPDATE remote_agent_workflow_event_archive SET event_order = NULL
          WHERE event_order = (SELECT MIN(event_order) FROM remote_agent_workflow_event_archive)`
      );

      const old = await running(store);
      for (let seq = 1; seq <= 3; seq++) await store.createWorkflowEvent(replyChunk(old, seq));
      await archivedChunk(harness, old, 4);
      await endLongAgo(harness, old);
      // A run that stays, with a row in each table.
      const kept = await running(store);
      const keptChunk = await archivedChunk(harness, kept, 1);
      await store.createWorkflowEvent({ workflow_run_id: kept, event_type: 'workflow_notice' });

      // A follower stopped inside the rows that go.
      const feed = (await store.readWorkflowEventsAfter(start, { limit: 1000 })).events;
      const saved = feed.find(({ event }) => event.workflow_run_id === old)?.cursor;
      if (saved === undefined) throw new Error('Expected an event of the old run');
      const ofKept = feed.filter(({ event }) => event.workflow_run_id === kept);

      const stored = await rowsOf([earlier, old]);
      expect(await store.countDeletedRunEvents(7)).toEqual({ kind: 'events', events: stored });
      expect((await store.deleteOldWorkflowRuns(7)).runs.map(run => run.id)).toEqual([old]);
      expect(await sweep(store, 2)).toBe(stored);

      expect(await rowsOf([earlier, old])).toBe(0);
      expect(await archived(db, [keptChunk])).toBe(1);
      expect((await store.readWorkflowEventsAfter(saved, { limit: 1000 })).events).toEqual(ofKept);
      expect(await store.countDeletedRunEvents(7)).toEqual({ kind: 'events', events: 0 });
    } finally {
      await harness.close();
    }
  });

  test('the newest event of the store outlives its deleted run, so its position is not given again', async () => {
    const harness = await makeHarness();
    try {
      const { store, db } = harness;
      const old = await running(store);
      await endLongAgo(harness, old);
      const head = await store.getWorkflowEventHead();
      const counted = await store.countDeletedRunEvents(7);
      expect((await store.deleteOldWorkflowRuns(7)).runs.map(run => run.id)).toEqual([old]);
      expect(counted).toEqual({ kind: 'events', events: await sweep(store, 100) });
      // What a schema rebuild reads once the sequence table is lost.
      const left = await db.query('SELECT id FROM remote_agent_workflow_event_archive');
      expect(left.rows).toHaveLength(1);

      const next = await running(store);
      await store.createWorkflowEvent({ workflow_run_id: next, event_type: 'workflow_notice' });
      const after = (await store.readWorkflowEventsAfter(head, { limit: 10 })).events;
      expect(after.map(({ event }) => event.event_type)).toContain('workflow_notice');
      // Now a newer event holds the highest position, and the row goes.
      expect(await sweep(store, 100)).toBe(1);
    } finally {
      await harness.close();
    }
  });

  test('a tree of old runs larger than one delete step goes whole, and no sub-run is left without its parent', async () => {
    const harness = await makeHarness();
    try {
      const { store, db } = harness;
      const parent = await running(store);
      const children: string[] = [];
      for (let n = 0; n < 11; n++) children.push(await running(store, { parent_run_id: parent }));
      // The oldest sub-run has a sub-run too, the newest run: the order is by depth, not by age.
      const grandchild = await running(store, { parent_run_id: children[0] });
      for (const id of [grandchild, ...children, parent]) await endLongAgo(harness, id);
      // The second step fails, as it does when another process holds the database.
      const withTransaction = db.withTransaction.bind(db);
      let steps = 0;
      db.withTransaction = async work => {
        if (++steps === 2) throw new Error('database is locked');
        return withTransaction(work);
      };
      let first;
      try {
        first = await store.deleteOldWorkflowRuns(7);
      } finally {
        db.withTransaction = withTransaction;
      }
      expect(first.failure?.message).toContain('database is locked');
      const gone = first.runs.map(run => run.id);
      expect(gone.length).toBeGreaterThan(0);
      for (const id of [parent, ...children, grandchild].filter(id => !gone.includes(id)))
        expect((await store.getWorkflowRun(id))?.parent_run_id ?? null).toBe(
          id === parent ? null : id === grandchild ? (children[0] ?? '') : parent
        );

      const rest = await store.deleteOldWorkflowRuns(7);
      expect(rest.failure).toBeUndefined();
      expect([...gone, ...rest.runs.map(run => run.id)].sort()).toEqual(
        [parent, ...children, grandchild].sort()
      );
    } finally {
      await harness.close();
    }
  });
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error
  );
}
