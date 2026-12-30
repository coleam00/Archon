// @archon-test-windows
import { afterEach, describe, expect, it } from 'bun:test';
import { link, rename, rm } from 'node:fs/promises';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { executableDeadlineMs, type HandleRetryClock } from '@archon/paths/windows-handles';
import { swapExecutable, type SwapFs } from './update-swap';

const track = trackTempRoots();

const OLD = '#!/bin/sh\necho old\n';
const NEW = '#!/bin/sh\necho new\n';
const onWindows = process.platform === 'win32';
const exe = onWindows ? '.exe' : '';

const platform = Object.getOwnPropertyDescriptor(process, 'platform');
afterEach(() => {
  if (platform) Object.defineProperty(process, 'platform', platform);
});

/** Runs the rest of the test as if on `name`; `afterEach` restores the real platform. */
function onPlatform(name: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: name, configurable: true });
}

/** A clock whose sleeps advance virtual time at once. */
function virtualClock(): HandleRetryClock {
  let time = 0;
  return {
    now: () => time,
    sleep: async ms => {
      time += ms;
    },
    sleepSync: ms => {
      time += ms;
    },
  };
}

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
  if (!onWindows) expect(statSync(executable).mode & 0o100).toBe(0o100);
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

/** Node's fs, with the first `times` calls of one operation refused as a held file is. */
function refusing(operation: keyof SwapFs, times: number) {
  const refusal = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
  const refused = { calls: 0, refusal };
  const step = (name: keyof SwapFs, run: () => Promise<void>): Promise<void> =>
    name === operation && ++refused.calls <= times ? Promise.reject(refusal) : run();
  const fs: SwapFs = {
    rm: (path, options) => step('rm', () => rm(path, options)),
    link: (existing, name) => step('link', () => link(existing, name)),
    rename: (from, to) => step('rename', () => rename(from, to)),
  };
  return { fs, refused };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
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

  for (const operation of ['rm', 'link', 'rename'] as const) {
    it(`completes on Windows when ${operation} is refused for a moment`, async () => {
      onPlatform('win32');
      const files = scratch();
      writeFileSync(files.previous, 'older');
      const { fs, refused } = refusing(operation, 3);
      await swapExecutable(files, fs, virtualClock());
      expect(refused.calls).toBe(4);
      expect(readFileSync(files.executable, 'utf8')).toBe(NEW);
      expect(readFileSync(files.previous, 'utf8')).toBe(OLD);
    });
  }

  it('fails after the bound when a rename stays refused, and another update then completes', async () => {
    onPlatform('win32');
    const files = scratch();
    const clock = virtualClock();
    const { fs, refused } = refusing('rename', Infinity);
    const error = await rejection(swapExecutable(files, fs, clock));
    expect(clock.now()).toBe(executableDeadlineMs);
    if (!(error instanceof Error)) throw new Error('expected an Error');
    expect(error.message).toContain(files.executable);
    expect(error.cause).toBe(refused.refusal);
    expect(readFileSync(files.executable, 'utf8')).toBe(OLD);
    runnable(files.executable);
    expect(existsSync(files.staged)).toBe(true);

    await swapExecutable(files);
    expect(readFileSync(files.executable, 'utf8')).toBe(NEW);
    expect(readFileSync(files.previous, 'utf8')).toBe(OLD);
  });

  for (const name of ['linux', 'darwin'] as const) {
    it(`fails at once on ${name} when a rename is refused`, async () => {
      onPlatform(name);
      const { fs, refused } = refusing('rename', Infinity);
      expect(await rejection(swapExecutable(scratch(), fs, virtualClock()))).toBe(refused.refusal);
      expect(refused.calls).toBe(1);
    });
  }

  // Windows refuses to overwrite or delete a running executable; the swap replaces a name
  // of it instead. This runs a process from the executable path while the swap replaces it.
  // A refused rename leaves the executable linked at `previous`, so the next update starts there.
  it.skipIf(process.platform !== 'win32').each([
    ['replaces the executable while a process runs from it', false],
    ['replaces a running executable that an earlier swap already linked at previous', true],
  ])(
    '%s',
    async (_name, linked) => {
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
        if (linked) linkSync(files.executable, files.previous);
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
