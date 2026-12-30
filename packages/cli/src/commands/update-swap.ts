/**
 * Replace the running Archon executable with a staged, verified one, keeping the old one at
 * `previous`. The staged file sits in the executable's own directory, so the replacing
 * rename stays on one filesystem.
 *
 * The old binary gets a second name first (a hard link at `previous`), then one rename puts
 * the staged file in place of the executable. A rename replaces the path atomically, so the
 * executable path holds the old or the new binary at every moment, whatever interrupts the
 * swap, and the old binary is never copied. On Windows a running executable cannot be
 * overwritten or deleted, but a name of it can be linked and replaced; the Windows test in
 * update-swap.test.ts replaces it while a process runs from it.
 *
 * On Windows each step waits out a file another program holds for a moment. A rename that
 * stays refused leaves `previous` as a second name of the executable; the next update removes
 * that name, which Windows allows because the executable's own name remains.
 */
import { link, rename, rm } from 'node:fs/promises';
import {
  executableDeadlineMs,
  type HandleRetryClock,
  retryWindowsHandles,
} from '@archon/paths/windows-handles';

export interface SwapFs {
  rm(path: string, options: { force: true }): Promise<void>;
  link(existing: string, name: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

export interface Swap {
  executable: string;
  staged: string;
  previous: string;
}

const nodeFs: SwapFs = { rm, link, rename };

export async function swapExecutable(
  { executable, staged, previous }: Swap,
  fs: SwapFs = nodeFs,
  clock?: HandleRetryClock
): Promise<void> {
  /** Retries one step, never the sequence. `held` names the files the step can find held. */
  const step = async (
    operation: string,
    path: string,
    held: string,
    attempt: () => Promise<void>
  ): Promise<void> => {
    await retryWindowsHandles(operation, path, attempt, {
      deadlineMs: executableDeadlineMs,
      clock,
      onExhausted: error =>
        new Error(
          `${error.message}. After ${executableDeadlineMs / 1000} s another program, such as a virus scanner, probably still holds ${held}. Running the update again is safe`,
          { cause: error }
        ),
    });
  };
  // The previous binary of the update before this one, which an archon started before that
  // update still runs from.
  await step('remove', previous, `${previous}; an archon still running from it also holds it`, () =>
    fs.rm(previous, { force: true })
  );
  await step('link', executable, executable, () => fs.link(executable, previous));
  // Windows does not say which of the two files refused the rename.
  await step('rename', executable, `${executable} or ${staged}`, () =>
    fs.rename(staged, executable)
  );
}
