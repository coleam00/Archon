import { describe, expect, test } from 'bun:test';
import { joinReplyBlocks } from './batch-reply';

describe('joinReplyBlocks', () => {
  test('returns empty string for empty array', () => {
    expect(joinReplyBlocks([])).toBe('');
  });

  test.each([
    [['This is a regular message.'], 'This is a regular message.'],
    [['  Regular text with leading spaces.  '], 'Regular text with leading spaces.'],
    [['', 'Actual content here.', ''], 'Actual content here.'],
    [
      ['Here is the example:', '    print("hello")\n    print("bye")'],
      'Here is the example:\n\n---\n\n    print("hello")\n    print("bye")',
    ],
  ])('preserves the text and trims only the joined reply: %j', (messages, expected) => {
    expect(joinReplyBlocks(messages)).toBe(expected);
  });

  test('returns an empty reply when every block is blank', () => {
    expect(joinReplyBlocks(['  ', '\n'])).toBe('');
  });

  test('keeps model paragraphs that start with an emoji', () => {
    expect(joinReplyBlocks(['Intro.', '🔧 Wrench sizes checked.\n\n🔍 Findings\n\nDetail'])).toBe(
      'Intro.\n\n---\n\n🔧 Wrench sizes checked.\n\n🔍 Findings\n\nDetail'
    );
  });
});

test('joins continuations into one block and keeps later blocks apart', () => {
  expect(
    joinReplyBlocks([
      { text: '🔍 Findings\n' },
      { text: '\nFinal', continuesPreviousBlock: true },
      { text: ' answer', continuesPreviousBlock: true },
      { text: '    indented example' },
    ])
  ).toBe('🔍 Findings\n\nFinal answer\n\n---\n\n    indented example');
});
