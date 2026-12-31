import { unusedOperatorDeps } from '@archon/core/test/operator-deps';
import { afterAll, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';

const originalArchonHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
const archonHome = await mkdtemp(join(tmpdir(), 'archon-github-check-signal-'));
process.env.ARCHON_HOME = archonHome;
delete process.env.DATABASE_URL;

const { GitHubAdapter } = await import('./adapter');
const { closeDatabase, getDatabase } = await import('@archon/core/db/connection');
const {
  createWorkflowRun,
  getWorkflowRun,
  pauseWorkflowRunForWait,
  requestRunStop,
  updateWorkflowRun,
} = await import('@archon/core/db/workflows');
const { persistWorkflowEvent } = await import('@archon/core/db/workflow-events');
// Opening the database creates the schema, which takes seconds on a loaded CI
// runner; do it here so the test's timeout covers only the signal path.
const database = getDatabase();

afterAll(async () => {
  await closeDatabase();
  await removeTempTree(archonHome);
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

describe('GitHub completed-check workflow signal — real SQLite', () => {
  test('signals the one run that waits on the pull request and was not asked to stop', async () => {
    await database.query(
      `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
       VALUES ('check-signal-conversation', 'web', 'check-signal-conversation')`,
      []
    );

    const now = Date.now();
    const wait = {
      owner: 'loop_group' as const,
      nodeId: 'await-checks',
      bodyWaitId: 'ci-pause',
      iteration: 1,
      sessionId: null,
      sessionProvider: null,
      kind: 'event' as const,
      event: 'checks.complete',
      pauseId: 'check-occurrence',
      waitingSince: new Date(now - 60_000).toISOString(),
      resumeAt: new Date(now + 3_600_000).toISOString(),
    };
    const seedRun = async (id: string, repositoryPath: string): Promise<void> => {
      await createWorkflowRun({
        id,
        workflow_name: 'archon-deliver',
        origin: { conversationId: 'check-signal-conversation' },
        user_message: 'test check signal',
      });
      await updateWorkflowRun(id, { status: 'running' });
      await persistWorkflowEvent({
        workflow_run_id: id,
        event_type: 'node_completed',
        step_name: 'pr',
        data: {
          output_type: 'pull-request',
          structured_output: {
            repo: { host: 'github.com', path: repositoryPath },
            number: 42,
          },
        },
      });
      await pauseWorkflowRunForWait(id, wait, {
        kind: 'started',
        stepName: 'await-checks.ci-pause',
      });
    };

    await seedRun('owned-pr-run', 'example/repo');
    await seedRun('different-repo-run', 'other/repo');
    await seedRun('stopping-run', 'example/repo');
    await requestRunStop('stopping-run', { at: new Date(now).toISOString(), by: null });

    const payload = JSON.stringify({
      action: 'completed',
      check_run: {
        status: 'completed',
        conclusion: 'success',
        completed_at: new Date(now).toISOString(),
        pull_requests: [{ number: 42 }],
      },
      repository: { full_name: 'example/repo' },
      sender: { login: 'github-actions[bot]' },
    });
    const secret = 'integration-webhook-secret';
    const signature = `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
    const adapter = new GitHubAdapter(
      { kind: 'pat', token: 'unused-test-token' },
      secret,
      {
        acquireLock: async (
          _id: string,
          handler: (signal: AbortSignal, turnId: string) => Promise<void>
        ) => {
          await handler(new AbortController().signal, 'turn-1');
          return { status: 'started' as const, turnId: 'turn-1' };
        },
      },
      unusedOperatorDeps
    );

    await adapter.receiveWebhook(payload, signature, 'check-signal-delivery', 'check_run');

    const ownedRun = await getWorkflowRun('owned-pr-run');
    expect(ownedRun?.metadata.wait).toMatchObject({
      ...wait,
      payload: { conclusion: 'success' },
      signaledAt: expect.any(String),
    });
    const differentRun = await getWorkflowRun('different-repo-run');
    expect(differentRun?.metadata.wait).toEqual(wait);
    const stoppingRun = await getWorkflowRun('stopping-run');
    expect(stoppingRun?.metadata.wait).toEqual(wait);
  });
});
