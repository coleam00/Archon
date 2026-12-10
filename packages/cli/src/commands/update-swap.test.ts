import { describe, expect, it } from 'bun:test';
import { copyFile, rename, rm } from 'node:fs/promises';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { swapExecutable, type SwapFs } from './update-swap';

const track = trackTempRoots();

const OLD = '#!/bin/sh\necho old\n';
const NEW = '#!/bin/sh\necho new\n';

/** A scratch install: the running executable and the staged new one beside it. */
function scratch() {
  const dir = track(mkdtempSync(join(tmpdir(), 'archon-swap-')));
  const files = {
    executable: join(dir, 'archon'),
    staged: join(dir, '.archon-update-1'),
    previous: join(dir, 'archon.previous'),
  };
  writeFileSync(files.executable, OLD, { mode: 0o755 });
  writeFileSync(files.staged, NEW, { mode: 0o755 });
  return files;
}

/** The executable path holds the old or the new binary, still executable. */
function runnable(executable: string): void {
  expect([OLD, NEW]).toContain(readFileSync(executable, 'utf8'));
  // Not modelled on Windows, which has no exec bit.
  if (process.platform !== 'win32') expect(statSync(executable).mode & 0o111).toBe(0o111);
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
    copyFile: (from, to) => step(() => copyFile(from, to)),
    rename: (from, to) => step(() => rename(from, to)),
  };
}

describe('swapExecutable', () => {
  it.each([
    ['posix', 'linux'],
    ['windows', 'win32'],
  ] as const)(
    'recovers a runnable executable from an error at any %s operation',
    async (_, platform) => {
      for (let failAt = 1; ; failAt++) {
        const files = scratch();
        const swapped = await swapExecutable({ ...files, platform }, instrumented(failAt)).then(
          () => true,
          () => false
        );
        runnable(files.executable);
        if (swapped) {
          expect(readFileSync(files.executable, 'utf8')).toBe(NEW);
          expect(readFileSync(files.previous, 'utf8')).toBe(OLD);
          return;
        }
      }
    }
  );

  it('keeps a runnable executable between every two posix operations, so a kill anywhere leaves one', async () => {
    const files = scratch();
    await swapExecutable(
      { ...files, platform: 'linux' },
      instrumented(0, () => {
        expect(existsSync(files.executable)).toBe(true);
        runnable(files.executable);
      })
    );
    runnable(files.executable);
    expect(readFileSync(files.executable, 'utf8')).toBe(NEW);
  });
});
