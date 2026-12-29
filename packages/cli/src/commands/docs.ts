/**
 * `archon docs [<page>[#<heading>]]`: this version's documentation, carried by the build, so
 * it matches the installed Archon and needs no network. Without a page it writes every page
 * and example pack to a folder an agent can open and grep, and prints what to read when.
 */
import { findSimilar } from '@archon/workflows/fuzzy-match';
import type { BundledPacks } from '@archon/workflows/bundled-scope';
import { type DocsGroup, docsSection } from '../docs/docs-site';
import { type DocsFiles, writeDocsFolder } from '../docs/docs-folder';
import { fail } from '../routes/context';
import type { PlainExit } from '../utils/exit-codes';
import { writeStdout } from '../utils/stdout';

export interface DocsEnvironment {
  groups: readonly DocsGroup[];
  /** Loaded only for the index and for an example: a page needs no pack. */
  readPacks: () => Promise<BundledPacks>;
  /** The directory the documentation folder is written into. */
  root: string;
  version: string;
  json?: boolean;
}

const EXAMPLES = 'examples';

export async function docsCommand(
  args: readonly string[],
  env: DocsEnvironment
): Promise<PlainExit> {
  const [page, ...rest] = args;
  if (rest.length > 0) return await fail(env.json, 'Usage: archon docs [<page>[#<heading>]]');
  if (page === undefined) return await printIndex(env);
  const { path, anchor } = parseReference(page);
  return path === EXAMPLES || path.startsWith(`${EXAMPLES}/`)
    ? await printExample(path, env)
    : await printPage(path, anchor, env);
}

/** Takes a page as an operator meets it: a slug, a link in a page, a site URL or a file here. */
function parseReference(reference: string): { path: string; anchor: string } {
  const local = URL.canParse(reference)
    ? new URL(reference).pathname + new URL(reference).hash
    : reference;
  const [path = '', anchor = ''] = local.split('#', 2);
  return { path: path.replace(/^\/+|\/+$/g, ''), anchor };
}

async function printPage(path: string, anchor: string, env: DocsEnvironment): Promise<PlainExit> {
  const slug = path.replace(/\.mdx?$/, '').replace(/\/index$/, '');
  const pages = env.groups.flatMap(group => group.pages);
  const page = pages.find(candidate => candidate.slug === slug);
  if (page === undefined) return await fail(env.json, unknownPage(slug, pages));
  const text = anchor === '' ? page.markdown : docsSection(page.markdown, anchor);
  if (text === undefined)
    return await fail(
      env.json,
      `Error: ${slug} has no heading "#${anchor}". Print the whole page: archon docs ${slug}`
    );
  await writeStdout(text);
  return 0;
}

function unknownPage(slug: string, pages: readonly { slug: string }[]): string {
  const slugs = pages.map(page => page.slug);
  const leaf = slug.slice(slug.lastIndexOf('/') + 1);
  const near = new Set([
    ...(leaf === '' ? [] : slugs.filter(candidate => candidate.includes(leaf))),
    ...findSimilar(slug, slugs),
  ]);
  const hint = near.size === 0 ? '' : ` Did you mean: ${[...near].slice(0, 5).join(', ')}?`;
  return `Error: no docs page "${slug}".${hint} List the pages: archon docs`;
}

/** An example file, or for a folder the files in it. */
async function printExample(path: string, env: DocsEnvironment): Promise<PlainExit> {
  const files = exampleFiles(await env.readPacks());
  const content = files.get(path);
  if (content !== undefined) {
    await writeStdout(content);
    return 0;
  }
  const inside = [...files.keys()].filter(file => file.startsWith(`${path}/`));
  if (inside.length === 0)
    return await fail(env.json, `Error: no example "${path}". List them: archon docs ${EXAMPLES}`);
  await writeStdout(`${inside.join('\n')}\n`);
  return 0;
}

function exampleFiles(packs: BundledPacks): DocsFiles {
  return new Map(
    [...packs].flatMap(([pack, files]) =>
      [...files].map(([path, content]) => [`${EXAMPLES}/${pack}/${path}`, content] as const)
    )
  );
}

async function printIndex(env: DocsEnvironment): Promise<PlainExit> {
  const packs = await env.readPacks();
  const pages = env.groups.flatMap(group => group.pages);
  const files: DocsFiles = new Map([
    ...pages.map(page => [`${page.slug}.md`, page.markdown] as const),
    ...exampleFiles(packs),
  ]);
  const lines = [
    `Archon ${env.version} documentation. Read a page when its line covers your question.`,
    '',
    ...(await folderLines(env, files)),
    'Print a page: archon docs <page>. One section: archon docs <page>#<heading>',
    'A link to /<page>/#<heading> inside a page names a page here the same way.',
  ];
  for (const { label, pages: grouped } of env.groups)
    lines.push('', label, ...grouped.map(page => `  ${page.slug}: ${page.description}`));
  if (packs.size > 0) {
    lines.push('', 'Examples (workflow packs this Archon carries)');
    for (const [pack, packFiles] of packs) {
      const start = packFiles.has('README.md') ? ' Start with its README.md.' : '';
      lines.push(
        `  ${EXAMPLES}/${pack}/: ${packFiles.size} files.${start} Copy it into a project: archon plugin copy ${pack}`
      );
    }
  }
  await writeStdout(`${lines.join('\n')}\n`);
  return 0;
}

/** A home that cannot be written still gets the index: every page prints without the folder. */
async function folderLines(env: DocsEnvironment, files: DocsFiles): Promise<string[]> {
  try {
    const folder = await writeDocsFolder(env.root, env.version, files);
    return [`Files: ${folder}`, 'Each page is <page>.md in that folder; search it with grep.'];
  } catch (error) {
    return [
      `Files: none, ${env.root} cannot be written (${(error as Error).message}).`,
      'Pages still print with the command below.',
    ];
  }
}
