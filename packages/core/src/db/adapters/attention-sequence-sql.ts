/**
 * The install's attention sequence: a value that every write to a row an attention reader
 * reads advances, from any process and any binary that writes the database. The triggers here
 * are its writers, with one more: a host's attention observer advances it when what it
 * observes changes (`../attention-observers.ts`, through {@link ATTENTION_SEQUENCE_ADVANCE_SQL}).
 * The watcher in `../attention-sequence.ts` is its only reader. It carries
 * no item content: it only says that the attention list may have changed, and the list read
 * says what did. The counted tables hold every start, hold and run row too, so the server also
 * takes a move as the cue that the console's lists of runs and starts may have changed.
 *
 * SQLite keeps it in a one-row table, advanced in the writer's transaction. PostgreSQL keeps it
 * in a sequence and announces each advance with NOTIFY, which is delivered only if the writer
 * commits. A row counter there would be locked from a transaction's first counted write to its
 * commit, serializing every writer; deferring that update to commit would leave trigger events
 * pending when a schema convergence writes a counted table and then alters it, which
 * PostgreSQL refuses. A sequence is neither: it advances when the writer first writes, before
 * commit, and a rolled-back write advances it too, so a read of it is only the wake where
 * LISTEN is not to be had.
 */
import type { Database } from 'bun:sqlite';
import { prepareAll } from './sqlite-statements';
import type { IDatabase } from './types';
import { ATTENTION_NOTIFY_PAYLOAD, WORKFLOW_EVENT_NOTIFY_CHANNEL } from './types';

/** The SQLite table and the PostgreSQL sequence that hold the value. */
export const ATTENTION_SEQUENCE = 'remote_agent_attention_sequence';

/** A counted table, and the columns whose change alone does not count, if any. */
interface CountedTable {
  table: string;
  ignores?: readonly string[];
}

/**
 * The tables the attention readers read: the queue (`listAttentionQueue` in
 * `@archon/workflows/attention-queue`), the items no run holds
 * (`@archon/workflows/queue-items-without-run`) and the host's source
 * (`operations/attention-queue.ts`). A table an attention reader reads is either here or in
 * {@link ATTENTION_SEQUENCE_EXCLUDED_TABLES}; the read-tables conformance test
 * (`describeSqliteAttentionReadTablesConformance`) fails on any other. The holds tables count
 * because a usage-limited start is read through the hold that covers it (`readHoldCover`), a
 * condition that needs a person is an item (`unmetHoldItems`), judged from the awaited pull
 * requests and the items' changes too, and
 * a run hold keeps an ended run's slots and checkout occupied (`liveAdmissionRunsSql`).
 *
 * A run's `last_activity_at` (`updateWorkflowActivity`) and `owner_seen_at` (`recordOwnerSeen`)
 * change while it runs well. An item shows them only once its owner on another host was not seen
 * for a while, which no write announces: the host's observer finds it. Its settled marks
 * (`../settled-ends.ts`) are the background passes' own and no item shows them. When
 * an awaited pull request was read, and how often it failed, changes on every read; what an item
 * shows of it changes with its other columns (`asks_since` when the failures need a person).
 */
export const ATTENTION_SEQUENCE_TABLES: readonly CountedTable[] = [
  {
    table: 'remote_agent_workflow_runs',
    ignores: ['last_activity_at', 'owner_seen_at', 'tracker_settled_end', 'push_settled_end'],
  },
  { table: 'remote_agent_items' },
  { table: 'remote_agent_item_links' },
  { table: 'remote_agent_item_priorities' },
  { table: 'remote_agent_item_asks' },
  { table: 'remote_agent_item_waits' },
  { table: 'remote_agent_item_ends' },
  { table: 'remote_agent_item_end_runs' },
  { table: 'remote_agent_item_merges' },
  { table: 'remote_agent_attention_claims' },
  { table: 'remote_agent_resource_start_requests' },
  { table: 'remote_agent_host_drains' },
  { table: 'remote_agent_start_receipts' },
  { table: 'remote_agent_start_receipt_bindings' },
  { table: 'remote_agent_refused_start_runs' },
  { table: 'remote_agent_resource_slots' },
  { table: 'remote_agent_resource_slot_holders' },
  { table: 'remote_agent_holds' },
  { table: 'remote_agent_until_holds' },
  { table: 'remote_agent_pull_request_reads', ignores: ['failures', 'read_at', 'next_read_at'] },
  { table: 'remote_agent_item_changes' },
  { table: 'remote_agent_hold_allows' },
  { table: 'remote_agent_install_hold' },
  { table: 'remote_agent_run_holds' },
  { table: 'remote_agent_credentials' },
  { table: 'remote_agent_credential_defaults' },
  { table: 'remote_agent_codebases' },
  { table: 'remote_agent_isolation_environments' },
];

/** A table an attention reader reads that no trigger counts, and why a write to it needs no wake. */
interface UncountedTable {
  table: string;
  reason: string;
}

export const ATTENTION_SEQUENCE_EXCLUDED_TABLES: readonly UncountedTable[] = [
  {
    table: 'remote_agent_workflow_events',
    reason:
      'the events a reader takes commit with, or before, a counted run write (a failure with its status, a usage-limited node failing before its pause), and counting every node event would wake every waiter on each one',
  },
  {
    table: 'remote_agent_conversations',
    reason: 'only its platform id and type are read, which never change',
  },
  {
    table: 'remote_agent_kept_messages',
    reason:
      'a message is kept, and removed once started or withdrawn, in the transaction of a counted receipt or binding write; the cleanup sweep removes only what no entry shows',
  },
];

/** The statement the watcher reads, per dialect: the value alone, never the list. */
export const ATTENTION_SEQUENCE_READ_SQL: Record<IDatabase['dialect'], string> = {
  sqlite: `SELECT value FROM ${ATTENTION_SEQUENCE} WHERE id = 1`,
  postgres: `SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS value FROM ${ATTENTION_SEQUENCE}`,
};

/**
 * The one statement that advances the sequence outside the triggers, per dialect: a host's
 * observer runs it in the transaction that records a changed observation, so the kinds
 * it probes (`../attention-wakes.ts`) wake waiters as a counted write does. PostgreSQL
 * announces it as the trigger function does; NOTIFY is delivered only if the writer commits.
 */
export const ATTENTION_SEQUENCE_ADVANCE_SQL: Record<IDatabase['dialect'], string> = {
  sqlite: `UPDATE ${ATTENTION_SEQUENCE} SET value = value + 1 WHERE id = 1`,
  postgres: `SELECT nextval('${ATTENTION_SEQUENCE}'), pg_notify('${WORKFLOW_EVENT_NOTIFY_CHANNEL}', '${ATTENTION_NOTIFY_PAYLOAD}')`,
};

/*
 * Every counted table has triggers on insert and delete, and one on update that fires only
 * when a column that is not ignored changed. An update that writes what was there
 * counts for nothing: the PostgreSQL admission read locks a slot with
 * `SET resource_key = resource_key`, and counting that would have every list read wake every
 * waiter again.
 */

/**
 * PostgreSQL: the function and its row triggers per counted table. A transaction advances
 * the sequence and notifies once, however many rows it wrote; the flag is transaction-local,
 * so a rolled-back savepoint takes its notification with it and the next write notifies
 * again. Idempotent, so convergence applies it whole; it is part of the PostgreSQL schema
 * fingerprint. Rows are compared as JSON, so a column added later counts without a list.
 */
export const POSTGRES_ATTENTION_SEQUENCE_SQL = [
  `CREATE OR REPLACE FUNCTION archon_advance_attention_sequence() RETURNS trigger AS $$
BEGIN
  IF current_setting('archon.attention_advanced', true) = 'on' THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('archon.attention_advanced', 'on', true);
  PERFORM nextval('${ATTENTION_SEQUENCE}');
  PERFORM pg_notify('${WORKFLOW_EVENT_NOTIFY_CHANNEL}', '${ATTENTION_NOTIFY_PAYLOAD}');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;`,
  ...ATTENTION_SEQUENCE_TABLES.flatMap(({ table, ignores = [] }) => {
    const row = (side: 'OLD' | 'NEW'): string =>
      `(${[`to_jsonb(${side})`, ...ignores.map(column => `'${column}'`)].join(' - ')})`;
    return [
      ['archon_attention_sequence', 'INSERT OR DELETE', ''],
      [
        'archon_attention_sequence_update',
        'UPDATE',
        ` WHEN (${row('OLD')} IS DISTINCT FROM ${row('NEW')})`,
      ],
    ].flatMap(([name, events, when]) => [
      `DROP TRIGGER IF EXISTS ${name} ON ${table};`,
      `CREATE TRIGGER ${name} AFTER ${events} ON ${table}
  FOR EACH ROW${when} EXECUTE FUNCTION archon_advance_attention_sequence();`,
    ]);
  }),
].join('\n');

/**
 * SQLite: per counted table, a row trigger on insert, on delete and on update; the update
 * trigger compares each column the table has now, never a hand-kept list. Each entry is the
 * exact statement SQLite keeps in `sqlite_master`, so triggers that differ (a table rebuilt, a
 * column added) are found and converged again.
 */
function sqliteAttentionTriggers(db: Database): { name: string; sql: string }[] {
  return ATTENTION_SEQUENCE_TABLES.flatMap(({ table, ignores = [] }) => {
    // Sorted: an upgraded table lists added columns last, a fresh one in declared order.
    const compared = prepareAll<{ name: string }>(db, `PRAGMA table_info('${table}')`)
      .map(column => column.name)
      .filter(column => !ignores.includes(column))
      .sort();
    if (compared.length === 0) throw new Error(`Counted table ${table} has no columns`);
    const changed = compared.map(column => `OLD.${column} IS NOT NEW.${column}`).join(' OR ');
    return (['INSERT', 'DELETE', 'UPDATE'] as const).map(event => {
      const name = `archon_attention_${table}_${event.toLowerCase()}`;
      const when = event === 'UPDATE' ? ` WHEN ${changed}` : '';
      return {
        name,
        sql: `CREATE TRIGGER ${name} AFTER ${event} ON ${table}${when} BEGIN UPDATE ${ATTENTION_SEQUENCE} SET value = value + 1 WHERE id = 1; END`,
      };
    });
  });
}

/** The SQLite migration step: the row, and the triggers dropped and created whole. */
export function addAttentionSequence(db: Database): void {
  db.transaction(() => {
    db.run(`CREATE TABLE IF NOT EXISTS ${ATTENTION_SEQUENCE} (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      value INTEGER NOT NULL DEFAULT 0
    )`);
    db.run(
      `INSERT INTO ${ATTENTION_SEQUENCE} (id, value) VALUES (1, 0) ON CONFLICT(id) DO NOTHING`
    );
    for (const trigger of sqliteAttentionTriggers(db)) {
      db.run(`DROP TRIGGER IF EXISTS ${trigger.name}`);
      db.run(trigger.sql);
    }
  }).immediate();
}

/**
 * True when a SQLite trigger is missing or differs from what this build generates. The startup
 * digest hashes each step's source, not the table list it reads, so the triggers themselves
 * are compared.
 */
export function hasPendingAttentionTriggers(db: Database): boolean {
  const kept = new Map(
    prepareAll<{ name: string; sql: string }>(
      db,
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'archon_attention_%'"
    ).map(row => [row.name, row.sql])
  );
  return sqliteAttentionTriggers(db).some(trigger => kept.get(trigger.name) !== trigger.sql);
}
