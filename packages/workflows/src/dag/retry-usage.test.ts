// @archon-test-isolated
import { describe, expect, it, mock, spyOn } from 'bun:test';
import * as git from '@archon/git';
import {
  runAttemptsWithRetry,
  runNodeRetryLoop,
  runRetryBoundary,
  type RetryableFailure,
} from './retry';
import { assertCheckoutUntouched, recordCheckoutViolation } from './checkout-guard';
import { finishNodeExecution, newNodeInvocation, startNodeExecution } from '../node-execution';
import { serializeNodeOutput, type NodeExecutionResult } from '../node-record-serialization';
import { createMockDeps, createMockPlatform, createMockStore, makeWorkflowRun } from './test-utils';

const node = { id: 'work', kind: 'agent', source: { kind: 'inline', prompt: 'Work' } } as const;
const boundary = (store: ReturnType<typeof createMockStore>) =>
  runRetryBoundary({
    node,
    platform: createMockPlatform(),
    conversationId: 'conv',
    workflowRun: makeWorkflowRun('retry'),
    store,
    stepName: node.id,
  });
const unpriced: NodeExecutionResult = {
  state: 'failed',
  output: '',
  error: 'Retry',
  failureKind: 'transient',
  costPartial: true,
};

describe('retry usage completeness', () => {
  it.each([
    { state: 'completed', output: 'Done', costUsd: 0.03 },
    { state: 'failed', output: '', error: 'Exhausted', failureKind: 'transient', costUsd: 0.03 },
    { state: 'failed', output: '', error: 'Fatal', failureKind: 'fatal', costUsd: 0.03 },
    { state: 'failed', output: '', error: 'Contract', retryable: false, costUsd: 0.03 },
    { state: 'completed', output: 'Partial', costUsd: 0.03, costPartial: true },
  ] satisfies NodeExecutionResult[])(
    'keeps an unpriced attempt through $output $error',
    async last => {
      const store = createMockStore();
      const run = mock(
        async (): Promise<NodeExecutionResult> =>
          run.mock.calls.length === 1 ? { ...unpriced } : { ...last }
      );
      const result = await runNodeRetryLoop(
        node,
        { maxRetries: 1, delayMs: 0, onError: 'all' },
        run,
        boundary(store)
      );
      expect(run).toHaveBeenCalledTimes(2);
      expect(result.costUsd).toBe(0.03);
      expect(result.costPartial).toBe(true);
      expect(result.state).toBe(last.state);
    }
  );

  it('adds nothing for a negative attempt cost', async () => {
    const run = mock(
      async (): Promise<NodeExecutionResult> =>
        run.mock.calls.length === 1
          ? { ...unpriced, costPartial: undefined, costUsd: -0.5 }
          : { state: 'completed', output: 'Done', costUsd: 0.03 }
    );
    const result = await runNodeRetryLoop(
      node,
      { maxRetries: 1, delayMs: 0, onError: 'all' },
      run,
      boundary(createMockStore())
    );
    expect(result.costUsd).toBe(0.03);
  });

  it('keeps an unpriced attempt when stopped between retries', async () => {
    const store = createMockStore();
    store.getWorkflowRunStatus.mockResolvedValue('cancelled');
    const run = mock(async () => ({ ...unpriced, costUsd: 0.01 }));
    const result = await runNodeRetryLoop(
      node,
      { maxRetries: 1, delayMs: 0, onError: 'all' },
      run,
      boundary(store)
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      state: 'failed',
      failureKind: 'cancelled',
      costUsd: 0.01,
      costPartial: true,
    });
  });

  it('does not infer unpriced work from deterministic attempts without a provider', async () => {
    const run = mock(
      async (): Promise<NodeExecutionResult> =>
        run.mock.calls.length === 1
          ? { state: 'failed', output: '', error: 'Retry', failureKind: 'transient' }
          : { state: 'completed', output: 'Done' }
    );
    const result = await runNodeRetryLoop(
      { id: 'exec', kind: 'exec', runtime: 'sh', script: 'work' },
      { maxRetries: 1, delayMs: 0, onError: 'all' },
      run,
      boundary(createMockStore())
    );
    expect(run).toHaveBeenCalledTimes(2);
    expect(result.costUsd).toBeUndefined();
    expect(result.costPartial).toBe(false);
  });

  it('keeps accumulated retry completeness through a checkout amendment', async () => {
    const execution = finishNodeExecution(
      startNodeExecution({
        runId: 'guarded',
        path: node.id,
        node,
        invocation: newNodeInvocation(),
        provider: 'claude',
      }),
      { status: 'completed' },
      { costUsd: 0.03, output: { text: 'Done' } }
    );
    const status = spyOn(git, 'execFileAsync').mockResolvedValue({ stdout: '', stderr: '' });
    try {
      const deps = createMockDeps();
      const ctx = { cwd: '/unused', deps, logDir: '/unused', artifactsDir: '/unused/artifacts' };
      const guarded = { ...node, mutates_checkout: false as const };
      const result = await assertCheckoutUntouched(
        ctx,
        guarded,
        [],
        {
          paths: new Map([
            [
              'changed',
              {
                status: ' M',
                content: { kind: 'file', value: 'before' },
                absolute: '/unused/changed',
              },
            ],
          ]),
          head: undefined,
          absence: undefined,
        },
        { ...serializeNodeOutput(execution), costPartial: true },
        (violation, completed) => recordCheckoutViolation(ctx, guarded, violation, completed)
      );
      expect(result).toMatchObject({
        state: 'failed',
        failureKind: 'output_contract',
        costUsd: 0.03,
        costPartial: true,
      });
      expect(result.execution?.accounting).toBe('amendment');
    } finally {
      status.mockRestore();
    }
  });
});

describe('runAttemptsWithRetry', () => {
  const miss = { failureKind: 'schema_unmet', error: 'Missed' } as const;
  const cutOff = { ...miss, stopReason: 'max_tokens' } as const;
  const dropped = { failureKind: 'transient', error: 'Dropped' } as const;

  it.each([
    ['one miss', 2, undefined, [miss], 2],
    ['two misses', 2, undefined, [miss, miss], 2],
    ['a miss after every transient retry', 2, undefined, [dropped, dropped, miss, miss], 4],
    ['transient failures after a miss', 2, undefined, [miss, dropped, dropped, dropped], 4],
    ['a miss under on_error: transient', 2, 'transient', [miss], 1],
    ['a cut-off reply', 2, undefined, [cutOff], 1],
    ['a cut-off reply under on_error: schema_unmet', 1, 'schema_unmet', [cutOff], 2],
  ] as const)('%s', async (_, maxRetries, onError, failures, calls) => {
    const run = mock(async (): Promise<RetryableFailure | undefined> => {
      return failures[run.mock.calls.length - 1];
    });
    await runAttemptsWithRetry(
      { maxRetries, delayMs: 0, onError },
      { run, failure: result => result },
      async () => undefined
    );
    expect(run).toHaveBeenCalledTimes(calls);
  });

  it('runs a failure that opts out of retry once, under any on_error', async () => {
    const store = createMockStore();
    const run = mock(async () => ({
      failureKind: 'transient' as const,
      error: 'Contract',
      retryable: false as const,
    }));
    const retried = await runAttemptsWithRetry(
      { maxRetries: 2, delayMs: 0, onError: 'all' },
      { run, failure: result => result },
      boundary(store)
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(retried.kind).toBe('done');
    expect(store.createWorkflowEvent).not.toHaveBeenCalled();
  });
});
