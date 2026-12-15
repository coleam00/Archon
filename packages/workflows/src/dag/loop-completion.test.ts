// @archon-test-isolated
import { describe, expect, it } from 'bun:test';
import type { LoopGroupNode } from '../schemas';
import { checkLoopCompletion, exhaustLoop } from './loop-completion';
import { createMockPlatform, makeWorkflowRun } from './test-utils';

const group: LoopGroupNode = {
  id: 'review',
  kind: 'loop_group',
  loop_group: {
    max_iterations: 3,
    until_bash: 'true',
    fresh_context: true,
    nodes: [{ id: 'work', kind: 'agent', source: { kind: 'inline', prompt: 'work' } }],
  },
};

describe('checkLoopCompletion', () => {
  const noBash = (): Promise<boolean> => {
    throw new Error('until_bash must not run');
  };

  it('reports the field first and skips until_bash once the field completed', async () => {
    const result = await checkLoopCompletion(
      { until_bash: 'exit 0', until_field: 'done' },
      { payload: { done: true }, runUntilBash: noBash }
    );

    expect(result).toEqual({
      kind: 'checked',
      checks: [
        { channel: 'until_field', field: 'done', completed: true },
        { channel: 'until_bash', completed: false },
      ],
    });
  });

  it('evaluates only the declared channels', async () => {
    const bashOnly = await checkLoopCompletion<never>(
      { until_bash: 'exit 1' },
      { runUntilBash: () => Promise.resolve(false) }
    );

    expect(bashOnly).toEqual({
      kind: 'checked',
      checks: [{ channel: 'until_bash', completed: false }],
    });
  });

  it("passes the caller's until_bash failure through", async () => {
    const result = await checkLoopCompletion(
      { until_bash: 'sleep 1' },
      { runUntilBash: () => Promise.resolve({ failed: 'cancelled' }) }
    );

    expect(result).toEqual({ kind: 'failed', failure: 'cancelled' });
  });
});

describe('exhaustLoop', () => {
  const ctx = (platform = createMockPlatform()) => ({
    platform,
    conversationId: 'conv-1',
    workflowRun: makeWorkflowRun('run-1'),
  });

  it('fails with the exceeded-max-iterations notice', async () => {
    const platform = createMockPlatform();
    const verdict = await exhaustLoop(ctx(platform), group, {
      startIteration: 1,
      iterationLimit: 3,
    });

    const message =
      "Loop-group node 'review' exceeded max iterations (3) without a passing 'until_bash' check";
    expect(verdict).toEqual({ kind: 'fail', iterations: 3, maxIterations: 3, message });
    expect(platform.sendMessage.mock.calls[0][1]).toBe(message);
  });

  it('completes under on_exhausted: complete, counting a resume past the cap', async () => {
    const platform = createMockPlatform();
    const completing: LoopGroupNode = {
      ...group,
      loop_group: { ...group.loop_group, on_exhausted: 'complete' },
    };
    const verdict = await exhaustLoop(ctx(platform), completing, {
      startIteration: 5,
      iterationLimit: 3,
    });

    expect(verdict).toEqual({ kind: 'complete', iterations: 4, exhaustedAt: 3 });
    expect(platform.sendMessage).not.toHaveBeenCalled();
  });
});
