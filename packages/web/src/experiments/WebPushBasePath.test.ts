// @archon-test-isolated
import { afterEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';

// BASE_PATH is read from the page when the module loads.
const page = new Window({ url: 'http://localhost/tools/archon/runs' });
page.document.write(
  '<html><head><meta name="archon-base-path" content="/tools/archon" /></head></html>'
);
const descriptors = new Map(
  ['document', 'window', 'navigator', 'PushManager', 'Notification', 'fetch'].map(name => [
    name,
    Object.getOwnPropertyDescriptor(globalThis, name),
  ])
);
Object.defineProperty(globalThis, 'document', { configurable: true, value: page.document });
const { getBrowserPushState, refreshBrowserPush } = await import('./console/lib/web-push');
afterEach(() => {
  for (const [name, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});
function setGlobal(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, { configurable: true, value });
}

function pushRegistration(scope: string, script: string, endpoint: string | null) {
  const unsubscribe = mock(async () => true);
  return {
    scope,
    active: { scriptURL: script },
    unsubscribe,
    pushManager: {
      getSubscription: async () =>
        endpoint === null
          ? null
          : {
              endpoint,
              toJSON: () => ({ keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) } }),
              unsubscribe,
            },
    },
  };
}

test('under a base path, enclosing and foreign workers are not this UI’s subscription', async () => {
  // Archon's own worker from before it moved under /tools/archon, and another app's worker.
  const stale = pushRegistration(
    'http://localhost/',
    'http://localhost/attention-sw.js',
    'https://push.example/stale'
  );
  const foreign = pushRegistration(
    'http://localhost/tools/',
    'http://localhost/tools/other-sw.js',
    'https://push.example/foreign'
  );
  const fetcher = mock(
    async (_url: string, _options?: RequestInit) =>
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
  );
  setGlobal('window', {
    isSecureContext: true,
    location: { origin: 'http://localhost', href: 'http://localhost/tools/archon/runs' },
  });
  setGlobal('PushManager', function () {});
  setGlobal('Notification', {});
  setGlobal('navigator', {
    serviceWorker: {
      // the browser's longest matching scope for the page: the foreign worker
      getRegistration: async () => foreign,
      getRegistrations: async () => [stale, foreign],
    },
  });
  setGlobal('fetch', fetcher);
  await refreshBrowserPush();
  expect(getBrowserPushState()).toMatchObject({ enabled: false, error: null });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]?.[1]?.method).toBe('DELETE');
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
    endpoint: 'https://push.example/stale',
  });
  expect(stale.unsubscribe).not.toHaveBeenCalled();
  expect(foreign.unsubscribe).not.toHaveBeenCalled();
});

test('a failed enclosing cleanup still refreshes this UI’s subscription', async () => {
  const stale = pushRegistration(
    'http://localhost/',
    'http://localhost/attention-sw.js',
    'https://push.example/stale'
  );
  const own = pushRegistration(
    'http://localhost/tools/archon/',
    'http://localhost/tools/archon/attention-sw.js',
    'https://push.example/own'
  );
  const fetcher = mock(
    async (_url: string, options?: RequestInit) =>
      new Response(
        JSON.stringify(
          options?.method === 'DELETE' ? { error: 'cleanup failed' } : { success: true }
        ),
        {
          status: options?.method === 'DELETE' ? 500 : 200,
          headers: { 'Content-Type': 'application/json' },
        }
      )
  );
  setGlobal('window', {
    isSecureContext: true,
    location: { origin: 'http://localhost', href: 'http://localhost/tools/archon/runs' },
  });
  setGlobal('PushManager', function () {});
  setGlobal('Notification', {});
  setGlobal('navigator', {
    serviceWorker: {
      getRegistration: async () => own,
      getRegistrations: async () => [stale, own],
    },
  });
  setGlobal('fetch', fetcher);
  await refreshBrowserPush();
  expect(getBrowserPushState().enabled).toBe(true);
  expect(getBrowserPushState().error).toContain('cleanup failed');
  expect(fetcher.mock.calls.map(call => call[1]?.method)).toEqual(['DELETE', 'POST']);
  expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body)).endpoint).toBe(
    'https://push.example/own'
  );
});
