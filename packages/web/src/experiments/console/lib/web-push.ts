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
const WORKER_SCRIPT = '/attention-sw.js';

function workerScriptUrl(registration: ServiceWorkerRegistration): string | undefined {
  return (registration.active ?? registration.waiting ?? registration.installing)?.scriptURL;
}

/**
 * This UI's worker registration. Another app on the same origin can register a
 * worker whose scope covers this page, so the scope and script must both match.
 */
async function ownRegistration(): Promise<ServiceWorkerRegistration | undefined> {
  const scope = new URL(withBasePath('/'), window.location.href).href;
  const script = new URL(withBasePath(WORKER_SCRIPT), window.location.href).href;
  const registration = await navigator.serviceWorker.getRegistration(scope);
  if (registration?.scope !== scope || workerScriptUrl(registration) !== script) return undefined;
  return registration;
}

/**
 * An Archon worker registered at an enclosing scope, left by this install before
 * it moved under a base path, still receives this server's pushes and opens their
 * clicks outside the base path. Only this server's record of the subscription is
 * removed: the registration may belong to another Archon served at that scope.
 */
async function forgetEnclosingSubscriptions(): Promise<void> {
  const scope = new URL(withBasePath('/'), window.location.href).href;
  for (const registration of await navigator.serviceWorker.getRegistrations()) {
    if (registration.scope === scope || !scope.startsWith(registration.scope)) continue;
    if (workerScriptUrl(registration) !== new URL(`.${WORKER_SCRIPT}`, registration.scope).href)
      continue;
    const subscription = await registration.pushManager.getSubscription();
    if (subscription) await unsubscribeWebPush(subscription.endpoint);
  }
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
    // A failed cleanup is reported but must not stop this UI's own refresh.
    const cleanupError = await forgetEnclosingSubscriptions().then(() => null, errorDetail);
    const registration = await ownRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    update({ enabled: subscription !== null && subscription !== undefined });
    if (subscription) await subscribeWebPush(subscriptionBody(subscription));
    update({ error: cleanupError });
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
    const { publicKey } = await getWebPushKey();
    const registration = await navigator.serviceWorker.register(withBasePath(WORKER_SCRIPT), {
      scope: withBasePath('/'),
    });
    await navigator.serviceWorker.ready;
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
