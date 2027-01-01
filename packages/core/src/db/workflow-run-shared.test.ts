import { describe, expect, mock, test } from 'bun:test';
import { createLogger } from '@archon/paths/logger';
import { RunFilesRetiredError } from '@archon/workflows/schemas/workflow-run';
import {
  ConcurrencyConfigError,
  ResumeCheckoutHeldError,
  ResumeCheckoutReleasedError,
  RunLimitError,
  WorkflowRunPauseConflictError,
} from '@archon/workflows/store';
import { storeFailure, UnreadableEventDataError } from './workflow-run-shared';
import { WorkflowStatusReadError } from './workflow-run-status';

const error = mock((..._args: unknown[]) => undefined);
const log = { ...createLogger('workflow-run-shared-test'), error } as ReturnType<
  typeof createLogger
>;
const failed = (cause: unknown, options: { withholdError?: boolean } = {}): Error => {
  error.mockClear();
  return storeFailure(
    cause,
    'db.workflow_run_cancel_failed',
    'Failed to cancel workflow run',
    { workflowRunId: 'run-1' },
    { log, ...options }
  );
};

describe('storeFailure', () => {
  test('keeps a lost connection as the cause and logs it once', () => {
    const lost = Object.assign(new Error('Connection terminated unexpectedly'), {
      code: 'ECONNRESET',
    });
    const thrown = failed(lost);
    expect(thrown.message).toBe(
      'Failed to cancel workflow run: Connection terminated unexpectedly'
    );
    expect(thrown.cause).toBe(lost);
    expect(error.mock.calls).toEqual([
      [{ err: lost, workflowRunId: 'run-1' }, 'db.workflow_run_cancel_failed'],
    ]);
  });

  test.each([
    new WorkflowStatusReadError('run-1', 'newer'),
    new UnreadableEventDataError('run-1', 'event-1'),
    new WorkflowRunPauseConflictError('run-1'),
    new RunLimitError({ limit: 1, live: 1 }),
    new RunFilesRetiredError('retired'),
    new ResumeCheckoutHeldError('run-1', 'failed', 'run-2'),
    new ResumeCheckoutReleasedError(
      {
        id: 'run-1',
        status: 'failed',
        workflow_name: 'build',
        codebase_id: null,
        parent_run_id: null,
        metadata: {},
      },
      undefined,
      true
    ),
  ])('passes $name through unchanged and unlogged', passed => {
    expect(failed(passed)).toBe(passed);
    expect(error).not.toHaveBeenCalled();
  });

  test('words a broken concurrency config behind the call that failed', () => {
    const config = new ConcurrencyConfigError('/config.yaml', 'bad', 'Starts');
    expect(failed(config).message).toBe(`Failed to cancel workflow run: ${config.message}`);
  });

  test('withholds an error that can quote stored data from the log', () => {
    failed(new SyntaxError('Unexpected token "private-value"'), { withholdError: true });
    expect(error.mock.calls).toEqual([
      [{ errorName: 'SyntaxError', workflowRunId: 'run-1' }, 'db.workflow_run_cancel_failed'],
    ]);
  });
});
