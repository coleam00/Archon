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
const { enableBrowserPush, getBrowserPushState, refreshBrowserPush } = await import(
  './console/lib/web-push'
);
afterEach(() => {
  for (const [name, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});
function setGlobal(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, { configurable: true, value });
}

const OWN_SCOPE = 'http://localhost/tools/archon/';
const OWN_SCRIPT = 'http://localhost/tools/archon/attention-sw.js';

interface SubscriptionDouble {
  endpoint: string;
  toJSON(): { keys: { p256dh: string; auth: string } };
  unsubscribe(): Promise<boolean>;
}

/** The part of a ServiceWorkerRegistration push reads; `active` is null while installing. */
interface RegistrationDouble {
  scope: string;
  active: { scriptURL: string } | null;
  installing?: EventTarget & { state: string; scriptURL: string };
  pushManager: {
    getSubscription(): Promise<SubscriptionDouble | null>;
    subscribe(): Promise<SubscriptionDouble>;
  };
}

function pushRegistration(scope: string, script: string): RegistrationDouble {
  const subscription: SubscriptionDouble = {
    endpoint: `https://push.example${new URL(script).pathname}`,
    toJSON: () => ({ keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) } }),
    unsubscribe: mock(async () => true),
  };
  return {
    scope,
    active: { scriptURL: script },
    pushManager: {
      getSubscription: async () => subscription,
      subscribe: mock(async () => subscription),
    },
  };
}

/**
 * A browser whose registration lookup answers `registration` and whose `register()`
 * returns `registered`; returns the spies.
 */
function browser(
  registration: RegistrationDouble | undefined,
  registered: RegistrationDouble | undefined = registration
) {
  const fetcher = mock(async (url: string, _options?: RequestInit) =>
    Response.json(url.endsWith('/key') ? { publicKey: 'AQAB' } : { success: true })
  );
  const register = mock(async (_script: string) => registered);
  setGlobal('window', {
    isSecureContext: true,
    location: { origin: 'http://localhost', href: 'http://localhost/tools/archon/runs' },
  });
  setGlobal('PushManager', function () {});
  setGlobal('Notification', { requestPermission: async () => 'granted' });
  setGlobal('navigator', {
    serviceWorker: {
      getRegistration: async () => registration,
      register,
      // Page-level readiness may belong to a root registration, not this UI's.
      ready: Promise.resolve(pushRegistration('http://localhost/', 'http://localhost/sw.js')),
    },
  });
  setGlobal('fetch', fetcher);
  return { fetcher, register };
}

test.each([
  ['another script at this UI’s scope', OWN_SCOPE, 'http://localhost/tools/archon/other-sw.js'],
  ['this UI’s script at an enclosing scope', 'http://localhost/tools/', OWN_SCRIPT],
])('under a base path, %s is not this UI’s subscription', async (_name, scope, script) => {
  const { fetcher } = browser(pushRegistration(scope, script));
  await refreshBrowserPush();
  expect(getBrowserPushState()).toMatchObject({ enabled: false, error: null });
  expect(fetcher).not.toHaveBeenCalled();
});

test('under a base path, this UI’s own worker is its subscription', async () => {
  const { fetcher } = browser(pushRegistration(OWN_SCOPE, OWN_SCRIPT));
  await refreshBrowserPush();
  expect(getBrowserPushState()).toMatchObject({ enabled: true, error: null });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]?.[0]).toStartWith('/tools/archon/api/');
});

test('enabling push registers the worker under the base path', async () => {
  const { fetcher, register } = browser(pushRegistration(OWN_SCOPE, OWN_SCRIPT));
  await enableBrowserPush();
  expect(getBrowserPushState()).toMatchObject({ enabled: true, error: null });
  expect(register).toHaveBeenCalledWith(OWN_SCRIPT);
  for (const [url] of fetcher.mock.calls) expect(url).toStartWith('/tools/archon/api/');
});

/** This UI's registration while its worker installs; `subscribe()` needs it active. */
function installingRegistration() {
  const registration = pushRegistration(OWN_SCOPE, OWN_SCRIPT);
  const worker = Object.assign(new EventTarget(), { state: 'installing', scriptURL: OWN_SCRIPT });
  const subscribe = registration.pushManager.subscribe;
  const pending: RegistrationDouble = {
    ...registration,
    active: null,
    installing: worker,
    pushManager: {
      getSubscription: async () => null,
      subscribe: mock(async () => {
        if (!pending.active) throw new Error('no active worker');
        return subscribe();
      }),
    },
  };
  const finish = (state: 'activated' | 'redundant'): void => {
    worker.state = state;
    if (state === 'activated') pending.active = registration.active;
    worker.dispatchEvent(new Event('statechange'));
  };
  return { pending, finish };
}

test('enabling push waits for this UI’s worker to activate before subscribing', async () => {
  const { pending, finish } = installingRegistration();
  browser(pending);
  const enabled = enableBrowserPush();
  await Bun.sleep(0);
  finish('activated');
  await enabled;
  expect(getBrowserPushState()).toMatchObject({ enabled: true, error: null });
});

test('enabling push reports a worker that fails to install', async () => {
  const { pending, finish } = installingRegistration();
  const { fetcher } = browser(pending);
  const enabled = enableBrowserPush();
  await Bun.sleep(0);
  finish('redundant');
  await enabled;
  expect(getBrowserPushState().error).toBeString();
  expect(pending.pushManager.subscribe).not.toHaveBeenCalled();
  expect(fetcher.mock.calls.filter(([url]) => !url.endsWith('/key'))).toEqual([]);
});

test('enabling push leaves another app’s worker at this UI’s scope alone', async () => {
  const foreign = pushRegistration(OWN_SCOPE, 'http://localhost/tools/archon/other-sw.js');
  const { fetcher, register } = browser(foreign);
  await enableBrowserPush();
  expect(getBrowserPushState()).toMatchObject({ enabled: false, error: expect.any(String) });
  expect(register).not.toHaveBeenCalled();
  expect(foreign.pushManager.subscribe).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});

test('enabling push registers this UI’s worker when another app’s is only at an enclosing scope', async () => {
  const own = pushRegistration(OWN_SCOPE, OWN_SCRIPT);
  const { register } = browser(
    pushRegistration('http://localhost/', 'http://localhost/sw.js'),
    own
  );
  await enableBrowserPush();
  expect(getBrowserPushState()).toMatchObject({ enabled: true, error: null });
  expect(register).toHaveBeenCalledWith(OWN_SCRIPT);
});
