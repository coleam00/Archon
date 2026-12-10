/**
 * Replace the running Archon executable with a staged, verified one, keeping the old one at
 * `previous`. The staged file sits in the executable's own directory, so the final rename
 * stays on one filesystem.
 *
 * POSIX: the old binary is copied aside, then the staged file is renamed over the
 * executable. A rename replaces the path atomically, so the executable path holds the old or
 * the new binary at every moment, whatever interrupts the swap.
 *
 * Windows: a running executable cannot be overwritten, only renamed. The old binary is
 * renamed aside first, then the staged file takes its name; an error on that second rename
 * renames the old one back. One window stays open: a process killed between the two renames
 * leaves the old binary at `previous` and nothing at the executable path. Moving `previous`
 * back restores it; the updating guide says so.
 */
import { copyFile, rename, rm } from 'node:fs/promises';

export interface SwapFs {
  rm(path: string, options: { force: true }): Promise<void>;
  copyFile(from: string, to: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

export interface Swap {
  executable: string;
  staged: string;
  previous: string;
  platform: NodeJS.Platform;
}

const nodeFs: SwapFs = { rm, copyFile, rename };

export async function swapExecutable(
  { executable, staged, previous, platform }: Swap,
  fs: SwapFs = nodeFs
): Promise<void> {
  // The previous binary of the update before this one; it is not running.
  await fs.rm(previous, { force: true });
  if (platform !== 'win32') {
    // copyFile keeps the mode, so the kept binary still runs.
    await fs.copyFile(executable, previous);
    await fs.rename(staged, executable);
    return;
  }
  await fs.rename(executable, previous);
  try {
    await fs.rename(staged, executable);
  } catch (error) {
    await fs.rename(previous, executable);
    throw error;
  }
}
