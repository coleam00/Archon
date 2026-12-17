/**
 * Conformance for the attention sequence on the SQL stores, run by the SQLite and PostgreSQL
 * integration tests: every counted table carries its triggers, a committed write advances the
 * sequence, a heartbeat and an update that changes nothing do not, and a rolled-back write
 * wakes nobody (SQLite's row rolls back with it; PostgreSQL drops its NOTIFY).
 */
import { expect, test } from 'bun:test';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import {
  ATTENTION_SEQUENCE_READ_SQL,
  ATTENTION_SEQUENCE_TABLES,
} from './adapters/attention-sequence-sql';
import { ATTENTION_NOTIFY_PAYLOAD, WORKFLOW_EVENT_NOTIFY_CHANNEL } from './adapters/types';
import type { DbNotificationListener } from './adapters/types';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { ask, completeWithAsks, type Harness } from './item-asks.conformance';
import { checks, completeWithWaits, HEAD } from './item-waits.conformance';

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
          store.withdrawItemAsk({ askId: first.id, via: 'cli', by: null, fromRun: null })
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
