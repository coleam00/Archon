import { rename, rm } from 'node:fs/promises';
import {
  executableDeadlineMs,
  type HandleRetryClock,
  retryWindowsHandles,
} from '@archon/paths/windows-handles';

/** Windows may report a held file as "permission denied", which sends the reader to fix rights. */
const onExhausted = (error: Error): Error =>
  new Error(
    `${error.message}. The file stayed unavailable for ${executableDeadlineMs / 1000} s; another process probably holds it. Close whatever uses it and retry.`,
    { cause: error }
  );

export async function renameUnlocked(
  source: string,
  target: string,
  clock?: HandleRetryClock
): Promise<void> {
  await retryWindowsHandles('rename', source, () => rename(source, target), {
    deadlineMs: executableDeadlineMs,
    onExhausted,
    clock,
  });
}

/** Removes a file or a whole folder; a missing one is no error. */
export async function removeUnlocked(path: string, clock?: HandleRetryClock): Promise<void> {
  await retryWindowsHandles('remove', path, () => rm(path, { recursive: true, force: true }), {
    deadlineMs: executableDeadlineMs,
    onExhausted,
    clock,
  });
}
