const BASE_PATH_RE = /^(\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)+$/;

/**
 * `ARCHON_BASE_PATH`: the path prefix the UI is published under by a reverse
 * proxy that strips it before forwarding (e.g. `/tools/archon`). Routes stay at
 * the root; only the URLs the browser builds carry the prefix. Empty when unset.
 */
export function parseBasePath(raw: string | undefined): string {
  const value = (raw ?? '').trim().replace(/\/+$/, '');
  if (value === '') return '';
  if (!BASE_PATH_RE.test(value)) {
    throw new Error(
      `ARCHON_BASE_PATH must be a path like /tools/archon (letters, digits, . _ ~ -), got "${raw ?? ''}"`
    );
  }
  return value;
}

/**
 * The built `index.html` (Vite `base: './'`) with its relative asset URLs made
 * absolute under `basePath`, which a deep route like `/runs/x` needs. A base
 * path is announced to the app (`web/src/lib/base-path-meta.ts`) in a meta tag,
 * absent at the root.
 */
export function renderIndexHtml(html: string, basePath: string): string {
  const withAssets = html.replace(/(\s(?:src|href))="\.\//g, `$1="${basePath}/`);
  if (basePath === '') return withAssets;
  return withAssets.replace(
    '<head>',
    `<head>\n    <meta name="archon-base-path" content="${basePath}" />`
  );
}
