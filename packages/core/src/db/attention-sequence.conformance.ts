/**
 * Conformance for the attention sequence on the SQL stores, run by the SQLite and PostgreSQL
 * integration tests: every counted table carries its triggers, a committed write advances the
 * sequence, a heartbeat and an update that changes nothing do not, and a rolled-back write
 * wakes nobody (SQLite's row rolls back with it; PostgreSQL drops its NOTIFY). On SQLite alone,
 * the tables the attention readers read are exactly the counted and the excluded ones.
 */
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { expect, test } from 'bun:test';
import { readAttentionList } from '@archon/workflows/attention-queue';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
} from '@archon/workflows/store-conformance';
import { operatorAttentionQueue } from '../operations/attention-queue';
import { createWorkflowHostStore } from '../workflows/sql-host';
import {
  ATTENTION_SEQUENCE_EXCLUDED_TABLES,
  ATTENTION_SEQUENCE_READ_SQL,
  ATTENTION_SEQUENCE_TABLES,
} from './adapters/attention-sequence-sql';
import { ATTENTION_NOTIFY_PAYLOAD, WORKFLOW_EVENT_NOTIFY_CHANNEL } from './adapters/types';
import type { DbNotificationListener } from './adapters/types';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { RUN_ENDED_SOURCE_ACTOR } from '@archon/workflows/schemas/resource-start';
import { ask, completeWithAsks, type Harness } from './item-asks.conformance';
import { checks, completeWithWaits, HEAD } from './item-waits.conformance';
import { completeOnItem, createOnItem, failOnItem } from './item-stops.conformance';
import { starts } from './start-limits.conformance';

async function sequence(harness: Harness): Promise<number> {
  const { rows } = await harness.db.query<{ value: string | number }>(
    ATTENTION_SEQUENCE_READ_SQL[harness.db.dialect]
  );
  return Number(rows[0]?.value);
}

/** How many attention notifications `write` caused on PostgreSQL. */
async function notified(harness: Harness, write: () => Promise<unknown>): Promise<number> {
  let count = 0;
  const unlisten = await (harness.db as typeof harness.db & DbNotificationListener).listen(
    WORKFLOW_EVENT_NOTIFY_CHANNEL,
    payload => {
      if (payload === ATTENTION_NOTIFY_PAYLOAD) count += 1;
    },
    () => undefined
  );
  try {
    await write().catch(() => undefined);
    await Bun.sleep(200);
    return count;
  } finally {
    unlisten();
  }
}

/** The attention triggers each counted table carries, as `table:trigger`. */
async function triggers(harness: Harness): Promise<string[]> {
  const sql =
    harness.db.dialect === 'sqlite'
      ? "SELECT tbl_name AS tbl, name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'archon_attention_%'"
      : `SELECT c.relname AS tbl, t.tgname AS name FROM pg_trigger t
           JOIN pg_class c ON c.oid = t.tgrelid WHERE t.tgname LIKE 'archon_attention_%'`;
  const { rows } = await harness.db.query<{ tbl: string; name: string }>(sql);
  return rows.map(row => `${row.tbl}:${row.name}`).sort();
}

export function describeSqlAttentionSequenceConformance(makeHarness: () => Promise<Harness>): void {
  test('every counted table carries the attention triggers', async () => {
    const harness = await makeHarness();
    try {
      const names =
        harness.db.dialect === 'sqlite'
          ? (table: string) =>
              ['delete', 'insert', 'update'].map(e => `archon_attention_${table}_${e}`)
          : () => ['archon_attention_sequence', 'archon_attention_sequence_update'];
      expect(await triggers(harness)).toEqual(
        ATTENTION_SEQUENCE_TABLES.flatMap(({ table }) =>
          names(table).map(n => `${table}:${n}`)
        ).sort()
      );
    } finally {
      await harness.close();
    }
  });

  // Each write here touches one attention table and no run row, so the expectation comes from
  // the write: an item it changes must wake a waiter, whatever the table list says.
  test('closing one ask of several, setting a hold and withdrawing waits each advance it', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const askRun = await completeWithAsks(harness, [ask('Keep the flag?'), ask('Drop it?')]);
      const waitRun = await completeWithWaits(harness, [checks(HEAD)]);
      const advancedBy = async (write: () => Promise<unknown>): Promise<boolean> => {
        const before = await sequence(harness);
        await write();
        return (await sequence(harness)) > before;
      };

      const [first] = (await store.listOpenItemAsks()).filter(
        entry => !isAttentionDegraded(entry) && entry.runId === askRun
      );
      if (first === undefined || isAttentionDegraded(first)) throw new Error('no ask opened');
      expect(
        await advancedBy(() =>
          store.withdrawItemAsk({
            askId: first.id,
            via: 'cli',
            by: null,
            byProof: null,
            fromRun: null,
          })
        )
      ).toBe(true);
      expect(
        await advancedBy(() =>
          store.setHold({ target: { scope: 'install' }, setBy: 'maintainer', reason: null })
        )
      ).toBe(true);
      expect(await advancedBy(() => store.withdrawItemWaits(waitRun))).toBe(true);
    } finally {
      await harness.close();
    }
  });

  test('a committed write advances the sequence; a heartbeat, a write of the same values and a rollback do not', async () => {
    const harness = await makeHarness();
    try {
      const { db, store } = harness;
      let seen = await sequence(harness);
      const advanced = async (): Promise<boolean> => {
        const now = await sequence(harness);
        const moved = now > seen;
        seen = now;
        return moved;
      };

      const run = await store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
      });
      expect(await advanced()).toBe(true);
      await store.updateWorkflowActivity(run.id);
      expect(await advanced()).toBe(false);
      await store.recordOwnerSeen(run.id);
      expect(await advanced()).toBe(false);
      await db.query(
        'UPDATE remote_agent_workflow_runs SET tracker_settled_end = $2, push_settled_end = $2 WHERE id = $1',
        [run.id, '2027-01-01T00:00:00.000Z']
      );
      expect(await advanced()).toBe(false);

      await db.query('UPDATE remote_agent_codebases SET name = name WHERE id = $1', [
        CONFORMANCE_CODEBASE_ID,
      ]);
      expect(await advanced()).toBe(false);
      const rename = (name: string) => () =>
        db.query('UPDATE remote_agent_codebases SET name = $1 WHERE id = $2', [
          name,
          CONFORMANCE_CODEBASE_ID,
        ]);
      const rolledBack = (): Promise<unknown> =>
        db.withTransaction(async query => {
          await query("UPDATE remote_agent_codebases SET name = 'rolled-back' WHERE id = $1", [
            CONFORMANCE_CODEBASE_ID,
          ]);
          throw new Error('rolled back');
        });
      if (db.dialect === 'sqlite') {
        await expect(rolledBack()).rejects.toThrow('rolled back');
        expect(await advanced()).toBe(false);
        await rename('renamed')();
      } else {
        expect(await notified(harness, rolledBack)).toBe(0);
        // One notification per transaction, however many rows it wrote.
        expect(
          await notified(harness, () =>
            db.withTransaction(async query => {
              await query("UPDATE remote_agent_codebases SET name = 'renamed' WHERE id = $1", [
                CONFORMANCE_CODEBASE_ID,
              ]);
              await query(
                "UPDATE remote_agent_codebases SET name = 'renamed-twice' WHERE id = $1",
                [CONFORMANCE_CODEBASE_ID]
              );
            })
          )
        ).toBe(1);
        await advanced();
        await rename('renamed')();
      }
      expect(await advanced()).toBe(true);

      await completeWithAsks(harness, [ask('Keep the flag?')]);
      expect(await advanced()).toBe(true);
      await db.query('DELETE FROM remote_agent_workflow_runs WHERE id = $1', [run.id]);
      expect(await advanced()).toBe(true);
    } finally {
      await harness.close();
    }
  });
}

/**
 * SQLite only: the tables a statement reads, from its bytecode. bun:sqlite has no authorizer
 * hook, so each statement is compiled with `EXPLAIN` on a handle of its own and every
 * `OpenRead` of the main schema is mapped through `sqlite_master` to its table; an index
 * maps to the table it indexes, a view to its base tables. Parameters stay unbound: the
 * plan does not depend on their values.
 */
function tablesRead(file: string, statements: readonly string[]): Map<string, string> {
  const db = new Database(file, { readonly: true });
  try {
    const tables = new Map(
      db
        .query<{ rootpage: number; tbl_name: string }, []>(
          'SELECT rootpage, tbl_name FROM sqlite_master WHERE rootpage > 0'
        )
        .all()
        .map(row => [row.rootpage, row.tbl_name])
    );
    const read = new Map<string, string>();
    for (const sql of statements)
      for (const op of db
        .query<{ opcode: string; p2: number; p3: number }, []>(`EXPLAIN ${sql}`)
        .all())
        if (op.opcode === 'OpenRead' && op.p3 === 0) {
          const table = tables.get(op.p2);
          if (table === undefined) throw new Error(`root page ${op.p2} names no table: ${sql}`);
          if (!read.has(table)) read.set(table, sql);
        }
    return read;
  } finally {
    db.close();
  }
}

/** The SQL every query `harness.db` runs while `read` runs, in or out of a transaction. */
async function recorded(harness: Harness, read: () => Promise<unknown>): Promise<string[]> {
  const { db } = harness;
  const statements: string[] = [];
  // The unbound methods, to put back; the bound ones, to forward to.
  const { query: ownQuery, withTransaction: ownTransaction } = db;
  const query = ownQuery.bind(db);
  const withTransaction = ownTransaction.bind(db);
  db.query = <T>(sql: string, params?: unknown[]) => {
    statements.push(sql);
    return query<T>(sql, params);
  };
  db.withTransaction = (fn, options) =>
    withTransaction(
      inner =>
        fn(<U>(sql: string, params?: unknown[]) => {
          statements.push(sql);
          return inner<U>(sql, params);
        }),
      options
    );
  try {
    await read();
    return statements;
  } finally {
    db.query = ownQuery;
    db.withTransaction = ownTransaction;
  }
}

export function describeSqliteAttentionReadTablesConformance(
  makeHarness: () => Promise<Harness>
): void {
  test('every table the attention readers read is counted by the attention sequence or excluded', async () => {
    const harness = await makeHarness();
    try {
      // A scratch home: the host's source reads and writes trigger and waker files there.
      await harness.setResourceCapacity('resource', 1);
      const seeded = await seedEveryReader(harness);
      const [main] = (
        await harness.db.query<{ file: string }>(
          "SELECT file FROM pragma_database_list WHERE name = 'main'"
        )
      ).rows;
      if (main === undefined) throw new Error('no main database file');

      const source = operatorAttentionQueue(
        harness.store,
        createWorkflowHostStore().isolation,
        'wakes_none'
      );
      const statements = await recorded(harness, async () => {
        await readAttentionList(source, {
          scope: { kind: 'all' },
          labels: {},
          order: { by: 'age' },
        });
        // The watch's scoped read of the items no run holds reads stops its own way.
        await source.itemsWithoutRun?.({ shown: seeded, changed: seeded });
      });
      const read = tablesRead(main.file, [...new Set(statements)]);
      const classified = [...ATTENTION_SEQUENCE_TABLES, ...ATTENTION_SEQUENCE_EXCLUDED_TABLES].map(
        ({ table }) => table
      );
      expect(
        [...read].flatMap(([table, sql]) => (classified.includes(table) ? [] : [{ table, sql }]))
      ).toEqual([]);
      // And every classified table is read: the fixture reaches each reader, so a recording that
      // saw nothing fails, and so does a table no reader reads any more.
      expect(classified.filter(table => !read.has(table))).toEqual([]);
    } finally {
      await harness.close();
    }
  });
}

/**
 * Something for each attention reader to find, so each issues its statements: a run paused
 * for an answer in a checkout, an ask and a wait a completed run left, a stopped and a failed
 * step, a failed run that observes its item, a start refused at its limit, a start a run's end
 * refused because its binding cannot start (listed on its item, with its standing there) and
 * a start queued behind a running one, and an item that waits for another one to land, whose
 * recorded change is then looked for, and a message its rule refused, whose content may be kept.
 * Returns the runs, for the watch's scoped read.
 */
async function seedEveryReader(harness: Harness): Promise<string[]> {
  const { store } = harness;
  const paused = await store.createWorkflowRun({
    workflow_name: 'plan',
    user_message: '',
    codebase_id: CONFORMANCE_CODEBASE_ID,
    origin: { conversationId: CONFORMANCE_CONVERSATION_ID },
    item_key: 'issue-2',
    working_path: '/conformance/issue-2',
  });
  await store.claimPendingWorkflowRun(paused.id);
  await store.pauseWorkflowRunForWait(
    paused.id,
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
  const observing = await createOnItem(harness, 'watch', 'pr-9', true);
  await store.claimPendingWorkflowRun(observing);
  await store.failWorkflowRun(observing, 'the watch failed');
  const { start } = starts(harness);
  const once = { limit: { name: 'once', starts: 1 } };
  const admitted = (await start('pr-10', once)).result;
  if (admitted?.status !== 'admitted') throw new Error(`Expected admitted: ${admitted?.status}`);
  await store.claimPendingWorkflowRun(admitted.runId);
  await store.completeWorkflowRun(admitted.runId, { duration_ms: 1 });
  const refused = (await start('pr-10', once)).result;
  if (refused?.status !== 'refused') throw new Error(`Expected refused: ${refused?.status}`);
  // A start held running and one queued behind it: the drain decision reads the slot.
  const running = (await start('pr-12', {})).result;
  if (running?.status !== 'admitted') throw new Error(`Expected admitted: ${running?.status}`);
  const queued = (await start('pr-13', {})).result;
  if (queued?.status !== 'queued') throw new Error(`Expected queued: ${queued?.status}`);
  const held = paused.item_id === null ? null : await store.getItem(paused.item_id);
  if (held === null) throw new Error('The paused run has no item');
  const { projectKey } = held;
  await store.recordItemTitle({ projectKey, key: 'pr-15', title: 'Awaited' });
  await store.setCondition({
    target: { scope: 'item', projectKey, key: 'pr-14' },
    until: { kind: 'item_landed', key: 'pr-15' },
    setBy: 'stage',
    reason: null,
  });
  const failed = await failOnItem(harness, 'build', 'pr-11');
  const handedOff = randomUUID();
  await store.acceptStartReceipt({
    receipt: {
      id: handedOff,
      sourceInstanceId: 'run-ended',
      deliveryId: failed,
      contentDigest: handedOff,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: { source: RUN_ENDED_SOURCE_ACTOR, id: failed },
      itemKey: 'pr-11',
    },
    outcome: 'unmatched',
    bindings: [],
    evaluatedBindings: [
      {
        bindingId: 'next',
        bindingRevision: null,
        status: 'rejected',
        reason: 'the binding cannot start',
        refused: {
          workflow: 'next',
          reason: 'inputs_unmapped',
          binding: { file: 'next.json', reason: 'reads an undeclared input', fix: 'declare it' },
        },
      },
    ],
  });
  const message = randomUUID();
  await store.acceptStartReceipt({
    receipt: {
      id: message,
      sourceInstanceId: 'pager',
      deliveryId: message,
      contentDigest: message,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
    },
    outcome: 'unmatched',
    bindings: [],
    evaluatedBindings: [
      {
        bindingId: 'alerts',
        bindingRevision: null,
        status: 'rejected',
        reason: 'did not fit',
        fault: { kind: 'unnamed' },
      },
    ],
  });
  return [
    paused.id,
    running.runId,
    await completeWithAsks(harness, [ask('Keep the flag?')]),
    await completeWithWaits(harness, [checks(HEAD)]),
    await completeOnItem(harness, 'review', 'blocked', 'needs a human', 'pr-8'),
    failed,
    observing,
    admitted.runId,
  ];
}
