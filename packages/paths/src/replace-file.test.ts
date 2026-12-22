import { describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replaceFile, replaceFileAsync } from './replace-file';
import { trackTempRoots } from './test-utils';

const trackTempRoot = trackTempRoots();

async function scratch(): Promise<string> {
  return trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-replace-file-')));
}

/**
 * Each form with the fs functions it writes and renames through, so a test can fail the write
 * after the temp file exists, or look at the temp file at the moment of the rename.
 */
const forms = [
  {
    form: 'sync',
    replace: replaceFile,
    spyWrite: (after: () => void) => {
      const original = fs.writeFileSync;
      return spyOn(fs, 'writeFileSync').mockImplementation((...args) => {
        original(...args);
        after();
      });
    },
    spyRename: (seen: (source: fs.PathLike) => void) => {
      const original = fs.renameSync;
      return spyOn(fs, 'renameSync').mockImplementation((source, target) => {
        seen(source);
        original(source, target);
      });
    },
  },
  {
    form: 'async',
    replace: replaceFileAsync,
    spyWrite: (after: () => void) => {
      const original = fsPromises.writeFile;
      return spyOn(fsPromises, 'writeFile').mockImplementation(async (...args) => {
        await original(...args);
        after();
      });
    },
    spyRename: (seen: (source: fs.PathLike) => void) => {
      const original = fsPromises.rename;
      return spyOn(fsPromises, 'rename').mockImplementation(async (source, target) => {
        seen(source);
        await original(source, target);
      });
    },
  },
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

  for (const { form, replace, spyWrite, spyRename } of forms) {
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

    test(`${form}: a write that fails after creating the temp file leaves no temp file`, async () => {
      const dir = await scratch();
      const failure = new Error('disk full');
      const spy = spyWrite(() => {
        throw failure;
      });
      try {
        await expect(
          Promise.resolve().then(() => replace(join(dir, 'record.json'), 'new'))
        ).rejects.toBe(failure);
      } finally {
        spy.mockRestore();
      }
      expect(await readdir(dir)).toEqual([]);
    });

    // Another handle holding the target refuses the rename on Windows; the replace waits it out.
    test(`${form}: on Windows a rename refused by a held handle is retried`, async () => {
      const dir = await scratch();
      const target = join(dir, 'record.json');
      await writeFile(target, 'old');
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      if (!platform) throw new Error('process.platform has no descriptor');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      let calls = 0;
      const spy = spyRename(() => {
        if (++calls === 1) throw Object.assign(new Error('held'), { code: 'EPERM' });
      });
      try {
        await replace(target, 'new');
      } finally {
        spy.mockRestore();
        Object.defineProperty(process, 'platform', platform);
      }
      expect(calls).toBe(2);
      expect(await readFile(target, 'utf8')).toBe('new');
      expect(await readdir(dir)).toEqual(['record.json']);
    });

    test.skipIf(process.platform === 'win32')(
      `${form}: the mode is set before the rename, whatever the umask`,
      async () => {
        const dir = await scratch();
        const modes: number[] = [];
        const spy = spyRename(source => modes.push(fs.statSync(source).mode & 0o777));
        const previous = process.umask(0o277);
        try {
          await replace(join(dir, 'script'), '#!/bin/sh\n', { permissions: 'executable' });
          await replace(join(dir, 'secret'), 'x', { permissions: 'owner-only' });
        } finally {
          process.umask(previous);
          spy.mockRestore();
        }
        expect(modes).toEqual([0o755, 0o600]);
      }
    );
  }
});
