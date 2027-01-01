// @archon-test-isolated
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build, type InlineConfig, preview, type PreviewServer } from 'vite';
import { detailFixture } from './experiments/console/primitives/run.test-fixtures';
import type { ConfigResponse, HealthResponse } from './experiments/console/skills/settings';

// One real production build, checked the two ways it is served: as built (Vite
// preview, or Archon at the root) and under ARCHON_BASE_PATH (Archon prefixes
// the root-absolute URLs in index.html; everything else must follow them).
const webRoot = join(import.meta.dir, '..');
// Ignored cache dir; emptyOutDir clears the previous run's build.
const outDir = join(webRoot, 'node_modules', '.cache', 'prefixed-deployment-build');
let server: PreviewServer;
let origin: string;

beforeAll(async () => {
  const inline: InlineConfig = {
    root: webRoot,
    configFile: join(webRoot, 'vite.config.ts'),
    logLevel: 'silent',
  };
  await build({ ...inline, build: { outDir, emptyOutDir: true, sourcemap: false } });
  server = await preview({
    ...inline,
    build: { outDir },
    preview: { port: 0, host: '127.0.0.1', strictPort: false },
  });
  origin = server.resolvedUrls?.local[0]?.replace(/\/$/, '') ?? '';
}, 120_000);

afterAll(async () => {
  await server?.close();
});

// A run whose page opens its conversation's stream.
const RUN = {
  ...detailFixture,
  run: { ...detailFixture.run, conversation_platform_id: 'web-conversation-1' },
};

// What the Settings page's System panel reads; values only this test would print.
const HEALTH: HealthResponse = {
  status: 'ok',
  adapter: 'prefix-test-adapter',
  concurrency: {
    active: 0,
    queuedTotal: 0,
    maxConcurrent: 5,
    oldestActiveAgeMs: null,
    oldestQueuedAgeMs: null,
  },
  runningWorkflows: 0,
  is_docker: false,
  is_wsl: false,
};
const CONFIG: ConfigResponse = {
  database: 'prefix-test-db',
  config: {
    botName: 'Archon',
    assistants: {},
    streaming: {},
    concurrency: { maxConversations: 5 },
    defaults: { loadDefaultCommands: true, loadDefaultWorkflows: true },
  },
};

function documentUrls(html: string): string[] {
  return [...html.matchAll(/\s(?:src|href)="([^"]+)"/g)].map(match => match[1] ?? '');
}

describe('the production build', () => {
  test('a nested route reload under vite preview loads the app’s script and styles', async () => {
    const page = `${origin}/console/r/demo`;
    const html = await (await fetch(page)).text();
    const urls = documentUrls(html).filter(url => !/^https?:/.test(url));
    const types = await Promise.all(
      urls.map(async url => (await fetch(new URL(url, page))).headers.get('Content-Type') ?? '')
    );
    expect(types.some(type => type.includes('javascript'))).toBe(true);
    expect(types.some(type => type.includes('css'))).toBe(true);
    for (const type of types) expect(type).not.toContain('text/html');
  });

  test('index.html refers to its own files from the root, so a base path can prefix them', () => {
    const html = readFileSync(join(outDir, 'index.html'), 'utf8');
    for (const url of documentUrls(html).filter(url => !/^https?:/.test(url))) {
      expect(url).toMatch(/^\/[^/]/);
    }
  });

  test('scripts and styles load what they refer to relative to themselves', () => {
    const assets = readdirSync(join(outDir, 'assets'));
    const emitted = assets.filter(name => !/\.(js|css)$/.test(name));
    expect(emitted.length).toBeGreaterThan(0);
    for (const name of assets.filter(name => /\.(js|css)$/.test(name))) {
      const source = readFileSync(join(outDir, 'assets', name), 'utf8');
      for (const file of [...emitted, ...assets]) expect(source).not.toContain(`/assets/${file}`);
    }
  });
});

describe('the app under a base path', () => {
  const requested: string[] = [];
  let authEnabled = false;
  let render: (path: string) => Promise<() => void>;
  let settle: (done: () => boolean) => Promise<void>;

  beforeAll(async () => {
    const { Window } = await import('happy-dom');
    const dom = new Window({ url: 'http://localhost/tools/archon/' });
    dom.document.write(
      '<html><head><meta name="archon-base-path" content="/tools/archon" /></head><body></body></html>'
    );
    class RecordingEventSource extends EventTarget {
      readyState = 0;
      constructor(url: string | URL) {
        super();
        requested.push(String(url));
      }
      close(): void {
        this.readyState = 2;
      }
    }
    Object.assign(globalThis, {
      window: dom,
      document: dom.document,
      navigator: dom.navigator,
      localStorage: dom.localStorage,
      location: dom.location,
      history: dom.history,
      HTMLElement: dom.HTMLElement,
      Element: dom.Element,
      Node: dom.Node,
      MutationObserver: dom.MutationObserver,
      ResizeObserver: dom.ResizeObserver,
      getComputedStyle: dom.getComputedStyle.bind(dom),
      requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
      cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
      matchMedia: dom.matchMedia.bind(dom),
      EventSource: RecordingEventSource,
      IS_REACT_ACT_ENVIRONMENT: true,
      fetch: async (input: RequestInfo | URL): Promise<Response> => {
        const url = input instanceof Request ? input.url : String(input);
        requested.push(url);
        const path = new URL(url, 'http://localhost').pathname;
        // A request that misses the prefix would 404 behind a path-routing proxy.
        if (!path.startsWith('/tools/archon/')) return new Response(null, { status: 404 });
        if (path.endsWith('/api/auth/status')) return Response.json({ enabled: authEnabled });
        if (path.endsWith('/api/auth/get-session')) return Response.json(null);
        if (path.endsWith('/api/health')) return Response.json(HEALTH);
        if (path.endsWith('/api/config')) return Response.json(CONFIG);
        if (path.endsWith(`/api/workflows/runs/${RUN.run.id}`)) return Response.json(RUN);
        if (path.endsWith('/provider-events')) return Response.json({ events: [] });
        if (path.endsWith('/api/run/artifacts'))
          return Response.json({ kind: 'listing', files: [], unreadable: [] });
        if (path.endsWith('/messages')) return Response.json([]);
        return Response.json({});
      },
    });
    const { act, createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { App } = await import('./App');
    const { invalidate } = await import('./experiments/console/store/cache');
    const { AUTH_STATUS_KEY } = await import('./lib/auth-status');
    render = async path => {
      dom.history.replaceState(null, '', path);
      // Each render sets its own auth mode; the previous render's status must not read warm.
      invalidate(AUTH_STATUS_KEY);
      requested.length = 0;
      const container = dom.document.createElement('div');
      dom.document.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);
      await act(async () => {
        root.render(createElement(App));
      });
      return () => act(() => root.unmount());
    };
    settle = async done => {
      for (let i = 0; i < 100 && !done(); i++) {
        await act(() => new Promise(resolve => setTimeout(resolve, 20)));
      }
    };
  });

  const underBasePath = (url: string): boolean =>
    new URL(url, 'http://localhost').pathname.startsWith('/tools/archon/');

  test('with web auth on, a signed-out visit lands on the prefixed login page', async () => {
    authEnabled = true;
    const unmount = await render('/tools/archon/console');
    await settle(() => location.pathname.endsWith('/login'));
    expect(location.pathname).toBe('/tools/archon/login');
    expect(requested.some(url => url.includes('/api/auth/get-session'))).toBe(true);
    // The gate and the login page share one status read.
    expect(requested.filter(url => url.endsWith('/api/auth/status'))).toHaveLength(1);
    expect(requested.filter(url => !underBasePath(url))).toEqual([]);
    unmount();
  });

  test('the console’s API, stream, link and navigation URLs stay under the base path', async () => {
    authEnabled = false;
    const unmount = await render('/tools/archon/');
    const links = (): HTMLAnchorElement[] => [
      ...document.querySelectorAll<HTMLAnchorElement>('a[href^="/"]'),
    ];
    await settle(() => requested.some(url => url.includes('/api/stream/')) && links().length > 0);
    expect(location.pathname).toBe('/tools/archon/console');
    expect(requested.some(url => url.includes('/api/stream/'))).toBe(true);
    expect(requested.some(url => url.includes('/api/dashboard/'))).toBe(true);
    expect(requested.filter(url => !underBasePath(url))).toEqual([]);
    // Every root-relative URL the page renders: links, the sidebar logo, avatars.
    const pageUrls = [...document.querySelectorAll('[href^="/"], [src^="/"]')].map(
      element => element.getAttribute('href') ?? element.getAttribute('src') ?? ''
    );
    expect(pageUrls.filter(url => url.endsWith('/favicon.png')).length).toBeGreaterThan(0);
    expect(pageUrls.filter(url => !underBasePath(url))).toEqual([]);
    const settings = links().find(link => link.getAttribute('href')?.endsWith('/settings'));
    const { act } = await import('react');
    await act(async () => {
      settings?.click();
    });
    await settle(() => location.pathname.endsWith('/settings'));
    expect(location.pathname).toBe('/tools/archon/console/settings');
    // A render crash also changes the pathname; the page's content proves it rendered.
    const pageText = (): string | undefined => document.body.textContent ?? undefined;
    await settle(() => pageText()?.includes(HEALTH.adapter) ?? false);
    expect(pageText()).toContain('running workflows');
    expect(pageText()).toContain(HEALTH.adapter);
    expect(pageText()).toContain(CONFIG.database);
    unmount();
  });

  test('a run’s conversation stream opens under the base path', async () => {
    authEnabled = false;
    const unmount = await render(`/tools/archon/console/r/${RUN.run.id}`);
    const stream = `/tools/archon/api/stream/${RUN.run.conversation_platform_id}`;
    await settle(() => requested.includes(stream));
    expect(requested).toContain(stream);
    // The run page itself rendered, not an error boundary in its place.
    await settle(() => document.body.textContent?.includes(RUN.run.workflow_name) ?? false);
    expect(document.body.textContent).toContain(RUN.run.workflow_name);
    expect(requested.filter(url => !underBasePath(url))).toEqual([]);
    unmount();
  });
});
