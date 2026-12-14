import { describe, expect, test } from 'bun:test';
import { attachComposedFanOutBody } from './compiled-command';
import { collectFileBackedCommandNames } from './command-file';
import { isLoopNode } from './schemas';
import { makeTestResolvedWorkflow } from './test-utils';

describe('collectFileBackedCommandNames', () => {
  test('collects a loop command used only in a composed fan-out body', () => {
    const { nodes } = makeTestResolvedWorkflow({
      name: 'fan-out-body',
      nodes: [
        { id: 'fan', bash: 'echo fan' },
        { id: 'repeat', loop: { command: 'plan', until_bash: 'true', max_iterations: 1 } },
      ],
    });
    const fan = nodes.find(node => node.id === 'fan');
    const loop = nodes.find(isLoopNode);
    if (fan === undefined || loop === undefined) throw new Error('fixture nodes missing');
    attachComposedFanOutBody(fan, [loop]);
    expect(collectFileBackedCommandNames([fan])).toEqual(new Set(['plan']));
  });
});
