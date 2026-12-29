import { expect, spyOn, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { writeDocsFolder } from '../docs/docs-folder';
import { readDocsSite } from '../docs/docs-site';
import { docsCommand } from './docs';

const track = trackTempRoots();

const PACKS = new Map([
  [
    'demo-pack',
    new Map([
      ['README.md', 'Pack guide.\n'],
      ['flow/flow.yaml', 'name: flow\n'],
    ]),
  ],
]);

const page = (title: string, extra = '', body = `${title} body.\n`): string =>
  `---\ntitle: ${title}\ndescription: Read for ${title}.\n${extra}---\n\n${body}`;

const SITE: Record<string, string> = {
  'sidebar.json': JSON.stringify([
    { label: 'Reference pages', directory: 'lookup' },
    { label: 'How-to', directory: 'howto' },
  ]),
  'docs/landing.mdx': page('Landing'),
  'docs/howto/index.md': page('Guides', 'sidebar:\n  order: 0\n'),
  'docs/howto/alpha.md': page('Alpha', 'sidebar:\n  order: 2\n'),
  'docs/howto/zeta.md': page('Zeta', 'sidebar:\n  order: 1\n'),
  'docs/howto/hidden.md': page('Hidden', 'draft: true\n'),
  'docs/lookup/cli.md': page(
    'CLI',
    '',
    [
      'Intro.',
      '',
      '## `run <id>` and [more](/howto/)',
      '',
      '```bash',
      '# Notes',
      '```',
      '',
      '### Notes',
      'First.',
      '',
      '## Other',
      '',
      '### Notes',
      'Second.',
      '',
      '## Providers -- Claude',
      '',
      '## Add `--pack <id>`',
    ].join('\n')
  ).replaceAll('\n', '\r\n'),
  'docs/howto/tabs.mdx': page(
    'Tabs',
    '',
    `import UpgradePages from './UpgradePages.astro';

Before.

:::caution[Take \`care\`]
Quoted.

\`\`\`md
:::note
\`\`\`
:::

\`\`\`tsx
import x from 'x';
<Card />
\`\`\`

<UpgradePages />

<!-- generated -->
After.
`
  ),
};

async function siteRoot(): Promise<string> {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-docs-')));
  for (const [path, content] of Object.entries(SITE)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

/** Runs `archon docs` over the fixture site, writing its folder under `root`. */
async function docs(args: string[], root?: string) {
  const site = await siteRoot();
  let out = '';
  const write = spyOn(process.stdout, 'write').mockImplementation(((
    chunk: string,
    done?: () => void
  ) => {
    out += chunk;
    done?.();
    return true;
  }) as typeof process.stdout.write);
  const error = spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const code = await docsCommand(args, {
      groups: await readDocsSite(site),
      readPacks: async () => PACKS,
      root: root ?? join(site, 'written'),
      version: '1.2.3',
    });
    return { code, out, err: error.mock.calls.flat().join('\n') };
  } finally {
    write.mockRestore();
    error.mockRestore();
  }
}

test('the index follows the sidebar, says when to read each page and names a folder holding them', async () => {
  const { code, out } = await docs([]);
  expect(code).toBe(0);
  expect(out.slice(out.indexOf('Reference pages'))).toBe(
    [
      'Reference pages',
      '  lookup/cli: Read for CLI.',
      '',
      'How-to',
      '  howto: Read for Guides.',
      '  howto/zeta: Read for Zeta.',
      '  howto/alpha: Read for Alpha.',
      '  howto/tabs: Read for Tabs.',
      '',
      'Examples (workflow packs this Archon carries)',
      '  examples/demo-pack/: 2 files. Start with its README.md. Copy it into a project: archon plugin copy demo-pack',
      '',
    ].join('\n')
  );
  const folder = /^Files: (.*)$/m.exec(out)?.[1] ?? '';
  expect(await readFile(join(folder, 'howto.md'), 'utf8')).toBe('# Guides\n\nGuides body.\n');
  expect(await readFile(join(folder, 'examples/demo-pack/flow/flow.yaml'), 'utf8')).toBe(
    'name: flow\n'
  );
});

test('site syntax becomes plain Markdown and code keeps its text', async () => {
  const { out } = await docs(['howto/tabs']);
  expect(out).toBe(`# Tabs

Before.

> **Caution: Take \`care\`**
>
> Quoted.
>
> \`\`\`md
> :::note
> \`\`\`

\`\`\`tsx
import x from 'x';
<Card />
\`\`\`

- [Guides](/howto/)
- [Zeta](/howto/zeta/)
- [Alpha](/howto/alpha/)

After.
`);
});

test.each(['lookup/cli', '/lookup/cli/', 'lookup/cli.md', 'https://archon.diy/lookup/cli/'])(
  'prints a page named %s',
  async reference => {
    const { code, out } = await docs([reference]);
    expect(code).toBe(0);
    expect(out).toStartWith('# CLI\n\nIntro.\n');
  }
);

test('an anchor prints its section, named as the site names it', async () => {
  const section = await docs(['/lookup/cli/#run-id-and-more']);
  expect(section.out).toStartWith('## `run <id>`');
  expect(section.out).toEndWith('### Notes\nFirst.\n');
  expect((await docs(['lookup/cli#notes'])).out).toBe('### Notes\nFirst.\n');
  expect((await docs(['lookup/cli#notes-1'])).out).toBe('### Notes\nSecond.\n');
  expect((await docs(['lookup/cli#providers--claude'])).out).toBe('## Providers -- Claude\n');
  expect((await docs(['lookup/cli#add---pack-id'])).out).toBe('## Add `--pack <id>`\n');
  expect(await docs(['lookup/cli#nope'])).toMatchObject({ code: 1, out: '' });
});

test('an unknown page fails and names near matches', async () => {
  const typo = await docs(['lookup/clii']);
  expect(typo).toMatchObject({ code: 1, out: '' });
  expect(typo.err).toContain('Did you mean: lookup/cli?');
  expect((await docs(['alpha'])).err).toContain('Did you mean: howto/alpha?');
});

test('an example folder lists its files and an example file prints', async () => {
  expect((await docs(['examples/demo-pack'])).out).toBe(
    'examples/demo-pack/README.md\nexamples/demo-pack/flow/flow.yaml\n'
  );
  expect((await docs(['examples/demo-pack/README.md'])).out).toBe('Pack guide.\n');
  expect((await docs(['examples/absent'])).code).toBe(1);
});

test('writers at once agree on one complete folder, which replaces older versions', async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-docs-folder-')));
  const old = await writeDocsFolder(root, '1.0.0', new Map([['a.md', 'old']]));
  const files = new Map(Array.from({ length: 40 }, (_, i) => [`d${i % 4}/${i}.md`, `page ${i}`]));
  const folders = await Promise.all(
    Array.from({ length: 6 }, () => writeDocsFolder(root, '1.1.0', files))
  );
  expect(new Set(folders).size).toBe(1);
  const folder = folders[0] ?? '';
  for (const [path, content] of files)
    expect(await readFile(join(folder, path), 'utf8')).toBe(content);
  expect(await stat(old).catch(() => undefined)).toBeUndefined();
  expect(await readdir(root)).toHaveLength(1);
});

test('a folder being written is not visible under its name until it is complete', async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-docs-partial-')));
  const seen: string[] = [];
  // Looks at the root before each file is handed to the writer.
  class Watched extends Map<string, string> {
    override *[Symbol.iterator](): MapIterator<[string, string]> {
      for (const entry of super.entries()) {
        seen.push(...readdirSync(root));
        yield entry;
      }
    }
  }
  const files = new Watched([
    ['a.md', 'a'],
    ['b.md', 'b'],
  ]);
  const folder = await writeDocsFolder(root, '1.1.0', files);
  expect(seen).not.toBeEmpty();
  expect(seen).not.toContain(basename(folder));
});

test('without a writable home the index says so and pages still print', async () => {
  // A path under a file cannot be created by any user, root included.
  const file = join(track(await mkdtemp(join(tmpdir(), 'archon-docs-readonly-'))), 'file');
  await writeFile(file, '');
  const index = await docs([], join(file, 'docs'));
  expect(index.code).toBe(0);
  expect(index.out).toContain(`Files: none, ${join(file, 'docs')} cannot be written`);
  expect(index.out).toContain('  lookup/cli: Read for CLI.');
  expect((await docs(['howto'], join(file, 'docs'))).out).toBe('# Guides\n\nGuides body.\n');
});
