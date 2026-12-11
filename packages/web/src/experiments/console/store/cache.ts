/**
 * Reactive server-state cache. Map of keyed entities + subscription primitive.
 *
 * Contract:
 * - UI never writes directly — it calls skill verbs; server pushes truth
 *   back via SSE (lib/sse.ts) or refetch on miss.
 * - `useEntity(key, loader)` subscribes to a key. First subscriber triggers
 *   the loader; subsequent subscribers read from cache. After `invalidate()`
 *   or `refetch()`, any key with an active subscriber reloads automatically.
 *   A subscriber with `enabled: false` is passive: it reads and hears the key
 *   but starts no load (an on-demand listing). A key loads through the loader
 *   of an enabled subscriber still present; one that leaves takes its loader
 *   with it, so a passive reader never keeps a departed loader alive.
 * - `patch` and `set` are for the SSE dispatcher and skill-layer optimistic
 *   updates only.
 * - `reload(key, loader)` is one load through another loader, for a read the
 *   key's own loader cannot ask for (a refresh past a server cache).
 * - After the last unsubscribe, `cache`/`errors` are deliberately retained so
 *   a remount reads warm; only the per-key version counter is released. A key
 *   whose value goes stale without any server push (a relative time window)
 *   passes `revalidateOnSubscribe`: its first subscriber still reads warm, and
 *   reloads it in place.
 *   `invalidate()` fully releases subscriber-less keys.
 * - A resubscribe that arrives while a previous, abandoned load for the key is
 *   still in flight starts its OWN loader; the orphaned load can no longer
 *   clobber the fresh result (per-key `latestLoad` guard, #2101).
 *
 * Deliberately minimal. No React Query, no Zustand.
 */

import { useCallback, useRef, useSyncExternalStore } from 'react';

type Listener = () => void;

const cache = new Map<string, unknown>();
const listeners = new Map<string, Set<Listener>>();
const errors = new Map<string, Error>();
const inflight = new Map<string, Promise<unknown>>();
type Loader = () => Promise<unknown>;
// The loaders of a key's enabled subscribers, by subscriber; empty maps are not kept.
const loaders = new Map<string, Map<Listener, Loader>>();

/** The loader of the latest enabled subscriber still present, if any. */
function loaderOf(key: string): Loader | undefined {
  let latest: Loader | undefined;
  for (const loader of loaders.get(key)?.values() ?? []) latest = loader;
  return latest;
}
const pendingRevalidation = new Set<string>();
// Per-key change counter. `useEntity` snapshots THIS (not the cached value), so a
// subscriber re-renders on every mutation — including the error transition, where
// the value stays `undefined` and a value-identity snapshot would bail out and
// never surface `error` (e.g. a 401 panel would hang on "Loading…").
const versions = new Map<string, number>();
// Retained across unsubscribe to allow warm settles; invalidate releases it
// together with cache/errors so abandoned loads cannot resurrect a purged key.
const latestLoad = new Map<string, symbol>();

function notify(key: string): void {
  // No subscribers ⇒ nothing snapshots the counter, so don't bump it — a late
  // write (an in-flight load settling after the last unsubscribe, or an SSE
  // push for an unwatched key) would otherwise resurrect the `versions` entry
  // that unsubscribe just released (#1933). Cache/error writes still happen at
  // the call sites so a future remount reads warm.
  const subs = listeners.get(key);
  if (subs === undefined) return;
  versions.set(key, versionOf(key) + 1);
  for (const l of subs) l();
}

/**
 * Loads `key` once through `loader` instead of the key's own, for a read that must differ
 * from an ordinary one (a refresh that bypasses a server cache). It settles as every load
 * does: the value is swapped in, or the error is recorded beside the value already shown,
 * and a load still in flight for the key can no longer land. The promise never rejects.
 */
export function reload(key: string, loader: () => Promise<unknown>): Promise<void> {
  const token = Symbol();
  latestLoad.set(key, token);
  const p = loader()
    .then(v => {
      if (latestLoad.get(key) !== token) return; // superseded by a newer load for this key
      cache.set(key, v);
      errors.delete(key);
      notify(key);
    })
    .catch((e: unknown) => {
      if (latestLoad.get(key) !== token) return; // superseded — don't surface a stale error
      const err = e instanceof Error ? e : new Error(String(e));
      errors.set(key, err);
      notify(key); // surface the error; any stale value stays in cache
    })
    .finally(() => {
      // Only clear the entry if it's still THIS load's promise — a newer load
      // for the key may already own `inflight[key]`.
      if (inflight.get(key) === p) {
        inflight.delete(key);
        if (pendingRevalidation.delete(key)) revalidate(key);
      }
    });
  inflight.set(key, p);
  return p;
}

/**
 * The key's value and error once no load for it is pending. A load in flight (a refresh keeps the
 * old value on screen meanwhile) is waited for, and a key with nothing cached is loaded through
 * `loader`. Like `useEntity`, it reports the last value beside the latest error. Never rejects.
 */
export async function settled<T>(
  key: string,
  loader: () => Promise<T>
): Promise<Pick<EntityView<T>, 'data' | 'error'>> {
  // A settling load can start the revalidation it owes, so wait until none is in flight.
  for (let pending = inflight.get(key); pending !== undefined; pending = inflight.get(key)) {
    await pending;
  }
  if (!cache.has(key)) await reload(key, loader);
  return { data: cache.get(key) as T | undefined, error: errors.get(key) };
}

function ensureLoad(key: string): void {
  if (cache.has(key) || inflight.has(key)) return;
  const loader = loaderOf(key);
  if (loader === undefined) return;
  void reload(key, loader);
}

export function get(key: string): unknown {
  return cache.get(key);
}

export function set(key: string, value: unknown): void {
  cache.set(key, value);
  errors.delete(key);
  notify(key);
}

export function patch(key: string, updater: (prev: unknown) => unknown): void {
  const next = updater(cache.get(key));
  cache.set(key, next);
  notify(key);
}

/**
 * Revalidate one key in place (stale-while-revalidate). Re-runs the loader and
 * swaps the value in on resolve WITHOUT clearing the cache first — so a
 * subscriber keeps seeing the previous value until fresh data lands, instead of
 * flashing to `undefined`/empty on every refresh. That flash, at SSE/poll
 * cadence, made live message updates flicker and never settle.
 *
 * If no subscriber loads the key (no loader), drop the entry so the next load
 * fetches fresh, and tell any passive subscriber the value is gone.
 */
function revalidate(key: string): void {
  const loader = loaderOf(key);
  if (loader === undefined) {
    cache.delete(key);
    errors.delete(key);
    latestLoad.delete(key);
    // Fully release the key when nothing subscribes, so nothing snapshots it.
    if (listeners.has(key)) notify(key);
    else versions.delete(key);
    return;
  }
  if (inflight.has(key)) {
    pendingRevalidation.add(key);
    return;
  }
  void reload(key, loader);
}

export function invalidate(keyPrefix: string): void {
  // Match by exact key OR by `${prefix}:` so callers can pass either a
  // concrete key (`run:abc`) or a prefix that fans out (`runs`).
  const matches = (key: string): boolean => key === keyPrefix || key.startsWith(`${keyPrefix}:`);

  // Subscribed keys may still be loading their first value, or hold only an error.
  const toRefresh = new Set<string>();
  for (const key of [...cache.keys()]) {
    if (matches(key)) toRefresh.add(key);
  }
  for (const key of [...errors.keys()]) {
    if (matches(key)) toRefresh.add(key);
  }
  for (const key of loaders.keys()) {
    if (matches(key)) toRefresh.add(key);
  }
  // A cold load abandoned by its last subscriber leaves only its token behind.
  for (const key of latestLoad.keys()) {
    if (matches(key)) toRefresh.add(key);
  }
  for (const key of toRefresh) {
    revalidate(key);
  }
}

/**
 * Module-level subscription primitive backing `useEntity`. A plain function
 * (not a hook) so the subscribe/unsubscribe lifecycle is unit-testable.
 *
 * Exported for tests; production code subscribes via `useEntity`, whose
 * `useSyncExternalStore` wiring guarantees the returned cleanup runs.
 */
export interface SubscribeOptions {
  revalidateOnSubscribe?: boolean;
  /**
   * False subscribes passively: the subscriber reads what is cached and hears every change, but
   * starts no load. Default true. A key read only on demand (a picker's listing) loads once some
   * subscriber turns it on.
   */
  enabled?: boolean;
}

export function subscribeKey(
  key: string,
  onStoreChange: Listener,
  loader: () => Promise<unknown>,
  options: SubscribeOptions = {}
): () => void {
  let subs = listeners.get(key);
  if (subs === undefined) {
    subs = new Set();
    listeners.set(key, subs);
  }
  const first = subs.size === 0;
  subs.add(onStoreChange);

  if (options.enabled === false) return unsubscribeFrom(key, onStoreChange);
  let keyLoaders = loaders.get(key);
  if (keyLoaders === undefined) {
    keyLoaders = new Map();
    loaders.set(key, keyLoaders);
  }
  keyLoaders.set(onStoreChange, loader);
  if (options.revalidateOnSubscribe === true && first && cache.has(key) && !inflight.has(key)) {
    void reload(key, loader);
  } else {
    ensureLoad(key);
  }
  return unsubscribeFrom(key, onStoreChange);
}

function unsubscribeFrom(key: string, onStoreChange: Listener): () => void {
  return (): void => {
    const remainingSubs = listeners.get(key);
    if (remainingSubs === undefined) return;
    remainingSubs.delete(onStoreChange);
    const keyLoaders = loaders.get(key);
    keyLoaders?.delete(onStoreChange);
    if (keyLoaders?.size === 0) loaders.delete(key);
    if (remainingSubs.size === 0) {
      listeners.delete(key);
      // Drop the change counter too — with no subscribers nothing snapshots it,
      // and `useSyncExternalStore` only compares snapshots for change, so a
      // remount starting back at 0 behaves identically. Without this the
      // `versions` Map grows unbounded across every key a session ever touches
      // (#1933); `notify` refuses to bump subscriber-less keys, so a load still
      // in flight here cannot resurrect the entry. `cache` and `errors` are
      // deliberately retained so a remount reads warm (see the module contract
      // above); `invalidate()` releases them for subscriber-less keys via
      // `revalidate`'s no-loader branch.
      versions.delete(key);
      // Detach any in-flight load. Promises aren't cancellable, so it keeps
      // running and may still warm the cache for a future remount (guarded by
      // its `latestLoad` token), but dropping it from `inflight` here means a resubscribe
      // arriving before it settles runs its OWN loader via `ensureLoad` instead
      // of inheriting this abandoned request's eventual result (#2101).
      inflight.delete(key);
      // An invalidation that arrived during that load is still owed a fresh read.
      // With no subscriber left to make it, settle it the way `invalidate` settles
      // a subscriber-less key: otherwise the abandoned load, already known stale,
      // lands in the cache and the next mount reads it warm and never reloads.
      if (pendingRevalidation.delete(key)) revalidate(key);
    }
  };
}

/** Snapshot of the per-key change counter — `useEntity`'s store snapshot. */
export function versionOf(key: string): number {
  return versions.get(key) ?? 0;
}

export interface EntityView<T> {
  data: T | undefined;
  error: Error | undefined;
  loading: boolean;
  refetch: () => void;
}

/**
 * Subscribe to a keyed entity. On first subscribe (or after `refetch`),
 * invokes `loader`. Updates propagate to all subscribers via `notify`.
 *
 * Uses `useSyncExternalStore` so React reads a consistent snapshot and commits
 * the latest value — the previous manual `useState(n => n + 1)` subscription
 * could commit a stale render (the store mutates outside React's knowledge), so
 * a refetched value would land in the cache but never appear on screen until a
 * remount. `notify` is the store's change signal; `getSnapshot` reads the per-key
 * version counter (see below) so error transitions re-render too.
 */
export function useEntity<T>(
  key: string,
  loader: () => Promise<T>,
  options: SubscribeOptions = {}
): EntityView<T> {
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const { revalidateOnSubscribe, enabled } = options;

  const subscribe = useCallback(
    (onStoreChange: () => void): (() => void) =>
      subscribeKey(key, onStoreChange, () => loaderRef.current(), {
        revalidateOnSubscribe,
        enabled,
      }),
    [key, revalidateOnSubscribe, enabled]
  );

  // Snapshot the per-key version counter (a number bumped on every `notify`), not
  // the cached value: that way the component re-renders on the error transition too
  // — where `cache.get(key)` stays `undefined` and a value-identity snapshot would
  // bail out, leaving `error` unread. `data`/`error`/`loading` are read fresh from
  // the maps below on each (synchronous) render. They can briefly co-exist in
  // intermediate states — e.g. `loading` is still true when an error first lands
  // (`inflight` clears in a later `.finally`) — so consumers check `error` before
  // `loading`, as the panels do.
  useSyncExternalStore(
    subscribe,
    () => versionOf(key),
    () => versionOf(key)
  );

  return {
    data: cache.get(key) as T | undefined,
    error: errors.get(key),
    loading: !cache.has(key) && inflight.has(key),
    refetch: (): void => {
      revalidate(key);
    },
  };
}
