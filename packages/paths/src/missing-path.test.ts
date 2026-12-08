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
  test('a stat on a missing path is missing; a path through a regular file is not', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-missing-path-')));
    await writeFile(join(root, 'file'), '');

    expect(isMissingPathError(await statError(join(root, 'absent')))).toBe(true);
    // ENOTDIR: the caller decides whether that also reads as absent.
    expect(isMissingPathError(await statError(join(root, 'file', 'child')))).toBe(false);
  });

  test('only an Error carrying ENOENT counts', () => {
    expect(isMissingPathError(null)).toBe(false);
    expect(isMissingPathError({ code: 'ENOENT' })).toBe(false);
    expect(isMissingPathError(Object.assign(new Error('denied'), { code: 'EACCES' }))).toBe(false);
  });
});
