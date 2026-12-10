import { describe, expect, it } from 'bun:test';
import { copyFile, rename, rm } from 'node:fs/promises';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { swapExecutable, type SwapFs } from './update-swap';

const track = trackTempRoots();

const OLD = '#!/bin/sh\necho old\n';
const NEW = '#!/bin/sh\necho new\n';

/** Node's fs, with the `failAt`-th operation (1-based) throwing instead of running. */
function interrupted(failAt: number): { fs: SwapFs; ops: () => number } {
  let count = 0;
  const step = <T>(run: () => Promise<T>): Promise<T> =>
    ++count === failAt ? Promise.reject(new Error(`interrupted at op ${failAt}`)) : run();
  return {
    fs: {
      rm: (path, options) => step(() => rm(path, options)),
      copyFile: (from, to) => step(() => copyFile(from, to)),
      rename: (from, to) => step(() => rename(from, to)),
    },
    ops: () => count,
  };
}

describe('swapExecutable', () => {
  it.each([
    ['posix', 'linux'],
    ['windows', 'win32'],
  ] as const)(
    'leaves a runnable executable however the %s swap is interrupted',
    async (_, platform) => {
      for (let failAt = 1; ; failAt++) {
        const dir = track(mkdtempSync(join(tmpdir(), 'archon-swap-')));
        const executable = join(dir, 'archon');
        const staged = join(dir, '.archon-update-1');
        const previous = join(dir, 'archon.previous');
        writeFileSync(executable, OLD, { mode: 0o755 });
        writeFileSync(staged, NEW, { mode: 0o755 });
        const { fs, ops } = interrupted(failAt);
        const swapped = await swapExecutable({ executable, staged, previous, platform }, fs).then(
          () => true,
          () => false
        );
        expect([OLD, NEW]).toContain(readFileSync(executable, 'utf8'));
        // The executable is never left without its exec bit (not modelled on Windows).
        if (process.platform !== 'win32') expect(statSync(executable).mode & 0o111).toBe(0o111);
        if (swapped) {
          // Every operation ran: the swap finished, with the old binary kept.
          expect(failAt).toBeGreaterThan(ops());
          expect(readFileSync(executable, 'utf8')).toBe(NEW);
          expect(readFileSync(previous, 'utf8')).toBe(OLD);
          return;
        }
      }
    }
  );
});
