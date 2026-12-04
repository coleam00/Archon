/**
 * Reactive server-state cache. Map of keyed entities + subscription primitive.
 *
 * Contract:
 * - UI never writes directly — it calls skill verbs; server pushes truth
 *   back via SSE (lib/sse.ts) or refetch on miss.
 * - `useEntity(key, loader)` subscribes to a key. First subscriber triggers
 *   the loader; subsequent subscribers read from cache. After `invalidate()`
 *   or `refetch()`, any key with an active subscriber reloads automatically.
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
type Loader = () => Promise<unknown>;

const cache = new Map<string, unknown>();
const listeners = new Map<string, Map<Listener, Loader | undefined>>();
const errors = new Map<string, Error>();
const inflight = new Map<string, Promise<void>>();
const pendingRevalidation = new Set<string>();
// Per-key change counter. `useEntity` snapshots THIS (not the cached value), so a
// subscriber re-renders on every mutation — including the error transition, where
// the value stays `undefined` and a value-identity snapshot would bail out and
// never surface `error` (e.g. a 401 panel would hang on "Loading…").
const versions = new Map<string, number>();
// Tracks the current load through settlement, even when its last subscriber detaches.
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
  for (const listener of subs.keys()) listener();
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
      if (latestLoad.get(key) === token) latestLoad.delete(key);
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

/** Keep a saving editor locked until a newer read of the same settings has also settled. */
export async function reloadAndWaitForCurrent(key: string, loader: Loader): Promise<void> {
  let current: Promise<void> | undefined = reload(key, loader);
  while (current !== undefined) {
    await current;
    current = inflight.get(key);
  }
}

function activeLoader(key: string): Loader | undefined {
  let latest: Loader | undefined;
  for (const loader of listeners.get(key)?.values() ?? []) {
    if (loader !== undefined) latest = loader;
  }
  return latest;
}

/** Join a pending read or load a cold key before validating a group of cached values. */
export function loadIfNeeded(key: string, loader: Loader): Promise<void> | undefined {
  return inflight.get(key) ?? (cache.has(key) ? undefined : reload(key, loader));
}

/** A refetch can leave the old value visible to the UI while a save needs a settled value. */
export function getSettled<T>(key: string): T | undefined {
  if (latestLoad.has(key)) return undefined;
  const error = errors.get(key);
  if (error) throw error;
  return cache.get(key) as T | undefined;
}

function ensureLoad(key: string): void {
  if (cache.has(key) || inflight.has(key)) return;
  const loader = activeLoader(key);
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
 * Without an active loader, discard the entry and notify any passive observers.
 */
function revalidate(key: string): void {
  const loader = activeLoader(key);
  if (loader === undefined) {
    const hadData = cache.delete(key);
    const hadError = errors.delete(key);
    latestLoad.delete(key);
    if (hadData || hadError) notify(key);
    return;
  }
  if (inflight.has(key)) {
    pendingRevalidation.add(key);
    return;
  }
  void reload(key, loader);
}

export function invalidate(keyPrefix: string, options: { discardData?: boolean } = {}): void {
  // Match by exact key OR by `${prefix}:` so callers can pass either a
  // concrete key (`run:abc`) or a prefix that fans out (`runs`).
  const matches = (key: string): boolean => key === keyPrefix || key.startsWith(`${keyPrefix}:`);

  // Include abandoned loads so their late results cannot resurrect a purged key.
  const toRefresh = new Set<string>();
  for (const keys of [cache.keys(), errors.keys(), listeners.keys(), latestLoad.keys()]) {
    for (const key of keys) {
      if (matches(key)) toRefresh.add(key);
    }
  }
  for (const key of toRefresh) {
    if (options.discardData) {
      // Credential changes invalidate the old result, including any request
      // still running with the previous credential.
      cache.delete(key);
      errors.delete(key);
      latestLoad.delete(key);
      inflight.delete(key);
      pendingRevalidation.delete(key);
    }
    revalidate(key);
    if (options.discardData) notify(key);
  }
}

export function keysStartingWith(prefix: string): string[] {
  const out: string[] = [];
  for (const k of cache.keys()) {
    if (k.startsWith(prefix)) out.push(k);
  }
  return out;
}

/**
 * Module-level subscription primitive backing `useEntity`. A plain function
 * (not a hook) so the subscribe/unsubscribe lifecycle is unit-testable — the
 * same extraction shape as `handleBuilderKeydown` in `useBuilderKeyboard`.
 *
 * Exported for tests; production code subscribes via `useEntity`, whose
 * `useSyncExternalStore` wiring guarantees the returned cleanup runs.
 */
export interface SubscribeOptions {
  revalidateOnSubscribe?: boolean;
}

export function subscribeKey(
  key: string,
  onStoreChange: Listener,
  loader: Loader | undefined,
  options: SubscribeOptions = {}
): () => void {
  let subs = listeners.get(key);
  if (subs === undefined) {
    subs = new Map();
    listeners.set(key, subs);
  }
  const first = activeLoader(key) === undefined;
  subs.set(onStoreChange, loader);

  if (loader !== undefined) {
    if (options.revalidateOnSubscribe === true && first && cache.has(key) && !inflight.has(key)) {
      void reload(key, loader);
    } else {
      ensureLoad(key);
    }
  }

  return (): void => {
    const remainingSubs = listeners.get(key);
    if (remainingSubs === undefined) return;
    remainingSubs.delete(onStoreChange);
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
    }
    if (loader !== undefined && activeLoader(key) === undefined) {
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
 * Subscribe to a keyed entity. With `load: false` the subscriber observes other
 * reads and invalidations without starting its own. Updates reach all subscribers.
 *
 * Uses `useSyncExternalStore` so React reads a consistent snapshot and commits
 * the latest value — the previous manual `useState(n => n + 1)` subscription
 * could commit a stale render (the store mutates outside React's knowledge), so
 * a refetched value would land in the cache but never appear on screen until a
 * remount. `notify` is the store's change signal; `getSnapshot` reads the per-key
 * version counter (see below) so error transitions re-render too.
 */
export function useEntity<T>(
  key: string | undefined,
  loader: () => Promise<T>,
  options: SubscribeOptions & { load?: boolean } = {}
): EntityView<T> {
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const { revalidateOnSubscribe, load = true } = options;

  const subscribe = useCallback(
    (onStoreChange: () => void): (() => void) => {
      if (key === undefined) return () => undefined;
      return subscribeKey(key, onStoreChange, load ? () => loaderRef.current() : undefined, {
        revalidateOnSubscribe,
      });
    },
    [key, load, revalidateOnSubscribe]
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
    () => (key === undefined ? 0 : versionOf(key)),
    () => (key === undefined ? 0 : versionOf(key))
  );

  return {
    data: key === undefined ? undefined : (cache.get(key) as T | undefined),
    error: key === undefined ? undefined : errors.get(key),
    loading: key !== undefined && !cache.has(key) && inflight.has(key),
    refetch: (): void => {
      if (key !== undefined) revalidate(key);
    },
  };
}
