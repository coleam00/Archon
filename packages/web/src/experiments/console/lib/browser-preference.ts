import { useState } from 'react';

function readPreference(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/**
 * A choice this browser remembers, such as how a page lays out its list. Storage is
 * optional: where it cannot be read, or holds a value that is not one of `allowed`, the
 * choice is `fallback`; where it cannot be written, the choice lasts until the page closes.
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
  const choose = (next: T): void => {
    setValue(next);
    try {
      localStorage.setItem(key, next);
    } catch {
      // Browser storage is optional; the choice still holds for this page.
    }
  };
  return [value, choose];
}
