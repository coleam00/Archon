import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { checkSource, collectFiles } from './check-windows-hide';

const trackTempRoot = trackTempRoots();

const source = (body: string): string =>
  `import { spawn, execFile } from 'node:child_process';\n${body}`;

describe('checkSource', () => {
  test('a spawn without windowsHide fails', () => {
    expect(checkSource('a.ts', source("spawn('git', ['status'], { cwd: '.' });"))).toEqual([
      { file: 'a.ts', line: 2, spawner: 'spawn' },
    ]);
  });

  test('windowsHide: true passes', () => {
    expect(checkSource('a.ts', source("spawn('git', ['status'], { windowsHide: true });"))).toEqual(
      []
    );
  });

  test('an exemption comment passes', () => {
    expect(
      checkSource(
        'a.ts',
        source("// windows-hide-exempt: opens the user's terminal\nspawn('git', ['status']);")
      )
    ).toEqual([]);
  });

  test('options spread from a const object are read', () => {
    expect(
      checkSource(
        'a.ts',
        source("const base = { windowsHide: true };\nspawn('git', ['status'], { ...base });")
      )
    ).toEqual([]);
  });

  test('an options value the checker cannot read fails', () => {
    expect(
      checkSource(
        'a.ts',
        source('const run = (options: { cwd: string }): unknown => spawn("git", [], options);')
      )
    ).toHaveLength(1);
  });
});

describe('collectFiles', () => {
  test('scope narrows the files read, and test files are skipped', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-windows-hide-')));
    for (const directory of ['a', 'b']) await mkdir(join(root, directory));
    await writeFile(join(root, 'a', 'one.ts'), '');
    await writeFile(join(root, 'a', 'one.test.ts'), '');
    await writeFile(join(root, 'b', 'two.ts'), '');

    expect(collectFiles(root, ['a']).map(file => basename(file))).toEqual(['one.ts']);
  });
});
