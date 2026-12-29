// @archon-test-isolated
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { HandleRetryClock } from '@archon/paths/windows-handles';

const real = { ...fs };
let fail: (operation: string, path: string) => boolean = () => false;
/** Fails a rename (by its target) or a remove with EBUSY, as Windows does for a held file. */
let busy: (operation: string, path: string) => boolean = () => false;
const ebusy = (call: string) =>
  Object.assign(new Error(`EBUSY: resource busy or locked, ${call}`), { code: 'EBUSY' });
mock.module('node:fs/promises', () => ({
  ...real,
  async lstat(path: string) {
    if (fail('lstat', path))
      throw Object.assign(new Error('injected stat failure'), { code: 'EACCES' });
    return real.lstat(path);
  },
  async copyFile(source: string, target: string) {
    if (fail('copyFile', source)) throw new Error('injected copy failure');
    return real.copyFile(source, target);
  },
  async rename(source: string, target: string) {
    if (fail('rename', source)) throw new Error('injected rename failure');
    if (busy('rename', target)) throw ebusy(`rename '${source}' -> '${target}'`);
    return real.rename(source, target);
  },
  async rm(path: string, options: Parameters<typeof fs.rm>[1]) {
    if (fail('rm', path)) throw new Error('injected remove failure');
    if (busy('rm', path)) throw ebusy(`rm '${path}'`);
    return real.rm(path, options);
  },
}));
const { publishPlugin } = await import('./publish');
/** What a file that stays held adds to its original error. */
const heldFor10s =
  '. The file stayed unavailable for 10 s; another process probably holds it. Close whatever uses it and retry.';
const isBackup = (path: string): boolean => /[a-f0-9]{12}\.partial$/.test(path);
const trackRoot = trackTempRoots();
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
afterEach(() => {
  fail = () => false;
  busy = () => false;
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

async function fixture(update: boolean, renamed: boolean) {
  const root = trackRoot(await real.mkdtemp(join(tmpdir(), 'archon-plugin-publication-')));
  const receiptFile = join(root, 'receipt.json');
  const target = join(root, 'binary');
  const oldBinary = renamed ? join(root, 'old-binary') : target;
  const stagedReceipt = join(root, 'receipt.partial');
  const stagedBinary = join(root, 'binary.partial');
  if (update) {
    await real.writeFile(receiptFile, 'old receipt');
    await real.writeFile(oldBinary, 'old binary');
  }
  await real.writeFile(stagedReceipt, 'new receipt');
  await real.writeFile(stagedBinary, 'new binary');
  return {
    root,
    oldBinary,
    receiptFile,
    target,
    stagedReceipt,
    stagedBinary,
    staged: [{ from: stagedBinary, to: target }],
    previousFiles: update ? [oldBinary] : [],
  };
}

for (const update of [false, true]) {
  for (const stage of ['receipt', 'binary', ...(update ? ['obsolete'] : [])]) {
    test(`${update ? 'update' : 'fresh install'} rolls back failure publishing ${stage}`, async () => {
      const fixtureData = await fixture(update, true);
      const { receiptFile, target, oldBinary, stagedReceipt, stagedBinary, root } = fixtureData;
      let injected = false;
      fail = (op, path) => {
        const matches =
          stage === 'receipt'
            ? op === 'rename' && path === stagedReceipt
            : stage === 'binary'
              ? op === 'rename' && path === stagedBinary
              : op === 'rm' && path === oldBinary;
        if (matches && !injected) {
          injected = true;
          return true;
        }
        return false;
      };
      await expect(publishPlugin(fixtureData)).rejects.toThrow('previous install restored');
      expect(injected).toBe(true);
      expect(await Bun.file(target).exists()).toBe(false);
      if (update) {
        expect(await Bun.file(receiptFile).text()).toBe('old receipt');
        expect(await Bun.file(oldBinary).text()).toBe('old binary');
      } else expect(await Bun.file(receiptFile).exists()).toBe(false);
      expect((await real.readdir(root)).filter(isBackup)).toEqual([]);
    });
  }
}

test('a failed companion rename rolls back the executable published before it', async () => {
  const data = await fixture(true, false);
  const companion = join(data.root, 'photon.wasm');
  const stagedCompanion = join(data.root, 'photon.wasm.partial');
  await real.writeFile(companion, 'old companion');
  await real.writeFile(stagedCompanion, 'new companion');
  fail = (op, path) => op === 'rename' && path === stagedCompanion;
  await expect(
    publishPlugin({
      ...data,
      staged: [...data.staged, { from: stagedCompanion, to: companion }],
      previousFiles: [data.target, companion],
    })
  ).rejects.toThrow('previous install restored');
  expect(await Bun.file(data.receiptFile).text()).toBe('old receipt');
  expect(await Bun.file(data.target).text()).toBe('old binary');
  expect(await Bun.file(companion).text()).toBe('old companion');
  expect((await real.readdir(data.root)).filter(isBackup)).toEqual([]);
});

test.each(['lstat', 'copyFile'])(
  '%s failure refuses publication before replacing installed files',
  async operation => {
    const data = await fixture(true, false);
    fail = (op, path) => op === operation && path === data.oldBinary;
    await expect(publishPlugin(data)).rejects.toThrow(
      `Plugin could not back up installed files: ${data.receiptFile}. injected ${operation === 'lstat' ? 'stat' : 'copy'} failure`
    );
    expect(await Bun.file(data.receiptFile).text()).toBe('old receipt');
    expect(await Bun.file(data.target).text()).toBe('old binary');
    expect(await Bun.file(data.stagedReceipt).text()).toBe('new receipt');
    expect(await Bun.file(data.stagedBinary).text()).toBe('new binary');
    expect((await real.readdir(data.root)).sort()).toEqual([
      'binary',
      'binary.partial',
      'receipt.json',
      'receipt.partial',
    ]);
  }
);

test('failed same-name update restores executable bytes', async () => {
  const data = await fixture(true, false);
  fail = (op, path) => op === 'rename' && path === data.stagedBinary;
  await expect(publishPlugin(data)).rejects.toThrow('previous install restored');
  expect(await Bun.file(data.target).text()).toBe('old binary');
  expect(await Bun.file(data.receiptFile).text()).toBe('old receipt');
});

test('successful same-name update replaces receipt and executable without leftover staging files', async () => {
  const data = await fixture(true, false);
  await publishPlugin(data);
  expect(await Bun.file(data.receiptFile).text()).toBe('new receipt');
  expect(await Bun.file(data.target).text()).toBe('new binary');
  expect((await real.readdir(data.root)).sort()).toEqual(['binary', 'receipt.json']);
});

test('rollback failure reports recovery paths and preserves the usable backup', async () => {
  const data = await fixture(true, false);
  fail = (op, path) =>
    op === 'rename' && (path === data.stagedBinary || path.startsWith(data.receiptFile + '.'));
  const error = await publishPlugin(data).then(
    () => undefined,
    (error: unknown) => error
  );
  expect(String(error)).toContain('rollback failed; recovery required');
  expect(String(error)).toContain(data.receiptFile);
  // The publication failure that triggered the rollback is the reason to act on.
  expect(String(error)).toContain('injected rename failure');
  expect((error as Error).cause).toBeInstanceOf(Error);
  const backup = (await real.readdir(data.root)).find(name => name.startsWith('receipt.json.'));
  expect(backup).toBeDefined();
  expect(await Bun.file(join(data.root, backup ?? '')).text()).toBe('old receipt');
});

test('backup cleanup after commit warns and preserves installed success', async () => {
  const data = await fixture(true, true);
  fail = (op, path) => op === 'rm' && isBackup(path);
  const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
  await publishPlugin(data);
  expect(await Bun.file(data.receiptFile).text()).toBe('new receipt');
  expect(await Bun.file(data.target).text()).toBe('new binary');
  expect(await Bun.file(data.oldBinary).exists()).toBe(false);
  expect(warn.mock.calls.flat().join('\n')).toContain('Plugin backup cleanup failed:');
});

test('rollback waits out a briefly locked receipt', async () => {
  const data = await fixture(true, false);
  onPlatform('win32');
  let binaryFailed = false;
  let receiptFailures = 0;
  fail = (op, path) => {
    if (op === 'rename' && path === data.stagedBinary) binaryFailed = true;
    return binaryFailed && path === data.stagedBinary;
  };
  busy = (op, target) => {
    if (op !== 'rename' || !binaryFailed || target !== data.receiptFile || receiptFailures >= 3)
      return false;
    receiptFailures++;
    return true;
  };
  await expect(publishPlugin(data, virtualClock())).rejects.toThrow('previous install restored');
  expect(receiptFailures).toBe(3);
  expect(await Bun.file(data.receiptFile).text()).toBe('old receipt');
  expect(await Bun.file(data.target).text()).toBe('old binary');
});

test('backup cleanup after commit waits out a briefly locked backup', async () => {
  const data = await fixture(true, true);
  onPlatform('win32');
  let failures = 0;
  busy = (op, path) => {
    if (op !== 'rm' || !isBackup(path) || failures >= 3) return false;
    failures++;
    return true;
  };
  const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
  await publishPlugin(data, virtualClock());
  expect(failures).toBe(3);
  expect(warn).not.toHaveBeenCalled();
  expect((await real.readdir(data.root)).sort()).toEqual(['binary', 'receipt.json']);
});

test('a failed update discards the backup of an executable it never replaced, even while that executable is held', async () => {
  const data = await fixture(true, false);
  onPlatform('win32');
  fail = (op, path) => op === 'rename' && path === data.stagedBinary;
  // Renaming the backup back over the untouched executable would never get through.
  busy = (op, target) => op === 'rename' && target === data.target;
  await expect(publishPlugin(data, virtualClock())).rejects.toThrow('previous install restored');
  expect(await Bun.file(data.target).text()).toBe('old binary');
  expect(await Bun.file(data.receiptFile).text()).toBe('old receipt');
  expect((await real.readdir(data.root)).filter(isBackup)).toEqual([]);
});

test('a failed update names a backup that stays locked instead of leaving it silently', async () => {
  const data = await fixture(true, false);
  onPlatform('win32');
  fail = (op, path) => op === 'rename' && path === data.stagedBinary;
  busy = (op, path) => op === 'rm' && isBackup(path);
  const error = await publishPlugin(data, virtualClock()).then(
    () => undefined,
    (error: unknown) => error
  );
  expect(String(error)).toContain('previous install restored');
  const leftovers = (await real.readdir(data.root)).filter(isBackup);
  expect(leftovers).toHaveLength(1);
  const backup = join(data.root, leftovers[0] ?? '');
  expect(String(error)).toContain(
    `Remove leftover backups: ${backup} (EBUSY: resource busy or locked, rm '${backup}'${heldFor10s})`
  );
  expect(await Bun.file(data.target).text()).toBe('old binary');
  expect(await Bun.file(data.receiptFile).text()).toBe('old receipt');
});

test('publication waits out a staged executable held for longer than the shared default', async () => {
  onPlatform('win32');
  const data = await fixture(true, false);
  const clock = virtualClock();
  busy = (op, target) => op === 'rename' && target === data.target && clock.now() < 5000;
  await publishPlugin(data, clock);
  expect(clock.now()).toBe(5000);
  expect(await Bun.file(data.receiptFile).text()).toBe('new receipt');
  expect(await Bun.file(data.target).text()).toBe('new binary');
  expect((await real.readdir(data.root)).sort()).toEqual(['binary', 'receipt.json']);
});

test('a staged executable that is never released fails by name after 10 s and restores the previous install', async () => {
  onPlatform('win32');
  const data = await fixture(true, false);
  const clock = virtualClock();
  busy = (op, target) => op === 'rename' && target === data.target;
  await expect(publishPlugin(data, clock)).rejects.toThrow(
    `previous install restored: ${data.receiptFile}. EBUSY: resource busy or locked, rename '${data.stagedBinary}' -> '${data.target}'${heldFor10s}`
  );
  expect(clock.now()).toBe(10_000);
  expect(await Bun.file(data.receiptFile).text()).toBe('old receipt');
  expect(await Bun.file(data.target).text()).toBe('old binary');
  expect((await real.readdir(data.root)).filter(isBackup)).toEqual([]);
});

test.each(['rename', 'rm'])('off Windows a handle code from %s fails at once', async operation => {
  onPlatform('linux');
  const data = await fixture(true, true);
  const refused = operation === 'rename' ? data.target : data.oldBinary;
  const clock = virtualClock();
  let attempts = 0;
  busy = (op, path) => {
    if (op !== operation || path !== refused) return false;
    attempts++;
    return true;
  };
  const error = await publishPlugin(data, clock).then(
    () => undefined,
    (error: unknown) => error
  );
  expect(String(error)).toContain('previous install restored');
  expect(String(error)).toContain('EBUSY: resource busy or locked');
  expect(String(error)).not.toContain('another process');
  expect(attempts).toBe(1);
  expect(clock.now()).toBe(0);
  expect(await Bun.file(data.receiptFile).text()).toBe('old receipt');
  expect(await Bun.file(data.oldBinary).text()).toBe('old binary');
});
