import { expect, test } from 'bun:test';
import { chmod, lstat, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathBytes } from './path-bytes';
import { trackTempRoots } from './test-utils';

const roots = trackTempRoots();

// 0600 can be listed but not entered; 0000 cannot be listed.
for (const mode of [0o600, 0o000])
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    `a folder of mode ${mode.toString(8)} fails the walk, or is named once beside every readable byte when the caller asks`,
    async () => {
      const root = roots(await mkdtemp(join(tmpdir(), 'path-bytes-')));
      const locked = join(root, 'locked');
      await mkdir(locked);
      for (const name of ['a', 'b', 'c']) await writeFile(join(locked, name), 'x'.repeat(10));
      await writeFile(join(root, 'readable'), 'x'.repeat(5000));
      const readable = (await lstat(root)).size + (await lstat(locked)).size + 5000;
      expect(await pathBytes(root)).toBe(readable + 30);

      await chmod(locked, mode);
      try {
        await expect(pathBytes(root)).rejects.toMatchObject({ code: 'EACCES' });
        const unread = new Map<string, unknown>();
        expect(await pathBytes(root, { unread })).toBe(readable);
        expect([...unread]).toEqual([[locked, expect.objectContaining({ code: 'EACCES' })]]);
      } finally {
        await chmod(locked, 0o755);
      }
    }
  );
