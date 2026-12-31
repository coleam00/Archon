import { afterEach, expect, test } from 'bun:test';
import { readPreference, writePreference } from './browser-preference';

const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'localStorage', original);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});

test('blocked storage reads as nothing stored, and a write returns the error', () => {
  // A browser that blocks site storage throws on the property itself, not on its methods.
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get: () => {
      throw new Error('access denied');
    },
  });
  expect(readPreference('choice')).toBeNull();
  expect(writePreference('choice', 'a')?.message).toBe('access denied');
});

test('a value is saved, read back, and removed by null', () => {
  const stored = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
  });
  expect(writePreference('choice', 'a')).toBeNull();
  expect(readPreference('choice')).toBe('a');
  expect(writePreference('choice', null)).toBeNull();
  expect(readPreference('choice')).toBeNull();
});
