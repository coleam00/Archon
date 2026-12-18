import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHAT_COMMANDS } from '../command-handler';
import { formatSpellings, helpEntries } from './help';

// Directory-qualified on purpose: should-run-test-suite.test.ts finds the Markdown a test
// reads by this path, and requires it to run the suite when it changes.
const PAGE = 'packages/docs-web/src/content/docs/reference/commands.md';

test('the commands reference lists exactly the chat commands /help lists, spelled the same', () => {
  const page = readFileSync(join(import.meta.dir, '../../../../../', PAGE), 'utf8').replaceAll(
    '\r\n',
    '\n'
  ); // `* text=auto` checks the page out with CRLF on Windows
  // A command row's first cell, up to the first unescaped pipe; `\|` is a pipe in a usage.
  const cells = page
    .split('\n')
    .filter(line => line.startsWith('| `/'))
    .map(line => (line.slice(2).split(/(?<!\\) \| /)[0] ?? '').replaceAll('\\|', '|').trim());
  const listed = helpEntries({}, CHAT_COMMANDS).map(e => formatSpellings(e.spellings));
  expect(cells.sort()).toEqual(listed.sort());
});
