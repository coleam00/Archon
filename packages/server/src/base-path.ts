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
 * The built `index.html` as served under `basePath`. The build references its
 * entry, stylesheet and favicon from the root (`/assets/...`), so a deep route
 * like `/runs/x` loads them; under a base path they move under the prefix, and
 * the prefix is announced to the app (`web/src/lib/base-path-meta.ts`) in a meta
 * tag. At the root the file is served as built.
 */
export function renderIndexHtml(html: string, basePath: string): string {
  if (basePath === '') return html;
  return html
    .replace(/(\s(?:src|href))="\/(?!\/)/g, `$1="${basePath}/`)
    .replace('<head>', `<head>\n    <meta name="archon-base-path" content="${basePath}" />`);
}
