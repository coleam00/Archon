import { describe, expect, test } from 'bun:test';
import { forgeLimitOfAttempt, forgeWriteRecorded } from './forge-limit';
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

  test('a last call this binary cannot read is no limit', async () => {
    expect(await limitOf([row('a2', 'pr.future-write', failed('rate_limited'))])).toBeUndefined();
    // An earlier limited call does not stand in for a last one that does not parse.
    expect(
      await limitOf([row('a2', 'pr.view', failed('rate_limited')), row('a2', 'pr.view', 'garbled')])
    ).toBeUndefined();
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

describe('forgeWriteRecorded', () => {
  const recorded = (rows: WorkflowEventRow[]) =>
    forgeWriteRecorded({ listEventsForRuns: async () => new Map([['run-1', rows]]) }, 'run-1');

  test('reads and refused writes leave nothing a wake could send again', async () => {
    expect(
      await recorded([row('a1', 'pr.view', ok), row(undefined, 'pr.merge', merge('refused'))])
    ).toBe(false);
  });

  test('a write that applied or may have, by any node, or a row this binary cannot read, is one', async () => {
    for (const outcome of ['outcome_unknown', 'verification_failed'])
      expect(await recorded([row('a1', 'pr.merge', merge(outcome))])).toBe(true);
    expect(await recorded([row(undefined, 'pr.future-write', ok)])).toBe(true);
  });
});
