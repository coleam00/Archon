import { expect, test } from 'bun:test';
import { liveUsageLimits, usageLimitHolder } from './provider-usage-limits';
import { type PreparedWorkflowLaunch } from './schemas/resource-start';
import { START_PROVIDERS_METADATA_KEY } from './schemas/prepared-launch';
import type { WorkflowRun } from './schemas/workflow-run';

const now = Date.parse('2026-12-08T12:00:00.000Z');

function limited(id: string, resumeAt: string, status: WorkflowRun['status'] = 'paused') {
  return {
    id,
    status,
    metadata: {
      wait: {
        owner: 'node',
        nodeId: 'implement',
        kind: 'quota',
        pauseId: `${id}-limit`,
        waitingSince: '2026-12-08T11:00:00.000Z',
        resumeAt,
      },
    },
  } satisfies Pick<WorkflowRun, 'id' | 'status' | 'metadata'>;
}

/**
 * Each run's waiting node failed on the provider `providers` names for it. A failure that names
 * none still says in its text which provider limited it: only the recorded provider counts.
 */
const failures =
  (providers: Record<string, string | undefined>) => async (ids: readonly string[]) =>
    new Map(
      ids.map(id => {
        const provider = providers[id];
        return [
          id,
          [
            {
              step_name: 'implement',
              data: provider === undefined ? { error: 'Claude usage limit reached' } : { provider },
            },
          ],
        ] as const;
      })
    );

test('a provider is limited until the latest reset of a run waiting for it', async () => {
  const limits = await liveUsageLimits(
    [
      limited('early', '2026-12-08T13:00:00.000Z'),
      limited('late', '2026-12-08T15:00:00.000Z'),
      limited('codex', '2026-12-08T14:00:00.000Z'),
    ],
    now,
    failures({ early: 'claude', late: 'claude', codex: 'codex' })
  );
  expect([...limits.values()]).toEqual([
    { provider: 'claude', runId: 'late', resumeAt: '2026-12-08T15:00:00.000Z' },
    { provider: 'codex', runId: 'codex', resumeAt: '2026-12-08T14:00:00.000Z' },
  ]);
});

test('a passed reset, a run no longer paused or a failure naming no provider limits nothing', async () => {
  let read = false;
  expect(
    await liveUsageLimits(
      [
        limited('passed', '2026-12-08T11:30:00.000Z'),
        limited('resumed', '2026-12-08T15:00:00.000Z', 'running'),
      ],
      now,
      async () => {
        read = true;
        return new Map();
      }
    )
  ).toEqual(new Map());
  // No run waits, so no failure is read.
  expect(read).toBe(false);
  expect(
    await liveUsageLimits(
      [limited('unnamed', '2026-12-08T15:00:00.000Z')],
      now,
      failures({ unnamed: undefined })
    )
  ).toEqual(new Map());
});

test('a start is held by the limit of any provider it records, the latest reset first', () => {
  const launch = (providers?: string[]): PreparedWorkflowLaunch => ({
    version: 2,
    run: {
      id: crypto.randomUUID(),
      workflow_name: 'build',
      codebase_id: 'codebase',
      user_message: '',
      metadata: providers === undefined ? {} : { [START_PROVIDERS_METADATA_KEY]: providers },
    },
    execution: { cwd: '/project', conversationId: 'conversation', isolation: { kind: 'in-place' } },
  });
  const limits = new Map([
    ['claude', { provider: 'claude', runId: 'a', resumeAt: '2026-12-08T15:00:00.000Z' }],
    ['codex', { provider: 'codex', runId: 'b', resumeAt: '2026-12-08T16:00:00.000Z' }],
  ]);
  expect(usageLimitHolder(limits, launch(['claude', 'codex']))?.runId).toBe('b');
  expect(usageLimitHolder(limits, launch(['claude']))?.runId).toBe('a');
  expect(usageLimitHolder(limits, launch(['pi']))).toBeUndefined();
  expect(usageLimitHolder(limits, launch())).toBeUndefined();
});
