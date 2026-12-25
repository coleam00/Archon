import { rename, rm } from 'node:fs/promises';
import { type HandleRetryClock, retryWindowsHandles } from '@archon/paths/windows-handles';

/**
 * A plugin executable that was just written, or just run by the install probe, can be
 * held by an antivirus scan for longer than the shared default deadline allows.
 */
const deadlineMs = 10_000;

/** Windows may report a held file as "permission denied", which sends the reader to fix rights. */
const onExhausted = (error: Error): Error =>
  new Error(
    `${error.message}. The file stayed unavailable for ${deadlineMs / 1000} s; another process probably holds it. Close whatever uses it and retry.`,
    { cause: error }
  );

export async function renameUnlocked(
  source: string,
  target: string,
  clock?: HandleRetryClock
): Promise<void> {
  await retryWindowsHandles('rename', source, () => rename(source, target), {
    deadlineMs,
    onExhausted,
    clock,
  });
}

export async function removeUnlocked(path: string, clock?: HandleRetryClock): Promise<void> {
  await retryWindowsHandles('remove', path, () => rm(path, { force: true }), {
    deadlineMs,
    onExhausted,
    clock,
  });
}
