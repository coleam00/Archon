import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replaceFile, replaceFileAsync } from './replace-file';
import { trackTempRoots } from './test-utils';

const trackTempRoot = trackTempRoots();

async function scratch(): Promise<string> {
  return trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-replace-file-')));
}

const forms = [
  ['sync', replaceFile],
  ['async', replaceFileAsync],
] as const;

describe('replaceFile', () => {
  test('overlapping writes to one path each stage their own temp file', async () => {
    const dir = await scratch();
    const target = join(dir, 'record.json');
    // Large enough that the writes overlap; a shared temp name would fail under `wx`.
    const inputs = Array.from({ length: 20 }, (_, i) => String(i % 10).repeat(1_000_000 + i));
    await Promise.all(inputs.map(input => replaceFileAsync(target, input)));
    expect(inputs).toContain(await readFile(target, 'utf8'));
    expect(await readdir(dir)).toEqual(['record.json']);
  });

  for (const [form, replace] of forms) {
    test(`${form}: replaces an existing file whole`, async () => {
      const dir = await scratch();
      const target = join(dir, 'record.json');
      await writeFile(target, 'old contents that are longer than the new');
      await replace(target, 'new');
      expect(await readFile(target, 'utf8')).toBe('new');
      expect(await readdir(dir)).toEqual(['record.json']);
    });

    test(`${form}: a failed rename leaves no temp file`, async () => {
      const dir = await scratch();
      const target = join(dir, 'occupied');
      await mkdir(target);
      await writeFile(join(target, 'inside'), 'x');
      await expect(Promise.resolve().then(() => replace(target, 'new'))).rejects.toThrow();
      expect(await readdir(dir)).toEqual(['occupied']);
    });

    test(`${form}: a failed write leaves nothing behind`, async () => {
      const dir = await scratch();
      const target = join(dir, 'missing', 'record.json');
      await expect(Promise.resolve().then(() => replace(target, 'new'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(await readdir(dir)).toEqual([]);
    });

    test.skipIf(process.platform === 'win32')(
      `${form}: the mode is set before the rename, whatever the umask`,
      async () => {
        const dir = await scratch();
        const previous = process.umask(0o277);
        try {
          await replace(join(dir, 'script'), '#!/bin/sh\n', { permissions: 'executable' });
          await replace(join(dir, 'secret'), 'x', { permissions: 'owner-only' });
        } finally {
          process.umask(previous);
        }
        // A rename keeps the inode, so the target's mode is the one the temp file had.
        expect((await stat(join(dir, 'script'))).mode & 0o777).toBe(0o755);
        expect((await stat(join(dir, 'secret'))).mode & 0o777).toBe(0o600);
      }
    );
  }
});
