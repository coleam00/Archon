import { describe, expect, test } from 'bun:test';
import { forgeLimitOfAttempt } from './forge-limit';
import type { WorkflowEventRow } from './schemas/workflow-event';

const repo = { host: 'forge.example', path: 'o/r' };
const pr = { repo, number: 7 };
const retryAt = '2099-01-01T00:00:00.000Z';

function row(attemptId: string | undefined, operation: string, result: unknown): WorkflowEventRow {
  return {
    id: crypto.randomUUID(),
    workflow_run_id: 'run-1',
    event_type: 'integration_operation',
    step_index: null,
    step_name: null,
    data: {
      integration: 'forge',
      ...(attemptId !== undefined ? { attemptId } : {}),
      operationId: 'op',
      operation,
      target: null,
      plugin: null,
      result,
      retries: 0,
      durationMs: 1,
    },
    created_at: '2026-12-08T12:00:00.000Z',
  };
}
const failed = (kind: string, mutation?: Record<string, unknown>): Record<string, unknown> => ({
  operationId: 'op',
  ok: false,
  // The message reads like a rate limit whatever the kind: only `kind` may decide.
  error: { kind, message: 'API rate limit exceeded', retryAt },
  ...(mutation ? { mutation } : {}),
});
const merge = (outcome: string, kind = 'rate_limited'): Record<string, unknown> =>
  failed(kind, {
    op: 'pr.merge',
    target: pr,
    outcome,
    ...(outcome === 'verification_failed' ? { leaveBehind: 'a merge that may have landed' } : {}),
  });
const ok = { operationId: 'op', ok: true, result: { op: 'pr.view', value: null } };

const limitOf = (rows: WorkflowEventRow[], attemptId = 'a2') =>
  forgeLimitOfAttempt(
    { listEventsForRuns: async () => new Map([['run-1', rows]]) },
    'run-1',
    attemptId
  );

describe('forgeLimitOfAttempt', () => {
  test('a rate-limited read is a limit with its reset', async () => {
    expect(await limitOf([row('a2', 'pr.view', failed('rate_limited'))])).toEqual({
      operation: 'pr.view',
      operationId: 'op',
      retryAt,
    });
  });

  test('a rate-limited write is a limit only when it was refused', async () => {
    expect(await limitOf([row('a2', 'pr.merge', merge('refused'))])).toMatchObject({
      operation: 'pr.merge',
    });
    for (const outcome of ['outcome_unknown', 'verification_failed'])
      expect(await limitOf([row('a2', 'pr.merge', merge(outcome))])).toBeUndefined();
  });

  test.each(['authorization', 'not_found', 'conflict', 'unavailable'])(
    'a %s refusal is no limit',
    async kind => {
      expect(await limitOf([row('a2', 'pr.merge', merge('refused', kind))])).toBeUndefined();
    }
  );

  test('an earlier write that applied, or may have, is never sent again by a wait', async () => {
    const reply = (result: unknown) => row('a2', 'pr.thread.reply', result);
    const applied = {
      operationId: 'op',
      ok: true,
      result: {
        op: 'pr.thread.reply',
        value: {
          target: pr,
          outcome: 'applied',
          changed: true,
          thread: 't1',
          comment: { ref: pr, id: 'c1', url: 'https://forge.example/c1', bodyDigest: 'd' },
        },
      },
    };
    const limited = row('a2', 'pr.thread.resolve', merge('refused'));
    expect(await limitOf([reply(applied), limited])).toBeUndefined();
    expect(await limitOf([reply(merge('outcome_unknown')), limited])).toBeUndefined();
    // A call of this attempt this binary cannot read may be a write: no wait.
    expect(await limitOf([row('a2', 'pr.future-write', ok), limited])).toBeUndefined();
    // Earlier reads and refused writes left nothing behind.
    expect(
      await limitOf([row('a2', 'pr.view', ok), reply(merge('refused', 'conflict')), limited])
    ).toMatchObject({ operation: 'pr.thread.resolve' });
  });

  test("only the attempt's last forge call counts", async () => {
    const limited = row('a2', 'pr.view', failed('rate_limited'));
    // A later call that succeeded: the script handled the refusal.
    expect(await limitOf([limited, row('a2', 'pr.view', ok)])).toBeUndefined();
    // Another attempt's, or a run-level, later call changes nothing.
    expect(
      await limitOf([limited, row('a1', 'pr.view', ok), row(undefined, 'pr.view', ok)])
    ).toMatchObject({ operation: 'pr.view' });
    // Another attempt's limit is not this attempt's.
    expect(await limitOf([limited], 'a3')).toBeUndefined();
  });
});
