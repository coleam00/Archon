/**
 * The docs site's pages as `archon docs` serves them: grouped and ordered as the site's
 * sidebar does, in Markdown that needs no site to read. `bundled-docs.ts` reads them from
 * the checkout; `scripts/compile-archon.ts` embeds the same value in a binary.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { type FenceState, nextFence, plainMarkdown } from './plain-markdown';

export interface DocsPage {
  /** The page's site path without its slashes, such as `reference/cli`. */
  readonly slug: string;
  /** The frontmatter `description`: when to read the page. */
  readonly description: string;
  /** The page with its title as the first heading. */
  readonly markdown: string;
}

export interface DocsGroup {
  readonly label: string;
  readonly pages: readonly DocsPage[];
}

/** `sidebar.json`, which the site's own sidebar is built from. */
const sidebarSchema = z.array(z.object({ label: z.string(), directory: z.string() }));

const frontmatterSchema = z.object({
  title: z.string(),
  description: z.string(),
  draft: z.boolean().default(false),
  sidebar: z.object({ order: z.number().optional() }).default({}),
});

const PAGE_EXTENSION = /\.mdx?$/;
const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;

/**
 * The pages of every sidebar group under `contentRoot` (the site's `src/content`). A page
 * outside the groups, such as the landing page, is not documentation and is left out.
 */
export async function readDocsSite(contentRoot: string): Promise<DocsGroup[]> {
  const sidebar = sidebarSchema.parse(
    JSON.parse(await readFile(join(contentRoot, 'sidebar.json'), 'utf8'))
  );
  return await Promise.all(
    sidebar.map(async ({ label, directory }) => ({
      label,
      pages: await readGroup(join(contentRoot, 'docs'), directory),
    }))
  );
}

async function readGroup(docsRoot: string, directory: string): Promise<DocsPage[]> {
  const files = (await readdir(join(docsRoot, directory), { recursive: true }))
    .filter(file => PAGE_EXTENSION.test(file))
    .map(file => `${directory}/${file.replaceAll('\\', '/')}`);
  const pages = await Promise.all(files.map(file => readPage(docsRoot, file)));
  return pages
    .filter(({ draft }) => !draft)
    .sort((a, b) => a.order - b.order || a.page.slug.localeCompare(b.page.slug))
    .map(({ page }) => page);
}

async function readPage(
  docsRoot: string,
  file: string
): Promise<{ page: DocsPage; order: number; draft: boolean }> {
  const source = (await readFile(join(docsRoot, file), 'utf8')).replace(/\r\n/g, '\n');
  const block = FRONTMATTER.exec(source);
  const parsed = frontmatterSchema.safeParse(block ? parseYaml(block[1] ?? '') : undefined);
  if (!parsed.success)
    throw new Error(`Docs page ${file}: ${z.prettifyError(parsed.error)}`, { cause: parsed.error });
  const { title, description, draft, sidebar } = parsed.data;
  const body = plainMarkdown(source.slice(block?.[0].length ?? 0), { mdx: file.endsWith('.mdx') });
  return {
    page: {
      // The site's path for the file: `index` names its folder.
      slug: file.replace(PAGE_EXTENSION, '').replace(/\/index$/, ''),
      description: description.trim().replace(/\s+/g, ' '),
      markdown: `# ${title}\n\n${body}`,
    },
    // Starlight puts pages without an order last.
    order: sidebar.order ?? Number.MAX_SAFE_INTEGER,
    draft,
  };
}

/** The site's anchor for a heading's Markdown, before it numbers repeats. */
function anchorOf(heading: string): string {
  return heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
    .replaceAll(' ', '-');
}

interface Heading {
  line: number;
  level: number;
  anchor: string;
}

/** The headings the site gives an anchor: all but the first line, which is the page's title. */
function headingsOf(lines: readonly string[]): Heading[] {
  const headings: Heading[] = [];
  const seen = new Map<string, number>();
  let fence: FenceState;
  for (const [line, text] of lines.entries()) {
    const heading = fence === undefined ? /^(#{1,6}) +(.*)$/.exec(text) : null;
    fence = nextFence(fence, text);
    if (heading === null || line === 0) continue;
    const [, marks = '', title = ''] = heading;
    const base = anchorOf(title);
    const repeats = seen.get(base) ?? 0;
    seen.set(base, repeats + 1);
    headings.push({
      line,
      level: marks.length,
      anchor: repeats === 0 ? base : `${base}-${repeats}`,
    });
  }
  return headings;
}

/**
 * The section of `markdown` under the heading the site gives `anchor`, down to the next
 * heading of its level or above; undefined when no heading has it.
 */
export function docsSection(markdown: string, anchor: string): string | undefined {
  const lines = markdown.split('\n');
  const headings = headingsOf(lines);
  const start = headings.find(heading => heading.anchor === anchor);
  if (start === undefined) return undefined;
  const end = headings.find(({ line, level }) => line > start.line && level <= start.level);
  return `${lines.slice(start.line, end?.line).join('\n').trimEnd()}\n`;
}
