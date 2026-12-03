import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Env, Hono, Schema } from 'hono';
import { serveStatic } from 'hono/bun';

/**
 * Serve the built web UI with the Cache-Control policy of a hashed-asset SPA
 * (#3383).
 *
 * The two halves want opposite answers:
 *
 * - `/assets/*` filenames carry a content hash, so the bytes behind a name
 *   never change. Safe to keep indefinitely and never revalidate.
 * - `index.html` names those hashes, so a stale copy pins the browser to a
 *   bundle hash that is no longer on disk. It must be revalidated on every
 *   load, which `no-cache` permits while still allowing a 304.
 *
 * Without these headers, browsers and CDNs fall back to heuristic caching and
 * invent their own expiry, so a deploy can silently appear not to have happened.
 *
 * Each route sets the policy for what it serves. Classifying the resolved file
 * path instead is wrong: `webDistPath` is absolute, so an install under a
 * directory named `assets` would make `index.html` immutable.
 */

/** `Cache-Control` value for content-hashed assets: cache forever, never revalidate. */
export const IMMUTABLE_ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/** `Cache-Control` value for the SPA entry point: revalidate on every load. */
export const HTML_CACHE_CONTROL = 'no-cache';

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
 * absolute under `basePath`, which a deep route like `/runs/x` needs, and the
 * base path announced to the app (`lib/base-path.ts`).
 */
export function renderIndexHtml(html: string, basePath: string): string {
  return html
    .replace(/(\s(?:src|href))="\.\//g, `$1="${basePath}/`)
    .replace('<head>', `<head>\n    <meta name="archon-base-path" content="${basePath}" />`);
}

/**
 * Register the web UI routes on `app`. The `*` SPA fallback must be registered
 * after every API route, so call this last.
 */
export function serveWebUi<E extends Env, S extends Schema, B extends string>(
  app: Hono<E, S, B>,
  webDistPath: string,
  basePath = ''
): void {
  app.use(
    '/assets/*',
    serveStatic({
      root: webDistPath,
      onFound: (_path, c) => {
        c.header('Cache-Control', IMMUTABLE_ASSET_CACHE_CONTROL);
      },
    })
  );
  app.use(
    '/attention-sw.js',
    serveStatic({
      root: webDistPath,
      path: 'attention-sw.js',
      onFound: (_path, c) => {
        c.header('Cache-Control', HTML_CACHE_CONTROL);
      },
    })
  );
  app.use('/favicon.png', serveStatic({ root: webDistPath, path: 'favicon.png' }));
  app.get('*', async c => {
    let html: string;
    try {
      html = await readFile(join(webDistPath, 'index.html'), 'utf8');
    } catch {
      return c.notFound();
    }
    c.header('Cache-Control', HTML_CACHE_CONTROL);
    return c.html(renderIndexHtml(html, basePath));
  });
}
