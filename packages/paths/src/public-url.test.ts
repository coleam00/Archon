import { describe, expect, test } from 'bun:test';
import { publicUrl } from './public-url';

const read = (value: string): ReturnType<typeof publicUrl> =>
  publicUrl({ ARCHON_PUBLIC_URL: value });

describe('publicUrl', () => {
  test('unset or blank means no public URL', () => {
    expect(publicUrl({})).toBeUndefined();
    expect(read('  ')).toBeUndefined();
  });

  test('an https URL gives its base without a trailing slash and its origin', () => {
    expect(read('https://archon.example.test/')).toEqual({
      base: 'https://archon.example.test',
      origin: 'https://archon.example.test',
    });
    expect(read(' https://archon.example.test:8443/tools/archon/ ')).toEqual({
      base: 'https://archon.example.test:8443/tools/archon',
      origin: 'https://archon.example.test:8443',
    });
  });

  test('http is accepted on a loopback host', () => {
    expect(read('http://localhost:3090')?.base).toBe('http://localhost:3090');
    expect(read('http://127.0.0.2:3090')?.origin).toBe('http://127.0.0.2:3090');
    expect(read('http://[::1]:3090')?.origin).toBe('http://[::1]:3090');
  });

  test.each([
    ['http on a private address', 'http://192.168.1.10:3090', 'https URL'],
    ['http on a public host', 'http://archon.example.test', 'https URL'],
    ['another scheme', 'ftp://archon.example.test', 'https URL'],
    ['a value that is not a URL', 'archon.example.test', 'https URL'],
    ['a username and password', 'https://me:secret@archon.example.test', 'username'],
    ['a query', 'https://archon.example.test/?x=1', 'query'],
    ['a fragment', 'https://archon.example.test/#x', 'fragment'],
  ])('%s is refused', (_case, value, rule) => {
    expect(() => read(value)).toThrow(rule);
    expect(() => read(value)).toThrow('ARCHON_PUBLIC_URL');
  });
});
