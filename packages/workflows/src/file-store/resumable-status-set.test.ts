// @archon-test-isolated
/**
 * The file store resumes and conversation-resets whatever the schema's resumable set names. A
 * stand-in set that adds `pending` must reach resume (the view check and the admitted-request
 * admission check) and conversation reset with no file-store edit; production's set is
 * untouched. Runs in its own `bun test` invocation (declared by @archon-test-isolated): it
 * mock.module's the run schema, so the store must load after the mock.
 */
import { describe, expect, mock, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { WorkflowRunStatus } from '../schemas/workflow-run';

const actual = await import('../schemas/workflow-run');
const standIn: readonly WorkflowRunStatus[] = [...actual.RESUMABLE_WORKFLOW_STATUSES, 'pending'];
mock.module('../schemas/workflow-run', () => ({
  ...actual,
  RESUMABLE_WORKFLOW_STATUSES: standIn,
  isResumableRunStatus: (status: string) => standIn.some(s => s === status),
}));

const { createFileWorkflowStore } = await import('./store');
const { skipFsyncInThisFile } = await import('./test-utils');
const { CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID } = await import(
  '../store-conformance/fixtures'
);
const { resourceStartFixtures } = await import('../resource-start-conformance');

skipFsyncInThisFile();
const roots = trackTempRoots();

const makeStore = async () =>
  createFileWorkflowStore({
    root: roots(await mkdtemp(join(tmpdir(), 'workflow-files-resumable-'))),
    resourceCapacity: async () => undefined,
    getCodebase: async id =>
      id === CONFORMANCE_CODEBASE_ID
        ? {
            id,
            name: 'conformance',
            repository_url: null,
            default_cwd: '/conformance',
            kind: 'repo',
          }
        : null,
  });

describe('the file store follows the schema resumable set', () => {
  test('a pending run holding an admitted resource request resumes', async () => {
    const store = await makeStore();
    const { start } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
    const intent = start();
    expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'admitted' });
    const id = intent.launch.run.id;
    expect(await store.getWorkflowRunStatus(id)).toBe('pending');

    expect((await store.resumeWorkflowRun(id)).status).toBe('running');
  });

  test('conversation reset cancels a pending run', async () => {
    const store = await makeStore();
    const run = await store.createWorkflowRun({
      workflow_name: 'conformance',
      user_message: 'test',
      origin: { conversationId: CONFORMANCE_CONVERSATION_ID },
    });

    const cancelled = await store.cancelResumableRunsForConversation(CONFORMANCE_CONVERSATION_ID);
    expect(cancelled.map(r => r.id)).toEqual([run.id]);
    expect(await store.getWorkflowRunStatus(run.id)).toBe('cancelled');
  });
});
