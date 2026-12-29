import { expect, test } from 'bun:test';
import { brokenLinks } from './links';

const check = (
  pages: Record<string, string>,
  redirects: Record<string, string> = {},
  otherAddresses: string[] = []
): Promise<string[]> =>
  brokenLinks({ pages: new Map(Object.entries(pages)), redirects, otherAddresses });

const page = (body: string): string => `---\ntitle: A page\n---\n\n${body}\n`;

test('a renamed heading breaks the link from another page, and both ends are named', async () => {
  const guide = page('See [the check](/reference/tool/#trigger-check).');
  expect(
    await check({ 'topics/a.md': guide, 'reference/tool.md': page('## Trigger check') })
  ).toEqual([]);
  expect(
    await check({ 'topics/a.md': guide, 'reference/tool.md': page('## Trigger list') })
  ).toEqual([
    'topics/a.md links to /reference/tool/#trigger-check: /reference/tool/ has no heading "trigger-check"',
  ]);
});

test('a link to a missing page is reported however it is written', async () => {
  expect(
    await check({
      'docs.mdx':
        '---\ntitle: Docs\nhero:\n  actions:\n    - text: Go\n      link: /hero-gone/\n---\n\n<LinkCard title="Card" href="/card-gone/" />\n',
      'topics/index.md': page(
        '[a](./b.md), [b](../topics/b/), [no slash](/topics/b), [out](https://example.com/x#y)'
      ),
      'topics/b.md': page('[missing](#here)'),
    })
  ).toEqual([
    'docs.mdx links to /hero-gone/: no such page',
    'docs.mdx links to /card-gone/: no such page',
    'topics/index.md links to ./b.md: no such page',
    'topics/b.md links to #here: /topics/b/ has no heading "here"',
  ]);
});

test('a redirect counts as a page, and must lead to one', async () => {
  const pages = {
    'a.md': page('[old](/old/) [old heading](/old/#part) [site page](/roadmap/#any)'),
    'new.md': page('## Part'),
  };
  expect(
    await check(
      pages,
      { '/old/': '/new/#part', '/older/': '/gone/', '/oldest/': '/new/#gone' },
      ['/roadmap/']
    )
  ).toEqual([
    'a.md links to /old/#part: /old/ has no heading "part"',
    'redirect /older/ leads to /gone/: no such page',
    'redirect /oldest/ leads to /new/#gone: /new/ has no heading "gone"',
  ]);
});

test('heading ids are the ones the site gives', async () => {
  const headings = page(
    [
      '## Before -- after',
      '## The `--flag` option',
      '## `snake_case` name',
      '## Café',
      '## Twice',
      '## Twice',
      '```md\n## In a fence\n```',
    ].join('\n\n')
  );
  const links = [
    'before--after',
    'the---flag-option',
    'snake_case-name',
    'café',
    'twice-1',
    'in-a-fence',
  ];
  expect(
    await check({
      'a.md': headings,
      'b.md': page(links.map(id => `[x](/a/#${id})`).join(' ')),
    })
  ).toEqual(['b.md links to /a/#in-a-fence: /a/ has no heading "in-a-fence"']);
});
