import { describe, expect, test } from 'bun:test';
import { isChatSenderAllowed, readChatAllowlist } from './allowlist';

const VAR = 'TEST_ALLOWED_USER_IDS';
const numeric = (id: string): boolean => /^\d+$/.test(id);
const read = (value: string | undefined, isValidId?: (id: string) => boolean) =>
  readChatAllowlist(VAR, isValidId, value === undefined ? {} : { [VAR]: value });

describe('readChatAllowlist', () => {
  test('an unset or blank variable is open', () => {
    expect(read(undefined, numeric)).toEqual({ kind: 'open' });
    expect(read('', numeric)).toEqual({ kind: 'open' });
    expect(read('   ', numeric)).toEqual({ kind: 'open' });
  });

  test('a list of valid ids restricts to those ids, ignoring spaces and empty entries', () => {
    for (const value of ['111,222', ' 111 , 222 ', '111,,222']) {
      expect(read(value, numeric)).toEqual({ kind: 'restricted', ids: new Set(['111', '222']) });
    }
  });

  test('a set variable with no id is refused, never open', () => {
    expect(() => read(',,,', numeric)).toThrow(VAR);
    expect(() => read(' , ', numeric)).toThrow(VAR);
  });

  test('an invalid entry is refused, naming the variable and the entry', () => {
    expect(() => read('alice', numeric)).toThrow(new RegExp(`${VAR}.*alice`));
    expect(() => read('111,alice', numeric)).toThrow(/alice/);
  });

  test('without an id check any non-empty entry is an id', () => {
    expect(read('U01ABC')).toEqual({ kind: 'restricted', ids: new Set(['U01ABC']) });
  });
});

describe('isChatSenderAllowed', () => {
  test('open admits any sender', () => {
    expect(isChatSenderAllowed({ kind: 'open' }, '999')).toBe(true);
    expect(isChatSenderAllowed({ kind: 'open' }, undefined)).toBe(true);
  });

  test('restricted admits only a listed id', () => {
    const allowlist = read('111,222', numeric);
    expect(isChatSenderAllowed(allowlist, '222')).toBe(true);
    for (const id of ['999', undefined, '', '   ']) {
      expect(isChatSenderAllowed(allowlist, id)).toBe(false);
    }
  });
});
