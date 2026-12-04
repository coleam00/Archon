import { useSyncExternalStore } from 'react';
import { getWebPushKey, subscribeWebPush, unsubscribeWebPush } from '../skills/webPush';
import { errorDetail } from './http';
import { withBasePath } from '@/lib/base-path';

interface BrowserPushState {
  enabled: boolean;
  busy: boolean;
  error: string | null;
  unsupported: string | null;
}
const listeners = new Set<() => void>();
let state: BrowserPushState = { enabled: false, busy: false, error: null, unsupported: null };
function update(change: Partial<BrowserPushState>): void {
  state = { ...state, ...change };
  for (const listener of listeners) listener();
}
export function getBrowserPushState(): BrowserPushState {
  return state;
}
export function useBrowserPush(): BrowserPushState {
  return useSyncExternalStore(listener => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, getBrowserPushState);
}
function unsupported(): string | null {
  if (!window.isSecureContext) return 'Browser push needs HTTPS or localhost.';
  if (
    !('serviceWorker' in navigator) ||
    typeof PushManager === 'undefined' ||
    typeof Notification === 'undefined'
  )
    return 'This browser does not support push notifications. On iOS, install Archon as a home-screen web app first.';
  return null;
}

/** This UI's worker; its directory, under the base path, is the registration scope. */
function workerScript(): URL {
  return new URL(withBasePath('/attention-sw.js'), window.location.href);
}

type ScopeHolder =
  | { kind: 'none' }
  | { kind: 'own'; registration: ServiceWorkerRegistration }
  | { kind: 'foreign'; scriptURL: string };

/**
 * What holds this UI's worker scope. Another app on the same origin can register a
 * worker at the same scope, so the scope and script must both match before push
 * reads, writes or replaces that registration. A registration at an enclosing scope
 * does not hold this scope.
 */
async function scopeHolder(): Promise<ScopeHolder> {
  const script = workerScript();
  const scope = new URL('.', script).href;
  const registration = await navigator.serviceWorker.getRegistration(scope);
  const worker = registration?.active ?? registration?.waiting ?? registration?.installing;
  if (registration?.scope !== scope || !worker) return { kind: 'none' };
  if (worker.scriptURL !== script.href) return { kind: 'foreign', scriptURL: worker.scriptURL };
  return { kind: 'own', registration };
}

async function ownRegistration(): Promise<ServiceWorkerRegistration | undefined> {
  const holder = await scopeHolder();
  return holder.kind === 'own' ? holder.registration : undefined;
}

/**
 * Resolve once `registration` has an active worker, which `subscribe()` needs. Page-level
 * `navigator.serviceWorker.ready` can resolve to another registration whose scope covers
 * this page, so it is not a signal for this one.
 */
function activeWorker(registration: ServiceWorkerRegistration): Promise<void> {
  const worker = registration.installing ?? registration.waiting;
  if (registration.active || !worker) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const settle = (): void => {
      if (worker.state === 'activated') resolve();
      else if (worker.state === 'redundant')
        reject(new Error('The notification worker failed to install. Try again.'));
      else return;
      worker.removeEventListener('statechange', settle);
    };
    worker.addEventListener('statechange', settle);
    settle();
  });
}

function subscriptionBody(subscription: PushSubscription): Parameters<typeof subscribeWebPush>[0] {
  const json = subscription.toJSON();
  if (!json.keys?.p256dh || !json.keys.auth)
    throw new Error('The browser returned a subscription without encryption keys');
  return {
    endpoint: subscription.endpoint,
    keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
  };
}

export async function refreshBrowserPush(): Promise<void> {
  const reason = unsupported();
  update({ unsupported: reason });
  if (reason || state.busy) return;
  update({ busy: true });
  try {
    const registration = await ownRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    update({ enabled: subscription !== null && subscription !== undefined });
    if (subscription) await subscribeWebPush(subscriptionBody(subscription));
    update({ error: null });
  } catch (err) {
    update({ error: errorDetail(err) });
  } finally {
    update({ busy: false });
  }
}

/** Notification permission must be requested during the checkbox's user gesture. */
export async function enableBrowserPush(): Promise<void> {
  if (state.busy) return;
  const reason = unsupported();
  if (reason) {
    update({ unsupported: reason });
    return;
  }
  update({ busy: true, error: null });
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted')
      throw new Error(
        'Notifications are blocked. Allow them in this browser’s site settings to enable push.'
      );
    const holder = await scopeHolder();
    if (holder.kind === 'foreign') {
      update({
        enabled: false,
        error: `Another service worker (${holder.scriptURL}) already uses this page's scope. Remove it or serve Archon under its own path to enable push.`,
      });
      return;
    }
    const { publicKey } = await getWebPushKey();
    const registration = await navigator.serviceWorker.register(workerScript().href);
    await activeWorker(registration);
    const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), char =>
      char.charCodeAt(0)
    );
    const subscription =
      (await registration.pushManager.getSubscription()) ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key,
      }));
    try {
      await subscribeWebPush(subscriptionBody(subscription));
    } catch (err) {
      await subscription.unsubscribe();
      throw err;
    }
    update({ enabled: true });
  } catch (err) {
    update({ error: errorDetail(err) });
  } finally {
    update({ busy: false });
  }
}

export async function disableBrowserPush(): Promise<void> {
  if (state.busy) return;
  update({ busy: true, error: null });
  try {
    const registration = await ownRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    if (subscription) {
      await unsubscribeWebPush(subscription.endpoint);
      if (!(await subscription.unsubscribe()))
        throw new Error('The browser could not unsubscribe. Try again.');
    }
    update({ enabled: false });
  } catch (err) {
    update({ error: errorDetail(err) });
  } finally {
    update({ busy: false });
  }
}
