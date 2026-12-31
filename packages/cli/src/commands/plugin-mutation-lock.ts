/**
 * The one lock on the plugins folder. It has two parts, because neither is enough alone:
 *
 * - An exclusive SQLite transaction on `.mutation-lock.db`, which the operating system drops when
 *   its process ends, however it ends. Getting it through a file this process can write proves
 *   that no other process on this kernel holds the lock, also where a pid or hostname says nothing:
 *   after a container was recreated, or when a new process has the old one's pid. On a file it
 *   cannot write, SQLite grants the same transaction with a lock that others share, so that is
 *   refused.
 * - The record `.mutation-lock`, which names the machine. A folder shared with another kernel may
 *   not carry the SQLite lock across, so a record from there is refused. An older Archon creates a
 *   directory of this name, so old and new versions refuse each other too.
 *
 * Age never frees the lock: a slow download still owns it.
 */
import { Database } from 'bun:sqlite';
import { access, constants, mkdir, readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { isSqliteBusy } from '@archon/core/db/adapters/sqlite-busy';
import { pathExists } from '@archon/core/plugins/common';
import { publishOnce } from '@archon/paths/publish-once';
import { clearMutationWork, mutationWorkPath, settleInterruptedChange } from './publish-plugin';
import { removeUnlocked } from './unlocked-file';

const ownerSchema = z.object({
  platform: z.string(),
  host: z.string(),
  /** Linux's boot id, the same in every container on one kernel. */
  kernel: z.string().optional(),
  pid: z.number(),
});
type LockOwner = z.infer<typeof ownerSchema>;

/**
 * Runs `mutate` as the only plugin command on `pluginsDir`, after undoing a change that an earlier
 * one left unfinished. Refuses at once when another command holds the lock or may hold it.
 */
export async function withPluginMutationLock<T>(
  pluginsDir: string,
  mutate: () => Promise<T>
): Promise<T> {
  await mkdir(pluginsDir, { recursive: true });
  // Never written to and never deleted: two processes could then lock two different files.
  const lockFile = join(pluginsDir, '.mutation-lock.db');
  await assertUsable(pluginsDir, lockFile);
  const lock = new Database(lockFile);
  try {
    takeSqliteLock(lock, pluginsDir);
    const record = join(pluginsDir, '.mutation-lock');
    await claimRecord(record);
    try {
      await settleInterruptedChange(pluginsDir);
      await clearMutationWork(pluginsDir);
      await mkdir(mutationWorkPath(pluginsDir), { recursive: true });
      return await mutate();
    } finally {
      await clearMutationWork(pluginsDir);
      await removeUnlocked(record);
    }
  } finally {
    lock.close();
  }
}

/**
 * Refuses a lock this user cannot take, before SQLite opens it: SQLite would share the lock on a
 * file it cannot write, and its other errors name neither the path nor the repair.
 */
async function assertUsable(pluginsDir: string, lockFile: string): Promise<void> {
  try {
    await access(pluginsDir, constants.W_OK | constants.X_OK);
    if (await pathExists(lockFile)) await access(lockFile, constants.R_OK | constants.W_OK);
  } catch (error) {
    throw new Error(
      `Cannot lock the plugins folder: ${(error as Error).message}. ${pluginsDir} and everything in it must belong to the user that runs plugin commands; a command run as another user, such as root, probably created some of it. Change the owner of the whole folder, then retry. In the Archon container, a restart does this too. Do not delete ${lockFile}: a running command may hold it.`,
      { cause: error }
    );
  }
}

function takeSqliteLock(lock: Database, pluginsDir: string): void {
  try {
    lock.run('PRAGMA busy_timeout = 0');
    lock.run('BEGIN EXCLUSIVE');
  } catch (error) {
    if (!isSqliteBusy(error)) throw error;
    throw new Error(
      `Plugin mutation locked: another plugin command is changing ${pluginsDir}. Retry when it finishes.`,
      { cause: error }
    );
  }
}

/**
 * Call only while holding the SQLite lock on a writable file: that is what proves this machine's old
 * owner gone.
 */
async function claimRecord(record: string): Promise<void> {
  const self: LockOwner = {
    platform: process.platform,
    host: hostname(),
    kernel: await kernelId(),
    pid: process.pid,
  };
  while (publishOnce(record, `${JSON.stringify(self)}\n`) === 'exists') {
    const found = await readOwner(record);
    if (found === 'released') continue;
    if (found === 'unknown' || !isSameMachine(found, self)) {
      const by =
        found === 'unknown'
          ? 'an owner it does not name'
          : `process ${found.pid} on ${found.host} (${found.platform})`;
      throw new Error(
        `Plugin mutation locked at ${record} by ${by}, and this command cannot tell whether that owner is still running. Retry after the other plugin command finishes. If it was interrupted, remove ${record} only after confirming that no plugin command is running.`
      );
    }
    await removeUnlocked(record);
  }
}

function isSameMachine(owner: LockOwner, self: LockOwner): boolean {
  return (
    owner.platform === self.platform &&
    (owner.host === self.host || (owner.kernel !== undefined && owner.kernel === self.kernel))
  );
}

async function readOwner(record: string): Promise<LockOwner | 'released' | 'unknown'> {
  let contents: string;
  try {
    contents = await readFile(record, 'utf8');
  } catch (error) {
    // Anything else, such as an older Archon's directory, is there but names nobody.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'released' : 'unknown';
  }
  try {
    return ownerSchema.parse(JSON.parse(contents));
  } catch {
    return 'unknown';
  }
}

async function kernelId(): Promise<string | undefined> {
  if (process.platform !== 'linux') return undefined;
  try {
    return (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  } catch {
    // Some sandboxes hide it. The hostname alone then decides, as on other platforms.
    return undefined;
  }
}
