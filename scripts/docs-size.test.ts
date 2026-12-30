import { expect, test } from 'bun:test';
import { countedWords, DOCS_DIR, GENERATED_PAGE, isOperatorPage } from './docs-size';

test('the size rules hold operator pages only', () => {
  const held = (path: string): boolean => isOperatorPage(`${DOCS_DIR}/${path}`);
  expect(['docs.mdx', 'guides/a.md'].map(held)).toEqual([true, true]);
  expect(['upgrading/a.md', 'contributing/a.md', 'brand/a.md', 'guides/a.png'].map(held)).toEqual([
    false,
    false,
    false,
    false,
  ]);
});

test('a generated page counts no words', () => {
  const frontmatter = '---\ntitle: One\n---\n\n';
  expect(countedWords(`${frontmatter}two words\n`)).toBe(6);
  expect(countedWords(`${frontmatter}${GENERATED_PAGE}a script -->\n\ntwo words\n`)).toBe(0);
});
