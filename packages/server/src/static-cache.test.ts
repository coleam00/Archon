import { afterAll, describe, test, expect } from 'bun:test';
import { Hono } from 'hono';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { webPushPayloadSchema } from '@archon/core/schemas/web-push';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { HTML_CACHE_CONTROL, IMMUTABLE_ASSET_CACHE_CONTROL, serveWebUi } from './static-cache';
import { BASE_PATH_META_NAME } from '../../web/src/lib/base-path-meta';
import { parseBasePath } from './base-path';

test('the shipped worker supports exactly the payload schema attention kinds', () => {
  const script = readFileSync(new URL('../../web/public/attention-sw.js', import.meta.url), 'utf8');
  const workerKinds: unknown = runInNewContext(`${script}\nObject.keys(attentionBodies).sort()`, {
    self: { addEventListener: () => {} },
  });
  expect(workerKinds).toEqual(
    webPushPayloadSchema.options.flatMap((option): string[] => option.shape.kind.options).sort()
  );
});

// Each describe reads its tree across several tests, so clean up once at the end.
const tempRoots: string[] = [];
afterAll(async () => {
  for (const root of tempRoots) await removeTempTree(root);
});

/** Build a web dist tree under `parentSegments` and serve it the way the server does. */
function webUiApp(...parentSegments: string[]): Hono {
  return webUiAppAt('', '<html>app</html>', ...parentSegments);
}

function webUiAppAt(basePath: string, indexHtml: string, ...parentSegments: string[]): Hono {
  const base = mkdtempSync(join(tmpdir(), 'archon-static-cache-'));
  tempRoots.push(base);
  const root = join(base, ...parentSegments, 'dist');
  mkdirSync(join(root, 'assets'), { recursive: true });
  writeFileSync(join(root, 'assets', 'index-a1b2c3.js'), 'console.log(1)');
  writeFileSync(join(root, 'index.html'), indexHtml);
  writeFileSync(join(root, 'favicon.png'), 'png');
  writeFileSync(join(root, 'attention-sw.js'), 'self.addEventListener("push", () => {});');
  const app = new Hono();
  serveWebUi(app, root, basePath);
  return app;
}

/** What a browser sends when it navigates to a page. */
const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

/** Request `path` the way a browser navigation does. */
function navigate(app: Hono, path: string): Promise<Response> {
  return Promise.resolve(app.request(path, { headers: { Accept: BROWSER_ACCEPT } }));
}

describe('serveWebUi cache headers', () => {
  const app = webUiApp('web');

  test('a hashed asset is cached forever', async () => {
    const res = await app.request('/assets/index-a1b2c3.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe(IMMUTABLE_ASSET_CACHE_CONTROL);
  });

  test('a hashed asset with a query string is still cached forever', async () => {
    const res = await app.request('/assets/index-a1b2c3.js?v=1');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe(IMMUTABLE_ASSET_CACHE_CONTROL);
  });

  test('the SPA entry point is revalidated on every load', async () => {
    const res = await navigate(app, '/');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('<html>app</html>');
    expect(res.headers.get('Cache-Control')).toBe(HTML_CACHE_CONTROL);
  });

  test('a deep SPA route serves the entry point with no-cache', async () => {
    const res = await navigate(app, '/conversations/abc-123');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe(HTML_CACHE_CONTROL);
  });

  test('an unmatched path gets the shell only when a browser asks for a page', async () => {
    const page = await navigate(app, '/runs/x');
    expect(page.status).toBe(200);
    expect(await page.text()).toBe('<html>app</html>');
    expect(page.headers.get('Vary')).toBe('Accept');

    // A monitor or script on a retired URL must not read a 200 as health.
    const probe = await app.request('/health');
    expect(probe.status).toBe(404);
    expect(probe.headers.get('Vary')).toBe('Accept');
  });

  test('an API path that matches no route is a 404, even for a browser', async () => {
    for (const path of ['/api', '/api/does-not-exist']) {
      expect((await navigate(app, path)).status).toBe(404);
    }
    // A page path that merely starts with "api" is still a page.
    expect((await navigate(app, '/apis')).status).toBe(200);
  });

  test('the attention service worker is served as JavaScript and revalidated', async () => {
    const res = await app.request('/attention-sw.js');
    expect(res.headers.get('Content-Type')).toContain('javascript');
    expect(res.headers.get('Cache-Control')).toBe(HTML_CACHE_CONTROL);
    expect(await res.text()).toContain('addEventListener');
  });

  test('the favicon carries no cache directive', async () => {
    const res = await app.request('/favicon.png');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBeNull();
  });
});

describe('serveWebUi under a directory named assets', () => {
  // The policy follows the route, not the filesystem path: an install at
  // e.g. /srv/assets/archon/dist must still revalidate index.html.
  const app = webUiApp('assets', 'archon');

  test('the SPA entry point is still revalidated on every load', async () => {
    const res = await navigate(app, '/');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe(HTML_CACHE_CONTROL);
  });

  test('a hashed asset is still cached forever', async () => {
    const res = await app.request('/assets/index-a1b2c3.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe(IMMUTABLE_ASSET_CACHE_CONTROL);
  });
});

// The built index.html as `bun run build:web` writes it: root-absolute asset URLs.
const BUILT_INDEX =
  '<html><head><link rel="icon" href="/favicon.png" />' +
  '<link rel="preconnect" href="https://fonts.example" />' +
  '<script type="module" crossorigin src="/assets/index-a1b2c3.js"></script></head></html>';

describe('ARCHON_BASE_PATH', () => {
  test('accepts a path prefix, ignoring a trailing slash; unset or "/" is the root', () => {
    expect(parseBasePath('/tools/archon/')).toBe('/tools/archon');
    expect(parseBasePath('/w/my-box_1/archon')).toBe('/w/my-box_1/archon');
    expect(parseBasePath(undefined)).toBe('');
    expect(parseBasePath('/')).toBe('');
  });

  test('refuses what is not a plain absolute path', () => {
    for (const bad of ['tools', '/a/../b', '/a b', '/a"><script>', 'https://x/a', '/a//b']) {
      expect(() => parseBasePath(bad)).toThrow();
    }
  });

  test('without a base path, a deep route serves index.html as built', async () => {
    const res = await navigate(webUiAppAt('', BUILT_INDEX, 'web'), '/runs/abc-123');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BUILT_INDEX);
  });

  test('a deep route serves index.html with assets and meta under the base path', async () => {
    const app = webUiAppAt('/tools/archon', BUILT_INDEX, 'web');
    const res = await navigate(app, '/runs/abc-123');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe(HTML_CACHE_CONTROL);
    const html = await res.text();
    expect(html).toContain('href="/tools/archon/favicon.png"');
    expect(html).toContain('src="/tools/archon/assets/index-a1b2c3.js"');
    expect(html).toContain('href="https://fonts.example"');
    expect(html).toContain(`<meta name="${BASE_PATH_META_NAME}" content="/tools/archon" />`);
  });

  test('the assets themselves are still served at the root (the proxy strips the prefix)', async () => {
    const res = await webUiAppAt('/tools/archon', BUILT_INDEX, 'web').request(
      '/assets/index-a1b2c3.js'
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('javascript');
    expect(await res.text()).toBe('console.log(1)');
  });
});

describe('serveWebUi index.html read failures', () => {
  function appWithIndex(prepare: (root: string) => void): Hono {
    const root = mkdtempSync(join(tmpdir(), 'archon-static-cache-'));
    tempRoots.push(root);
    prepare(root);
    const app = new Hono();
    serveWebUi(app, root);
    app.onError((_err, c) => c.text('handled', 500));
    return app;
  }

  test('a missing index.html is a 404', async () => {
    const res = await navigate(
      appWithIndex(() => undefined),
      '/runs/x'
    );
    expect(res.status).toBe(404);
  });

  test('any other read error reaches the error handler', async () => {
    const res = await navigate(
      appWithIndex(root => mkdirSync(join(root, 'index.html'))),
      '/runs/x'
    );
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('handled');
  });
});
