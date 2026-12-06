import { describe, expect, test } from 'bun:test';
import { splitMessage } from './split-message';

const label = (part: number, total: number): string => `\n\n_part ${part}/${total}_`;

describe('splitMessage', () => {
  // Outputs the GitHub comment splitter gave before it moved here.
  test.each<[string, number, string[]]>([
    ['', 100, []],
    ['Hello world', 100, ['Hello world']],
    ['ABCDE', 5, ['ABCDE']],
    ['First paragraph.\n\nSecond paragraph.', 100, ['First paragraph.\n\nSecond paragraph.']],
    [
      'First paragraph here.\n\nSecond paragraph here.',
      25,
      ['First paragraph here.', 'Second paragraph here.'],
    ],
    ['Line one\nLine two\nLine three', 15, ['Line one', 'Line two', 'Line three']],
    ['A\n\nB\n\nC\n\nD', 6, ['A\n\nB', 'C\n\nD']],
    [
      'Short paragraph.\n\nLine A\nLine B\nLine C\nLine D',
      20,
      ['Short paragraph.', 'Line A\nLine B\nLine C', 'Line D'],
    ],
    ['A\nB\n', 3, ['A\nB']],
    ['A\n\nBC', 5, ['A\n\nBC']],
    ['😀\n😀', 4, ['😀', '😀']],
  ])('splits %j at limit %i on paragraphs, then lines', (text, limit, parts) => {
    expect(splitMessage(text, { limit })).toEqual(parts);
  });

  test('keeps blank-line runs inside a part and drops them at a cut', () => {
    expect(splitMessage('Para one.\n\n\n\nPara two.', { limit: 30 })).toEqual([
      'Para one.\n\n\n\nPara two.',
    ]);
    expect(splitMessage('Para one.\n\n\n\nPara two.', { limit: 12 })).toEqual([
      'Para one.',
      'Para two.',
    ]);
  });

  test('fills a part past a long paragraph instead of starting a new one', () => {
    expect(splitMessage('L1aaaa\nL2aaaa\nL3aaaa\n\nP2', { limit: 14 })).toEqual([
      'L1aaaa\nL2aaaa',
      'L3aaaa\n\nP2',
    ]);
  });

  test.each<[string, string]>([
    ['no whitespace', 'x'.repeat(1000)],
    ['astral characters', '🦊'.repeat(1000)],
    ['astral characters at an odd offset', `a${'🦊'.repeat(1000)}`],
    ['a long line between paragraphs', `intro\n\n${'y'.repeat(500)}\n\noutro`],
  ])('no part exceeds the limit for %s, and nothing but cut newlines is lost', (_, text) => {
    for (const limit of [7, 64, 99]) {
      const parts = splitMessage(text, { limit });
      expect(parts.every(part => part.length <= limit)).toBe(true);
      expect(parts.join('').replaceAll('\n', '')).toBe(text.replaceAll('\n', ''));
      // A hard cut never leaves half of a surrogate pair at either end of a part.
      expect(parts.every(part => !/^[\udc00-\udfff]|[\ud800-\udbff]$/.test(part))).toBe(true);
    }
  });

  test('labels count against the limit, and a message within it is not labelled', () => {
    expect(splitMessage('short', { limit: 100, label })).toEqual(['short']);
    const text = 'z'.repeat(5000);
    const parts = splitMessage(text, { limit: 100, label });
    expect(parts.every(part => part.length <= 100)).toBe(true);
    expect(parts.at(-1)).toEndWith(`\n\n_part ${parts.length}/${parts.length}_`);
    expect(parts.map((part, i) => part.slice(0, -label(i + 1, parts.length).length)).join('')).toBe(
      text
    );
  });

  test('refuses a limit the label leaves no room under', () => {
    expect(() => splitMessage('z'.repeat(50), { limit: 14, label })).toThrow();
  });
});
