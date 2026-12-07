// @archon-test-isolated
import { describe, expect, it } from 'bun:test';
import type { LoopGroupNode } from '../schemas';
import { signaledCompletion } from './loop-completion';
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

describe('signaledCompletion', () => {
  it('accepts a bare approval with its signaled output and tells the conversation', async () => {
    const platform = createMockPlatform();
    const signaled = await signaledCompletion(
      { platform, conversationId: 'conv-1', workflowRun: makeWorkflowRun('run-1') },
      group,
      { nodeId: 'review', message: 'Approve?', completionSignaled: true, signaledOutput: '' },
      false
    );

    expect(signaled).toEqual({ output: '', structuredOutput: undefined });
    expect(platform.sendMessage).toHaveBeenCalledTimes(1);
    expect(platform.sendMessage.mock.calls[0][0]).toBe('conv-1');
  });

  it('runs the iteration again when the approval carried feedback', async () => {
    const platform = createMockPlatform();
    const signaled = await signaledCompletion(
      { platform, conversationId: 'conv-1', workflowRun: makeWorkflowRun('run-1') },
      group,
      { nodeId: 'review', message: 'Approve?', completionSignaled: true, signaledOutput: 'done' },
      true
    );

    expect(signaled).toBeUndefined();
    expect(platform.sendMessage).not.toHaveBeenCalled();
  });
});
