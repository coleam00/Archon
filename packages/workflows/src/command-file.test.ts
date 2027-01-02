import { describe, expect, test } from 'bun:test';
import { attachComposedFanOutBody } from './compiled-command';
import { collectFileBackedCommandNames } from './command-file';
import { makeTestResolvedWorkflow } from './test-utils';

describe('collectFileBackedCommandNames', () => {
  test('collects a command used only in a composed fan-out body', () => {
    const { nodes } = makeTestResolvedWorkflow({
      name: 'fan-out-body',
      nodes: [
        { id: 'fan', bash: 'echo fan' },
        { id: 'repeat', command: 'plan' },
      ],
    });
    const fan = nodes.find(node => node.id === 'fan');
    const repeat = nodes.find(node => node.id === 'repeat');
    if (fan === undefined || repeat === undefined) throw new Error('fixture nodes missing');
    attachComposedFanOutBody(fan, [repeat]);
    expect(collectFileBackedCommandNames([fan])).toEqual(new Set(['plan']));
  });
});
