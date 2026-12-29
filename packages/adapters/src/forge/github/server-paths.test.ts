import { expect, test } from 'bun:test';
import { posix, win32 } from 'node:path';
import { hideFolders, type KnownFolder } from './server-paths';

const folders: KnownFolder[] = [
  ['/home/ann', '[home]'],
  ['/home/ann/.archon', '[archon-home]'],
  ['/home/ann/app', '[project]'],
  ['/', '[root]'],
  ['', '[empty]'],
  ['code/relative', '[relative]'],
];

test.each([
  ['the longest folder wins', '/home/ann/app/a.ts /home/ann/x', '[project]/a.ts [home]/x'],
  ['a sibling with the same start', '/home/anna /home/ann-b /home/ann.old', undefined],
  ['a sibling of a project', '/home/ann/app-old/a.ts', '[home]/app-old/a.ts'],
  ['the end of a sentence', 'It is in /home/ann.', 'It is in [home].'],
  [
    'a quote, a link and a file URL',
    "'/home/ann' (/home/ann/a) file:///home/ann",
    "'[home]' ([home]/a) file://[home]",
  ],
  [
    'an escaped newline and a colour code',
    String.raw`{"out":"one\n/home/ann/a\t/home/ann/b"} ` +
      '\u001b[4m/home/ann/c \u001b[1;31m/home/ann/d',
    String.raw`{"out":"one\n[home]/a\t[home]/b"} ` + '\u001b[4m[home]/c \u001b[1;31m[home]/d',
  ],
  ['a relative path and a URL', 'backup/home/ann ./home/ann https://x.dev/home/ann', undefined],
  ['unusable folders', '/etc/hosts code/relative/x', undefined],
])('%s', (_case, text, shown = text) => {
  expect(hideFolders(text, folders, posix)).toBe(shown);
});

test('Windows paths match in either separator and case, and escaped in JSON', () => {
  const path = 'C:\\Users\\ann\\a.ts';
  const text = [path, 'c:/Users/ann/a.ts', JSON.stringify(path), 'C:\\Users\\anna'].join(' ');
  expect(hideFolders(text, [['C:\\Users\\ann', '[home]']], win32)).toBe(
    '[home]\\a.ts [home]/a.ts "[home]\\\\a.ts" C:\\Users\\anna'
  );
});
