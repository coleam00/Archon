// @archon-test-isolated
import { describe, expect, it } from 'bun:test';
import type { LoopGroupNode } from '../../../schemas';
import { exhaustLoop } from './completion';
import { createMockPlatform, makeWorkflowRun } from '../../test-utils';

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

    expect(verdict).toMatchObject({ kind: 'fail', iterations: 3, maxIterations: 3 });
    const message = verdict.kind === 'fail' ? verdict.message : '';
    expect(message).toContain("Loop node 'review' exceeded max iterations (3)");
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
