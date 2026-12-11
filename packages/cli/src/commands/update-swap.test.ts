// @archon-test-windows
import { describe, expect, it } from 'bun:test';
import { link, rename, rm } from 'node:fs/promises';
import { copyFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { swapExecutable, type SwapFs } from './update-swap';

const track = trackTempRoots();

const OLD = '#!/bin/sh\necho old\n';
const NEW = '#!/bin/sh\necho new\n';
const exe = process.platform === 'win32' ? '.exe' : '';

/** A scratch install: the executable and the staged new one beside it. */
function scratch() {
  const dir = track(mkdtempSync(join(tmpdir(), 'archon-swap-')));
  const files = {
    executable: join(dir, `archon${exe}`),
    staged: join(dir, `.archon-update-1${exe}`),
    previous: join(dir, `archon.previous${exe}`),
  };
  writeFileSync(files.executable, OLD, { mode: 0o755 });
  writeFileSync(files.staged, NEW, { mode: 0o755 });
  return files;
}

/** The executable path holds the old or the new binary, still executable. */
function runnable(executable: string): void {
  expect([OLD, NEW]).toContain(readFileSync(executable, 'utf8'));
  // Windows has no exec bit. The owner's bit is the one every umask leaves.
  if (process.platform !== 'win32') expect(statSync(executable).mode & 0o100).toBe(0o100);
}

/**
 * Node's fs, with `before` called ahead of each operation and the `failAt`-th operation
 * (1-based) throwing instead of running.
 */
function instrumented(failAt: number, before: () => void = () => undefined): SwapFs {
  let count = 0;
  const step = <T>(run: () => Promise<T>): Promise<T> => {
    before();
    return ++count === failAt ? Promise.reject(new Error(`failed at op ${failAt}`)) : run();
  };
  return {
    rm: (path, options) => step(() => rm(path, options)),
    link: (existing, name) => step(() => link(existing, name)),
    rename: (from, to) => step(() => rename(from, to)),
  };
}

describe('swapExecutable', () => {
  it('has a runnable executable between every two operations, so a kill anywhere leaves one', async () => {
    const files = scratch();
    await swapExecutable(
      files,
      instrumented(0, () => runnable(files.executable))
    );
    expect(readFileSync(files.executable, 'utf8')).toBe(NEW);
    expect(readFileSync(files.previous, 'utf8')).toBe(OLD);
  });

  it('leaves the old executable in place when any operation fails', async () => {
    for (const failAt of [1, 2, 3]) {
      const files = scratch();
      await expect(swapExecutable(files, instrumented(failAt))).rejects.toThrow();
      expect(readFileSync(files.executable, 'utf8')).toBe(OLD);
      runnable(files.executable);
    }
  });

  // Windows refuses to overwrite or delete a running executable; the swap replaces a name
  // of it instead. This runs a process from the executable path while the swap replaces it.
  it.skipIf(process.platform !== 'win32')(
    'replaces the executable while a process runs from it',
    async () => {
      const files = scratch();
      copyFileSync(process.execPath, files.executable);
      const running = Bun.spawn([files.executable, '-e', 'setInterval(() => {}, 1000)'], {
        stdout: 'ignore',
        stderr: 'ignore',
      });
      try {
        // Give the process time to start running from its image.
        await Bun.sleep(1000);
        expect(running.exitCode).toBeNull();
        await swapExecutable(files);
        expect(readFileSync(files.executable, 'utf8')).toBe(NEW);
        expect(statSync(files.previous).size).toBe(statSync(process.execPath).size);
      } finally {
        running.kill();
        await running.exited;
      }
    },
    30_000
  );
});
