import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMarkdownProcessor, parseFrontmatter } from '@astrojs/markdown-remark';
import { redirects } from './redirects';

/**
 * Finds internal links to a page or heading the site does not have. `bun run check:ratchet` runs
 * it from the repository root. Pages are rendered with the site's own Markdown renderer, so
 * heading ids come from the rule the site uses.
 *
 * What it does not see:
 * - `.mdx` pages are read as Markdown, so a Markdown link inside a component with no blank line
 *   around it is missed.
 * - Addresses only a build knows (a plugin's page, `llms.txt`, a page's `.md` mirror) are not in
 *   the site it checks against, so a link to one is reported as missing.
 */

export interface Site {
  /** File path relative to `src/content/docs` → its source. */
  pages: ReadonlyMap<string, string>;
  /** Addresses that exist outside the docs pages. Their headings are not known. */
  otherAddresses: readonly string[];
  redirects: Readonly<Record<string, string>>;
}

/** Stands in for the site's host, so that `new URL` can resolve and compare addresses. */
const ORIGIN = 'https://site.invalid';

interface RenderedPage {
  file: string;
  url: URL;
  anchors: Set<string>;
  links: Set<string>;
}

/** `reference/cli.md` is `/reference/cli/`; `guides/index.md` is `/guides/`. */
function pageUrl(file: string): URL {
  const route = file.replace(/\.(mdx?|astro)$/, '').replace(/(^|\/)index$/, '$1');
  return new URL(route === '' || route.endsWith('/') ? `/${route}` : `/${route}/`, ORIGIN);
}

/** The hash as a URL spells it, so an id compares equal to a link that percent-encodes it. */
const anchor = (id: string): string => new URL(`#${id}`, ORIGIN).hash;

type Renderer = Awaited<ReturnType<typeof createMarkdownProcessor>>;

async function renderPage(renderer: Renderer, file: string, source: string): Promise<RenderedPage> {
  const { frontmatter, content } = parseFrontmatter(source);
  const { code } = await renderer.render(content);
  const anchors = new Set<string>();
  const heroActions: { link: string }[] = frontmatter.hero?.actions ?? [];
  const links = new Set(heroActions.map(action => action.link));
  new HTMLRewriter()
    .on('[id]', {
      element: element => {
        anchors.add(anchor(element.getAttribute('id') ?? ''));
      },
    })
    .on('[href]', {
      element: element => {
        links.add(element.getAttribute('href') ?? '');
      },
    })
    .transform(code);
  return { file, url: pageUrl(file), anchors, links };
}

/** One message per page and link, naming both ends. */
export async function brokenLinks(site: Site): Promise<string[]> {
  const renderer = await createMarkdownProcessor({ syntaxHighlight: false });
  const pages = await Promise.all(
    [...site.pages].map(([file, source]) => renderPage(renderer, file, source))
  );
  // Address → its anchors, or null where they are not known and any heading is accepted.
  const addresses = new Map<string, ReadonlySet<string> | null>([
    ...site.otherAddresses.map(address => [address, null] as const),
    // A redirect drops the heading, so a link to one may not name any.
    ...Object.keys(site.redirects).map(address => [address, new Set<string>()] as const),
    ...pages.map(page => [page.url.pathname, page.anchors] as const),
  ]);

  const problem = (link: string, from: URL): string | null => {
    const target = new URL(link, from);
    if (target.origin !== ORIGIN) return null;
    const address = [target.pathname, `${target.pathname}/`].find(path => addresses.has(path));
    if (address === undefined) return `${link}: no such page`;
    const anchors = addresses.get(address);
    if (target.hash === '' || !anchors || anchors.has(target.hash)) return null;
    return `${link}: ${address} has no heading "${target.hash.slice(1)}"`;
  };

  const broken: string[] = [];
  for (const page of pages) {
    for (const link of page.links) {
      const found = problem(link, page.url);
      if (found !== null) broken.push(`${page.file} links to ${found}`);
    }
  }
  for (const [address, target] of Object.entries(site.redirects)) {
    const found = problem(target, new URL(address, ORIGIN));
    if (found !== null) broken.push(`redirect ${address} leads to ${found}`);
  }
  return broken;
}

function filesUnder(directory: string, pattern = '**/*'): string[] {
  return [...new Bun.Glob(pattern).scanSync({ cwd: directory })]
    .map(file => file.replaceAll('\\', '/'))
    .sort();
}

/** `roadmap.astro` is `/roadmap/`; `plugins/catalog.json.ts` is `/plugins/catalog.json`. */
function routeAddress(file: string): string {
  return file.endsWith('.astro') ? pageUrl(file).pathname : `/${file.replace(/\.ts$/, '')}`;
}

/** The broken links of this checkout's docs site. */
export function brokenSiteLinks(): Promise<string[]> {
  const docs = join(import.meta.dir, 'content/docs');
  return brokenLinks({
    pages: new Map(
      filesUnder(docs, '**/*.{md,mdx}').map(file => [file, readFileSync(join(docs, file), 'utf8')])
    ),
    otherAddresses: [
      // A route with a parameter has no address of its own.
      ...filesUnder(join(import.meta.dir, 'pages'))
        .filter(file => !file.includes('['))
        .map(routeAddress),
      ...filesUnder(join(import.meta.dir, '../public')).map(file => `/${file}`),
    ],
    redirects,
  });
}
