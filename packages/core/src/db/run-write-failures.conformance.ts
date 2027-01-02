/**
 * Conformance for run writes that fail on the SQL stores, run by the SQLite and PostgreSQL
 * integration tests: a failed write is reported, and one that must land with something else
 * leaves nothing behind. The database itself refuses each write (a table renamed away, a trigger
 * that skips a row), so what a later read returns is what the rollback left. The cases change
 * the schema and count every run, so each needs a database of its own.
 */
import { expect, test } from 'bun:test';
import { pauseAtAttention } from '../test/pause-at-attention';
import {
  CONFORMANCE_CONVERSATION_ID,
  type WorkflowStoreHarness,
} from '@archon/workflows/store-conformance';
import type { IDatabase } from './adapters/types';
import { getDatabaseType } from './connection';

const EVENTS = 'remote_agent_workflow_events';
const RUNS = 'remote_agent_workflow_runs';

/** From here on the database skips cancelling run `id`, without an error. */
async function skipCancelling(db: IDatabase, id: string): Promise<void> {
  const cancelling = `NEW.status = 'cancelled' AND NEW.id = '${id}'`;
  if (getDatabaseType() === 'sqlite') {
    await db.query(`CREATE TRIGGER skip_cancel BEFORE UPDATE OF status ON ${RUNS}
      WHEN ${cancelling} BEGIN SELECT RAISE(IGNORE); END`);
    return;
  }
  await db.query(`CREATE FUNCTION skip_row() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RETURN NULL; END $$`);
  await db.query(`CREATE TRIGGER skip_cancel BEFORE UPDATE ON ${RUNS}
    FOR EACH ROW WHEN (${cancelling}) EXECUTE FUNCTION skip_row()`);
}

export function describeSqlRunWriteFailureConformance(
  makeHarness: () => Promise<WorkflowStoreHarness & { db: IDatabase }>
): void {
  const onOwnDatabase = (
    name: string,
    check: (harness: Awaited<ReturnType<typeof makeHarness>>) => Promise<void>
  ): void => {
    test(name, async () => {
      const harness = await makeHarness();
      try {
        await check(harness);
      } finally {
        await harness.close();
      }
    });
  };

  onOwnDatabase('a pause whose event cannot be recorded does not happen', async ({ store, db }) => {
    const { id } = await store.createWorkflowRun({ workflow_name: 'pause', user_message: '' });
    await store.claimPendingWorkflowRun(id);
    const before = await store.getWorkflowRun(id);
    expect(before?.status).toBe('running');

    await db.query(`ALTER TABLE ${EVENTS} RENAME TO events_away`);
    await expect(pauseAtAttention(store, id)).rejects.toThrow(
      'Failed to pause workflow run for wait'
    );
    await db.query(`ALTER TABLE events_away RENAME TO ${EVENTS}`);

    expect(await store.getWorkflowRun(id)).toEqual(before);
    expect(await store.listWorkflowEvents(id)).toEqual([]);
  });

  onOwnDatabase(
    'a failed run update, activity stamp and cleanup are reported',
    async ({ store, db }) => {
      const { id } = await store.createWorkflowRun({ workflow_name: 'write', user_message: '' });
      await db.query(`ALTER TABLE ${RUNS} RENAME TO runs_away`);
      await expect(store.updateWorkflowRun(id, { status: 'running' })).rejects.toThrow(
        'Failed to update workflow run'
      );
      await expect(store.updateWorkflowActivity(id)).rejects.toThrow();
      await expect(store.deleteOldWorkflowRuns(30, { limit: 100 })).rejects.toThrow(
        'Failed to clean up old workflow runs'
      );
    }
  );

  onOwnDatabase(
    'a conversation reset that meets a changed run rolls back instead of reporting a stale count',
    async ({ store, db }) => {
      const paused = async (): Promise<string> => {
        const { id } = await store.createWorkflowRun({
          workflow_name: 'reset',
          user_message: '',
          origin: { conversationId: CONFORMANCE_CONVERSATION_ID },
        });
        await store.claimPendingWorkflowRun(id);
        await pauseAtAttention(store, id);
        return id;
      };
      const ids = [await paused(), await paused()] as const;
      const stored = () =>
        Promise.all(
          ids.map(async id => ({
            run: await store.getWorkflowRun(id),
            events: await store.listWorkflowEvents(id),
          }))
        );
      const before = await stored();
      expect(before.map(({ run }) => run?.status)).toEqual(['paused', 'paused']);

      await skipCancelling(db, ids[0]);
      await expect(
        store.cancelResumableRunsForConversation(CONFORMANCE_CONVERSATION_ID)
      ).rejects.toThrow('Resumable run snapshot changed during reset');

      expect(await stored()).toEqual(before);
    }
  );

  // The next two are the SQL stores' rule: the file store clones metadata, it serializes none.
  const circular = (metadata: Record<string, unknown>): Record<string, unknown> => {
    metadata.self = metadata;
    return metadata;
  };

  onOwnDatabase(
    'metadata that cannot be serialized is refused before a run is written',
    async ({ store, db }) => {
      const run = { workflow_name: 'metadata', user_message: '' };
      const parent = await store.createWorkflowRun(run);
      const refused = [
        { ...run, metadata: circular({ ai_configuration: 'required' }) },
        {
          ...run,
          parent_run_id: parent.id,
          metadata: circular({ parent_node_id: 'required' }),
        },
        ...[undefined, null, 7, 'text', [1]].map(value => ({
          ...run,
          metadata: { toJSON: () => value },
        })),
      ];
      for (const input of refused)
        await expect(store.createWorkflowRun(input)).rejects.toThrow(
          /Failed to serialize workflow metadata|Workflow metadata must serialize to an object/
        );
      const { rows } = await db.query<{ id: string }>(`SELECT id FROM ${RUNS}`);
      expect(rows).toEqual([{ id: parent.id }]);
    }
  );

  onOwnDatabase('other metadata that cannot be serialized is stored empty', async ({ store }) => {
    const { id } = await store.createWorkflowRun({
      workflow_name: 'metadata',
      user_message: '',
      metadata: circular({ someKey: 'value' }),
    });
    expect((await store.getWorkflowRun(id))?.metadata).toEqual({});
  });
}
