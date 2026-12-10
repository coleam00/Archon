import { describe, test, expect } from 'bun:test';
import { detectVariantOrNull } from './detect';
import type { VariantId, WireDagNode } from '../types';

describe('detectVariantOrNull', () => {
  test('resolves all eight variants by mode-field presence', () => {
    const cases: Array<[WireDagNode, VariantId]> = [
      [{ id: 'a', prompt: 'hi' }, 'prompt'],
      [{ id: 'a', command: 'do-thing' }, 'command'],
      [{ id: 'a', bash: 'echo hi' }, 'bash'],
      [{ id: 'a', script: 'process.stdout.write("1")', runtime: 'bun' }, 'script'],
      [
        {
          id: 'a',
          loop: { prompt: 'p', until_bash: 'true', max_iterations: 3, fresh_context: false },
        },
        'loop',
      ],
      [{ id: 'a', approval: { message: 'ok?' } }, 'approval'],
      [{ id: 'a', wait: { duration_ms: 1000 } }, 'wait'],
      [{ id: 'a', cancel: 'stop' }, 'cancel'],
    ];
    for (const [node, expected] of cases) {
      expect(detectVariantOrNull(node)).toBe(expected);
    }
  });

  test('is null when no mode field is present', () => {
    expect(detectVariantOrNull({ id: 'bare' } as WireDagNode)).toBeNull();
  });

  test('priority order: loop wins over later discriminants when ambiguous', () => {
    // Malformed (mutually-exclusive fields should not co-occur), but detection
    // must be deterministic — loop has highest priority.
    const node = {
      id: 'a',
      loop: { prompt: 'p', until_bash: 'true', max_iterations: 1, fresh_context: false },
      prompt: 'also here',
    } as WireDagNode;
    expect(detectVariantOrNull(node)).toBe('loop');
  });

  test('cancel resolves ahead of bash/script/command/prompt', () => {
    const node = { id: 'a', cancel: 'stop', prompt: 'x' } as WireDagNode;
    expect(detectVariantOrNull(node)).toBe('cancel');
  });
});
