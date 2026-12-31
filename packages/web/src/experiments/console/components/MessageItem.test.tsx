import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageMarkdown } from './MessageItem';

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
