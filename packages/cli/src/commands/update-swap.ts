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
 */
import { link, rename, rm } from 'node:fs/promises';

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
  fs: SwapFs = nodeFs
): Promise<void> {
  // The previous binary of the update before this one.
  await fs.rm(previous, { force: true });
  await fs.link(executable, previous);
  await fs.rename(staged, executable);
}
