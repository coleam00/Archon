// @archon-test-isolated
/**
 * The resume compare-and-swap admits whatever the schema's resumable set names. A stand-in set
 * that adds `pending` must let a pending run resume with no SQL edit; production's set is
 * untouched. Runs in its own `bun test` invocation (declared by @archon-test-isolated): it
 * mock.module's the status schema and ./connection with a real SQLite adapter.
 */
import { describe, expect, mock, test } from 'bun:test';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';

const actualRun = await import('@archon/workflows/schemas/workflow-run');
const standIn: readonly WorkflowRunStatus[] = [...actualRun.RESUMABLE_WORKFLOW_STATUSES, 'pending'];
mock.module('@archon/workflows/schemas/workflow-run', () => ({
  ...actualRun,
  RESUMABLE_WORKFLOW_STATUSES: standIn,
  isResumableRunStatus: (status: string) => standIn.some(s => s === status),
}));

const actualConnection = await import('./connection');
const { SqliteAdapter, sqliteDialect } = await import('./adapters/sqlite');
const db = new SqliteAdapter(':memory:');
mock.module('./connection', () => ({
  ...actualConnection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite' as const,
}));

const { resumeWorkflowRun } = await import('./workflows');

describe('resumeWorkflowRun follows the schema resumable set', () => {
  test('a status added to the set is resumed with no SQL edit', async () => {
    await db.query(
      `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
       VALUES ('conv-1', 'web', 'conv-1-platform')`,
      []
    );
    await db.query(
      `INSERT INTO remote_agent_workflow_runs
         (id, workflow_name, conversation_id, user_message, status, metadata)
       VALUES ('run-pending', 'wf', 'conv-1', 'msg', 'pending', '{}')`,
      []
    );

    expect((await resumeWorkflowRun('run-pending')).status).toBe('running');
  });
});
