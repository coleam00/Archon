import { rename, rm } from 'node:fs/promises';
import { type HandleRetryClock, retryWindowsHandles } from '@archon/paths/windows-handles';

/**
 * A plugin executable that was just written, or just run by the install probe, can be
 * held by an antivirus scan for longer than the shared default deadline allows.
 */
const deadlineMs = 10_000;

export async function renameUnlocked(
  source: string,
  target: string,
  clock?: HandleRetryClock
): Promise<void> {
  await retryWindowsHandles('rename', source, () => rename(source, target), { deadlineMs, clock });
}

export async function removeUnlocked(path: string, clock?: HandleRetryClock): Promise<void> {
  await retryWindowsHandles('remove', path, () => rm(path, { force: true }), { deadlineMs, clock });
}
