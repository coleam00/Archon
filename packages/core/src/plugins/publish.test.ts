// @archon-test-isolated
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { HandleRetryClock } from '@archon/paths/windows-handles';

const real = { ...fs };
/** Runs before every rename (`path` is its target) and remove, which are what changes the folder. */
let before: (operation: 'rename' | 'rm', path: string) => void | Promise<void> = () => undefined;
mock.module('node:fs/promises', () => ({
  ...real,
  async rename(source: string, target: string) {
    await before('rename', target);
    await real.rename(source, target);
  },
  async rm(path: string, options: Parameters<typeof fs.rm>[1]) {
    await before('rm', path);
    await real.rm(path, options);
  },
}));
const {
  changeInstalledFiles,
  clearMutationWork,
  hasInterruptedChange,
  mutationWorkPath,
  PluginRecoveryError,
  settleInterruptedChange,
} = await import('./publish');

const trackRoot = trackTempRoots();
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
afterEach(() => {
  before = () => undefined;
  mock.restore();
  if (platform) Object.defineProperty(process, 'platform', platform);
});

/** Runs the rest of the test as if on `name`; `afterEach` restores the real platform. */
function onPlatform(name: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: name, configurable: true });
}

/** A clock whose sleeps advance virtual time at once, so a held file costs no real wait. */
function virtualClock(): HandleRetryClock {
  let time = 0;
  return {
    now: () => time,
    sleep: ms => {
      time += ms;
      return Promise.resolve();
    },
    sleepSync: ms => {
      time += ms;
    },
  };
}

const ebusy = (path: string) =>
  Object.assign(new Error(`EBUSY: resource busy or locked, '${path}'`), { code: 'EBUSY' });

/** What is installed before a change and what it installs, executable first and receipt last. */
interface Scenario {
  old: string[];
  /** The paths the caller takes out; an update names the old files and stages over the receipt. */
  leaving?: string[];
  next: string[];
}
const SAME_NAMES: Scenario = { old: ['binary', 'receipt'], next: ['binary', 'receipt'] };
const SCENARIOS: Record<string, Scenario> = {
  'first install': { old: [], next: ['binary', 'companion', 'receipt'] },
  'update with a companion': {
    old: ['binary', 'companion', 'receipt'],
    next: ['binary', 'companion', 'receipt'],
  },
  'update that renames the executable and keeps its companion': {
    old: ['old-binary', 'companion', 'receipt'],
    next: ['binary', 'companion', 'receipt'],
  },
  'update that drops a companion': {
    old: ['binary', 'companion', 'receipt'],
    next: ['binary', 'receipt'],
  },
  'replacement of files no readable receipt names': { ...SAME_NAMES, leaving: [] },
  removal: { old: ['binary', 'companion', 'receipt'], next: [] },
};

type Files = Record<string, string>;
const files = (version: string, names: readonly string[]): Files =>
  Object.fromEntries(names.map(name => [name, `${version} ${name}`]));

/** A plugins folder with the old version installed and the new one staged. */
async function setUp({ old, leaving, next }: Scenario) {
  leaving ??= next.length > 0 ? old.filter(name => name !== 'receipt') : old;
  const root = trackRoot(await real.mkdtemp(join(tmpdir(), 'archon-plugin-publication-')));
  const work = mutationWorkPath(root);
  await real.mkdir(work);
  for (const name of old) await real.writeFile(join(root, name), `old ${name}`);
  for (const name of next) await real.writeFile(join(work, name), `new ${name}`);
  const installed = async (): Promise<Files> => {
    const names = (await real.readdir(root)).filter(name => join(root, name) !== work);
    const contents = names.map(async name => [name, await Bun.file(join(root, name)).text()]);
    return Object.fromEntries(await Promise.all(contents));
  };
  const change = (clock?: HandleRetryClock) =>
    changeInstalledFiles(
      root,
      {
        leaving: leaving.map(name => join(root, name)),
        staged: next.map(name => ({ from: join(work, name), to: join(root, name) })),
      },
      clock
    );
  return { root, work, installed, change };
}

/**
 * Runs `operation` and abandons it for good before its `step`th rename or remove, which leaves the
 * disk as a killed process does: no cleanup of the operation ever runs.
 */
async function stopBefore(step: number, operation: () => Promise<void>) {
  const stopped = Promise.withResolvers<'stopped'>();
  let steps = 0;
  before = () => {
    if (++steps < step) return;
    stopped.resolve('stopped');
    return new Promise(() => undefined);
  };
  const outcome = await Promise.race([operation().then(() => 'finished'), stopped.promise]);
  before = () => undefined;
  return outcome;
}

for (const [name, scenario] of Object.entries(SCENARIOS)) {
  const oldFiles = files('old', scenario.old);
  const newFiles = files('new', scenario.next);
  /** An executable is only ever there with exactly the files of its own version. */
  const expectNoMismatch = (installed: Files) => {
    if ('binary' in installed || 'old-binary' in installed)
      expect([oldFiles, newFiles]).toContainEqual(installed);
  };

  test(`${name}: stopped before any step, and again while it is undone, it ends as it was`, async () => {
    let changeStep = 1;
    for (; ; changeStep++) {
      let undoStep = 1;
      for (; ; undoStep++) {
        const { root, installed, change } = await setUp(scenario);
        if ((await stopBefore(changeStep, change)) === 'finished') {
          expect(await installed()).toEqual(newFiles);
          // The journal, each old and new file's move, and the commit.
          expect(changeStep).toBeGreaterThan(scenario.old.length + scenario.next.length + 2);
          return;
        }
        expectNoMismatch(await installed());
        const undone = await stopBefore(undoStep, () => settleInterruptedChange(root));
        expectNoMismatch(await installed());
        await settleInterruptedChange(root);
        await clearMutationWork(root);
        expect(await installed()).toEqual(oldFiles);
        expect(await real.readdir(root)).toHaveLength(scenario.old.length);
        if (undone === 'finished') break;
      }
    }
  });

  test(`${name}: a failure at any step restores what was installed`, async () => {
    for (let step = 1; ; step++) {
      const { root, installed, change } = await setUp(scenario);
      let steps = 0;
      before = () => {
        if (++steps === step) throw new Error('injected failure');
      };
      const error = await change().then(
        () => undefined,
        (error: unknown) => error
      );
      if (steps < step) {
        expect(error).toBeUndefined();
        expect(await installed()).toEqual(newFiles);
        return;
      }
      expect(String(error)).toContain('injected failure');
      expect(await installed()).toEqual(oldFiles);
      expect(await hasInterruptedChange(root)).toBe(false);
    }
  });
}

test('a change that cannot be undone says so, and a later attempt undoes it', async () => {
  const { root, installed, change } = await setUp(SAME_NAMES);
  before = (_, path) => {
    if (path === join(root, 'binary')) throw new Error('injected failure');
  };
  const error = await change().then(
    () => undefined,
    (error: unknown) => error
  );
  expect(error).toBeInstanceOf(PluginRecoveryError);
  expect(String(error)).toContain(join(root, 'binary'));
  expect((error as Error).cause).toEqual(new Error('injected failure'));
  await clearMutationWork(root);
  await expect(settleInterruptedChange(root)).rejects.toBeInstanceOf(PluginRecoveryError);
  before = () => undefined;
  await settleInterruptedChange(root);
  expect(await installed()).toEqual(files('old', SAME_NAMES.old));
});

test('a journal that cannot be read is refused and kept', async () => {
  const { root, work } = await setUp(SAME_NAMES);
  await real.writeFile(join(work, 'journal.json'), '{}');
  await expect(settleInterruptedChange(root)).rejects.toBeInstanceOf(PluginRecoveryError);
  await clearMutationWork(root);
  expect(await hasInterruptedChange(root)).toBe(true);
});

test('leftovers that cannot be removed are reported, not failed on', async () => {
  const { root, work } = await setUp(SAME_NAMES);
  before = () => {
    throw new Error('injected failure');
  };
  const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
  await clearMutationWork(root);
  expect(warn).toHaveBeenCalledTimes(1);
  before = () => undefined;
  await clearMutationWork(root);
  expect(await real.readdir(root)).not.toContain(basename(work));
});

test('an executable held for longer than the shared default is waited out', async () => {
  onPlatform('win32');
  const { root, installed, change } = await setUp(SAME_NAMES);
  const clock = virtualClock();
  before = (operation, path) => {
    if (operation === 'rename' && path === join(root, 'binary') && clock.now() < 5000)
      throw ebusy(path);
  };
  await change(clock);
  expect(clock.now()).toBe(5000);
  expect(await installed()).toEqual(files('new', SAME_NAMES.next));
});

test('undoing a change waits out a briefly held file', async () => {
  onPlatform('win32');
  const { root, installed, change } = await setUp(SAME_NAMES);
  let failed = false;
  let held = 0;
  before = (_, path) => {
    if (path !== join(root, 'binary')) return;
    if (!failed) {
      failed = true;
      throw new Error('injected failure');
    }
    if (held++ < 3) throw ebusy(path);
  };
  await expect(change(virtualClock())).rejects.toThrow('previous install restored');
  expect(held).toBeGreaterThan(3);
  expect(await installed()).toEqual(files('old', SAME_NAMES.old));
});

test('a file that is never released fails after 10 s and says another process holds it', async () => {
  onPlatform('win32');
  const { root, installed, change } = await setUp(SAME_NAMES);
  const clock = virtualClock();
  before = (_, path) => {
    if (path === join(root, 'receipt') && clock.now() < 10_010) throw ebusy(path);
  };
  await expect(change(clock)).rejects.toThrow(/previous install restored.*another process/);
  expect(await installed()).toEqual(files('old', SAME_NAMES.old));
});

test('off Windows a handle code fails at once', async () => {
  onPlatform('linux');
  const { root, installed, change } = await setUp(SAME_NAMES);
  const clock = virtualClock();
  let attempts = 0;
  before = (_, path) => {
    if (path === join(root, 'receipt') && attempts++ === 0) throw ebusy(path);
  };
  await expect(change(clock)).rejects.toThrow('previous install restored');
  expect(clock.now()).toBe(0);
  expect(await installed()).toEqual(files('old', SAME_NAMES.old));
});
