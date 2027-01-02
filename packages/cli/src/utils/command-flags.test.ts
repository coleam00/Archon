/** The one reader of a flag's whole number, its `name=value` pairs and its `name=path` files. */
import { describe, expect, test } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { trackTempRoots } from '@archon/paths/test-utils';
import { pairsOf, pairsValue, wholeNumber } from './command-flags';

const track = trackTempRoots();
const { inputs } = operatorDeclarations.runStart.cli.input;

test('a whole number is decimal digits, not every text JavaScript reads as a number', () => {
  expect(wholeNumber('--limit <n>', '5')).toBe(5);
  for (const text of ['0x10', '1e1', ' 5', '1.5', ''])
    expect(() => wholeNumber('--limit <n>', text)).toThrow(
      `--limit <n> takes a whole number, not '${text}'.`
    );
});

describe('pairs', () => {
  test('split at the first =, and an empty value is a value', () => {
    expect(pairsOf(inputs, ['query=a=b=c', 'scope='])).toEqual({ query: 'a=b=c', scope: '' });
  });

  test('a name given twice is refused without its values', () => {
    expect(() => pairsOf(inputs, ['a=hunter2', 'a=hunter3'])).toThrow(
      /^--input names 'a' twice\.$/
    );
  });

  test('text without = is refused by its position, never repeated', () => {
    expect(() => pairsOf(inputs, ['a=1', 'hunter2'])).toThrow(
      /^--input takes <name=value>; number 2 has no '='\.$/
    );
    expect(() => pairsOf(inputs.files, ['hunter2'])).toThrow(
      /^--input-file takes <name=path>; number 1 has no '='\.$/
    );
  });

  test('only the files flag reads a file, from cwd, and passes its content on exactly', async () => {
    const dir = track(await mkdtemp(join(tmpdir(), 'archon-command-flags-')));
    await writeFile(join(dir, 'brief.md'), 'line one\n\nline two\n');
    expect(await pairsValue(inputs, 'input', ['a=brief.md'], ['b=brief.md'], dir)).toEqual({
      a: 'brief.md',
      b: 'line one\n\nline two\n',
    });
  });
});
