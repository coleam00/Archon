import { expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { withPluginMutationLock } from '@archon/core/plugins/mutation-lock';

const trackRoot = trackTempRoots();
const pluginsFolder = async () =>
  trackRoot(await mkdtemp(join(tmpdir(), 'archon-plugin-mutation-lock-')));
const command = (pluginsDir: string) =>
  withPluginMutationLock(pluginsDir, () => Promise.resolve('ran'));

/** Another process that holds the lock on `pluginsDir` until it is ended. */
async function holder(pluginsDir: string) {
  const script = join(import.meta.dir, '../../../../scripts/fixtures/hold-plugin-lock.ts');
  const child = Bun.spawn([process.execPath, script, pluginsDir], {
    stdout: 'pipe',
    stderr: 'inherit',
  });
  const { value } = await child.stdout.getReader().read();
  expect(new TextDecoder().decode(value)).toBe('held\n');
  return child;
}

test.each(['SIGINT', 'SIGTERM', 'SIGKILL'] as const)(
  'a command ended with %s while it holds the lock does not block the next one',
  async signal => {
    const pluginsDir = await pluginsFolder();
    const child = await holder(pluginsDir);
    child.kill(signal);
    await child.exited;
    expect(await command(pluginsDir)).toBe('ran');
    expect(await readdir(pluginsDir)).toEqual(['.mutation-lock.db']);
  }
);

test('a live owner is refused, however long it has held the lock', async () => {
  const pluginsDir = await pluginsFolder();
  const child = await holder(pluginsDir);
  try {
    const longAgo = new Date(0);
    for (const file of ['.mutation-lock', '.mutation-lock.db'])
      await utimes(join(pluginsDir, file), longAgo, longAgo);
    await expect(command(pluginsDir)).rejects.toThrow('Plugin mutation locked');
  } finally {
    child.kill('SIGKILL');
    await child.exited;
  }
});

// On a file neither can write, two commands would both get the SQLite transaction. Root can write
// anything.
test.skipIf(process.getuid?.() === 0)(
  'a lock file or folder this user cannot use is refused with the repair, also beside a live owner',
  async () => {
    const pluginsDir = await pluginsFolder();
    const file = join(pluginsDir, '.mutation-lock.db');
    const expectRepair = () =>
      expect(command(pluginsDir)).rejects.toThrow(`${pluginsDir} and everything in it must belong`);
    /** Refused while the folder cannot be written. Windows has no such mode. */
    const expectRepairInFolder = async () => {
      if (process.platform === 'win32') return;
      await chmod(pluginsDir, 0o555);
      await expectRepair();
      await chmod(pluginsDir, 0o755);
    };
    await expectRepairInFolder();
    expect(await command(pluginsDir)).toBe('ran');
    await expectRepairInFolder();
    for (const mode of [0o444, 0o000]) {
      await chmod(file, mode);
      await expectRepair();
      await expectRepairInFolder();
    }

    await chmod(file, 0o644);
    const child = await holder(pluginsDir);
    try {
      const held = await readdir(pluginsDir);
      await chmod(file, 0o444);
      await expectRepair();
      expect(await readdir(pluginsDir)).toEqual(held);
    } finally {
      child.kill('SIGKILL');
      await child.exited;
      await chmod(file, 0o644);
    }
  }
);

test('a second command in the same process is refused, and one after it runs', async () => {
  const pluginsDir = await pluginsFolder();
  await withPluginMutationLock(pluginsDir, async () => {
    await expect(command(pluginsDir)).rejects.toThrow('Plugin mutation locked');
  });
  expect(await command(pluginsDir)).toBe('ran');
});

/** The record this process writes, and the folder it wrote it in. */
async function ownRecord() {
  const pluginsDir = await pluginsFolder();
  const path = join(pluginsDir, '.mutation-lock');
  const record = await withPluginMutationLock(pluginsDir, () => readFile(path, 'utf8'));
  return { pluginsDir, path, record: JSON.parse(record) as Record<string, unknown> };
}

test('a record left by this machine is taken over', async () => {
  const { pluginsDir, path, record } = await ownRecord();
  // Before a reboot this host had another kernel id; a recreated container has another hostname.
  const abandoned: Record<string, unknown>[] = [{ ...record, kernel: 'before-reboot' }];
  if (process.platform === 'linux') abandoned.push({ ...record, host: 'recreated-container' });
  for (const left of abandoned) {
    await writeFile(path, JSON.stringify(left));
    expect(await command(pluginsDir)).toBe('ran');
  }
});

test.each([
  ['another platform', { platform: 'elsewhere', host: hostname(), pid: 1 }],
  ['another machine', { platform: process.platform, host: 'other', kernel: 'other', pid: 1 }],
  ['another machine without a kernel id', { platform: process.platform, host: 'other', pid: 1 }],
])('a record from %s is refused and stays', async (_, record) => {
  const pluginsDir = await pluginsFolder();
  const path = join(pluginsDir, '.mutation-lock');
  await writeFile(path, JSON.stringify(record));
  await expect(command(pluginsDir)).rejects.toThrow(`remove ${path} only after`);
  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(record);
});

test('the lock directory of an older Archon is refused and stays', async () => {
  const pluginsDir = await pluginsFolder();
  await mkdir(join(pluginsDir, '.mutation-lock'));
  await expect(command(pluginsDir)).rejects.toThrow('Plugin mutation locked');
  expect((await readdir(pluginsDir)).sort()).toEqual(['.mutation-lock', '.mutation-lock.db']);
});

test('two changes in one process, as a server makes them, do not overlap', async () => {
  const pluginsDir = await pluginsFolder();
  await withPluginMutationLock(pluginsDir, async () => {
    await expect(command(pluginsDir)).rejects.toThrow('another plugin command is changing');
  });
  expect(await command(pluginsDir)).toBe('ran');
});
