/**
 * The size rules for docs pages, without git: `check-ratchet.ts` reads both sides of a change and
 * reports what `docsGrowth` refuses.
 */

export const DOCS_DIR = 'packages/docs-web/src/content/docs';

export interface DocsCeilings {
  /** Words one page may have and still grow. */
  page: number;
  /** Words the operator pages may have together and still grow. */
  total: number;
}

export const DOCS_CEILINGS: DocsCeilings = { page: 3000, total: 100_000 };

/** A finding of the ratchet, and the `Ratchet-Allow:` value that waives it. */
export interface Growth {
  finding: string;
  key: string;
}

export interface DocsChange {
  path: string;
  /** The page's path at the merge base, or null for a new one. */
  basePath: string | null;
  before: number;
  after: number;
}

export function isDocsPage(path: string): boolean {
  return path.startsWith(`${DOCS_DIR}/`) && /\.mdx?$/.test(path);
}

const under = (path: string, directories: readonly string[]): boolean =>
  directories.some(directory => path.startsWith(`${DOCS_DIR}/${directory}/`));

/** Contributor and brand pages are not written for operators, so no size rule holds them. */
const hasPageCeiling = (path: string): boolean =>
  isDocsPage(path) && !under(path, ['contributing', 'brand']);

/** Whether a page counts in the total. `upgrading/` gains a page per release, so it does not. */
const inTotal = (path: string): boolean => hasPageCeiling(path) && !under(path, ['upgrading']);

/**
 * Words as `wc -w` counts them, over the whole file. Generated text does not count, because it
 * grows with its source and not by an edit: neither a page marked `AUTO-GENERATED` nor a block
 * between `BEGIN GENERATED` and `END GENERATED` comments.
 */
export function countedWords(source: string): number {
  const body = source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  if (body.trimStart().startsWith('<!-- AUTO-GENERATED')) return 0;
  const written = source.replace(
    /<!-- BEGIN GENERATED[^>]*-->[\s\S]*?<!-- END GENERATED[^>]*-->/g,
    ' '
  );
  return written.split(/\s+/).filter(word => word !== '').length;
}

/** A page this change leaves above the page ceiling and longer than it was. */
function pageGrowth({ path, before, after }: DocsChange, ceiling: number): Growth[] {
  if (!hasPageCeiling(path) || after <= ceiling || after <= before) return [];
  return [{ finding: `${path}: ${before} -> ${after} words (+${after - before})`, key: path }];
}

/** The operator pages together, when this change leaves them above the ceiling and longer. */
function totalGrowth(
  changes: readonly DocsChange[],
  headWords: ReadonlyMap<string, number>,
  ceiling: number
): Growth[] {
  // Each side counts by its own path, so a move into or out of an uncounted folder shows.
  const differences = changes.map(({ path, basePath, before, after }) => ({
    path,
    words: (inTotal(path) ? after : 0) - (basePath !== null && inTotal(basePath) ? before : 0),
  }));
  const difference = differences.reduce((sum, { words }) => sum + words, 0);
  const total = [...headWords].reduce(
    (sum, [path, words]) => (inTotal(path) ? sum + words : sum),
    0
  );
  if (total <= ceiling || difference <= 0) return [];
  const grown = differences
    .filter(({ words }) => words > 0)
    .map(({ path, words }) => `${path.slice(DOCS_DIR.length + 1)} +${words}`);
  return [
    {
      finding: `${DOCS_DIR}: ${total - difference} -> ${total} words in the operator pages together (+${difference}): ${grown.join(', ')}`,
      key: DOCS_DIR,
    },
  ];
}

/** Every size rule the change breaks. `headWords` holds each docs page as the change leaves it. */
export function docsGrowth(
  changes: readonly DocsChange[],
  headWords: ReadonlyMap<string, number>,
  ceilings: DocsCeilings
): Growth[] {
  return [
    ...changes.flatMap(change => pageGrowth(change, ceilings.page)),
    ...totalGrowth(changes, headWords, ceilings.total),
  ];
}
