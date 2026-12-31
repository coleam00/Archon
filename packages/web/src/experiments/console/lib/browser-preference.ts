/**
 * What this browser remembers for a person. Storage is optional: a browser can refuse to read
 * or write it, and then a choice lasts until the page closes. This module is the only one that
 * touches `localStorage`, so no caller handles that refusal itself.
 */
import { useCallback, useState } from 'react';

/** The stored value; null when there is none or storage cannot be read. */
export function readPreference(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Store a value, or remove it with null. Returns the browser's error when it was not saved. */
export function writePreference(key: string, value: string | null): Error | null {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return null;
  } catch (e) {
    console.debug(`Browser preference '${key}' could not be saved`, e);
    return e instanceof Error ? e : new Error(String(e));
  }
}

/**
 * A choice this browser remembers, such as how a page lays out its list. Where storage
 * cannot be read, or holds a value that is not one of `allowed`, the choice is `fallback`.
 */
export function useBrowserPreference<T extends string>(
  key: string,
  allowed: readonly T[],
  fallback: T
): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    const stored = readPreference(key);
    return allowed.find(option => option === stored) ?? fallback;
  });
  const choose = useCallback(
    (next: T): void => {
      setValue(next);
      writePreference(key, next);
    },
    [key]
  );
  return [value, choose];
}
