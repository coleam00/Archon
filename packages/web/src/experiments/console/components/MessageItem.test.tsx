import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { toMessage } from '../primitives/message';
import { MessageItem, MessageMarkdown } from './MessageItem';

/** The class names of each `code` element the message renders, in order. */
function codeClasses(content: string): string[][] {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(<MessageMarkdown content={content} log={false} />);
  return [...document.querySelectorAll('code')].map(code => [...code.classList]);
}

test('a code block keeps the highlighter classes and none of the inline code look', () => {
  const block = codeClasses('```ts\nconst a = 1;\n```');
  const unlabelled = codeClasses('```\n12 pass\n```');
  expect(block).toEqual([['hljs', 'language-ts']]);
  expect(unlabelled).toEqual([[]]);
});

/** The text of each file chip a sent user message renders; a chip is what carries a title. */
function chips(metadata: Record<string, unknown>): (string | undefined)[] {
  const { document } = new Window();
  const message = toMessage({
    id: 'm1',
    role: 'user',
    content: 'see these',
    created_at: '2026-10-02T10:00:00.000Z',
    metadata: JSON.stringify(metadata),
  });
  document.body.innerHTML = renderToStaticMarkup(<MessageItem message={message} />);
  return [...document.querySelectorAll('span[title]')].map(name => name.parentElement?.textContent);
}

test('a user message shows the name and size of each file sent with it, and nothing without files', () => {
  const files = [
    { name: 'shot.png', mimeType: 'image/png', size: 2048 },
    { name: 'notes.md', mimeType: 'text/markdown', size: 12 },
  ];
  expect(chips({ files })).toEqual(['shot.png2 KB', 'notes.md12 B']);
  expect(chips({})).toEqual([]);
});
