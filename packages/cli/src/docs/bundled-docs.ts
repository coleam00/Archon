/**
 * The docs pages `archon docs` serves, read from the docs site's content at import.
 *
 * A compiled binary gets the pages as literals instead: `scripts/compile-archon.ts`
 * substitutes this module at compile time and never writes it to the checkout.
 */
import { fileURLToPath } from 'node:url';
import { type DocsGroup, readDocsSite } from './docs-site';

export const BUNDLED_DOCS: readonly DocsGroup[] = await readDocsSite(
  fileURLToPath(new URL('../../../docs-web/src/content', import.meta.url))
);
