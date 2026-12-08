import { describe, expect, test } from 'bun:test';
import { mkdtemp, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMissingPathError } from './missing-path';
import { trackTempRoots } from './test-utils';

const trackTempRoot = trackTempRoots();

async function statError(path: string): Promise<unknown> {
  return stat(path).then(
    () => {
      throw new Error(`expected stat to fail for ${path}`);
    },
    (error: unknown) => error
  );
}

describe('isMissingPathError', () => {
  test('a stat on a missing path is missing; a path through a regular file is missing only where the OS says so', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-missing-path-')));
    await writeFile(join(root, 'file'), '');

    expect(isMissingPathError(await statError(join(root, 'absent')))).toBe(true);
    // POSIX reports ENOTDIR, which callers judge themselves. Windows reports the same path
    // as ENOENT (the path is not found), and the helper reads the code the OS gave.
    const throughFile = await statError(join(root, 'file', 'child'));
    expect((throughFile as NodeJS.ErrnoException).code).toBe(
      process.platform === 'win32' ? 'ENOENT' : 'ENOTDIR'
    );
    expect(isMissingPathError(throughFile)).toBe(process.platform === 'win32');
  });

  test('only an Error carrying ENOENT counts', () => {
    expect(isMissingPathError(null)).toBe(false);
    expect(isMissingPathError({ code: 'ENOENT' })).toBe(false);
    expect(isMissingPathError(Object.assign(new Error('denied'), { code: 'EACCES' }))).toBe(false);
  });
});
