// @archon-test-isolated
/**
 * A container run paused at the engine-raised write-back wait keeps its pending decision
 * across a server restart on SQLite: `pending_writeback` (the marker the executor and the
 * volume teardown read) survives the wait pause and the answer, and the answer is
 * recorded once. The database is closed and reopened between each step, as a restart does.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { removeTempTree } from '@archon/paths/test-utils';
import type { WorkflowAttentionWaitContext } from '@archon/workflows/schemas/workflow-run';
import { closeDatabase, resetDatabase } from './connection';
import { createWorkflowStore } from '../workflows/store-adapter';

const originalHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-writeback-restart-'));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  resetDatabase();
});

afterEach(async () => {
  await closeDatabase();
  if (originalHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  await removeTempTree(root);
});

/** Close the database and open a fresh store on the same file, as a restarted server does. */
async function restart(): Promise<ReturnType<typeof createWorkflowStore>> {
  await closeDatabase();
  return createWorkflowStore();
}

const pending = { envId: 'retained-overlay' };
const writeBackWait: WorkflowAttentionWaitContext = {
  owner: 'node',
  nodeId: '__writeback__',
  kind: 'attention',
  form: 'select',
  options: [{ id: 'apply' }, { id: 'discard' }],
  pauseId: 'writeback-pause',
  waitingSince: '2026-12-10T00:00:00.000Z',
  message: 'Review the changes',
};

test.each(['apply', 'discard'] as const)(
  'a write-back wait answered %s after a restart keeps its marker and records the answer once',
  async decision => {
    let store = createWorkflowStore();
    const run = await store.createWorkflowRun({
      workflow_name: 'container',
      user_message: '',
      metadata: { isolation: 'container', isolation_env_id: pending.envId },
    });
    await store.claimPendingWorkflowRun(run.id, root);
    await store.updateWorkflowRun(run.id, { metadata: { pending_writeback: pending } });
    await store.pauseWorkflowRunForWait(run.id, writeBackWait, {
      kind: 'started',
      stepName: '__writeback__',
    });

    store = await restart();
    const paused = await store.getWorkflowRun(run.id);
    expect(paused?.status).toBe('paused');
    expect(paused?.metadata.pending_writeback).toEqual(pending);
    expect(paused?.metadata.wait).toEqual(writeBackWait);

    const answer = {
      pauseId: 'writeback-pause',
      answer: { decision, text: '' },
      answeredVia: 'web',
      answeredAt: '2026-12-10T00:05:00.000Z',
    };
    expect(await store.answerAttentionWait(run.id, answer)).toEqual({ answered: true });

    store = await restart();
    const answered = await store.getWorkflowRun(run.id);
    expect(answered?.status).toBe('paused');
    expect(answered?.metadata.pending_writeback).toEqual(pending);
    expect(answered?.metadata.wait).toMatchObject({ answer: { decision }, answeredVia: 'web' });
    // A second answer, for either choice, is refused and changes nothing.
    expect(
      await store.answerAttentionWait(run.id, {
        ...answer,
        answer: { decision: decision === 'apply' ? 'discard' : 'apply', text: '' },
      })
    ).toEqual({ answered: false });
    expect((await store.getWorkflowRun(run.id))?.metadata.wait).toMatchObject({
      answer: { decision },
    });
  }
);
