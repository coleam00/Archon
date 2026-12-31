import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Env, Hono, Schema } from 'hono';
import { serveStatic } from '@hono/bun';
import { renderIndexHtml } from './base-path';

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

/**
 * Register the web UI routes on `app`. The `*` SPA fallback must be registered
 * after every API route, so call this last. It answers an unmatched path with
 * the SPA shell only when the request asks for HTML and the path is not under
 * `/api`; anything else gets a 404.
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
    // The shell is for a browser navigating to a page, which asks for HTML. A
    // monitor, script or JSON client on a retired or mistyped URL gets a 404,
    // not a 200 that looks like success. An `/api` path is never a page.
    const isApi = c.req.path === '/api' || c.req.path.startsWith('/api/');
    if (isApi) return c.notFound();
    // The answer depends on Accept, so a cache must key on it.
    c.header('Vary', 'Accept');
    if (!(c.req.header('Accept') ?? '').includes('text/html')) return c.notFound();
    let html: string;
    try {
      html = await readFile(join(webDistPath, 'index.html'), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return c.notFound();
      throw err;
    }
    c.header('Cache-Control', HTML_CACHE_CONTROL);
    return c.html(renderIndexHtml(html, basePath));
  });
}
