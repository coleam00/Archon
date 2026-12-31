import { realpathSync } from 'node:fs';
import { BUNDLED_IS_BINARY } from '@archon/paths';
import { archonCliInvocation, stableExecutable } from '@archon/paths/cli-command';

/**
 * Which Archon install an argv runs, apart from the code it holds now: the resolved
 * executable for a binary, or the resolved `cli.ts` of a source checkout, so two checkouts
 * at the same commit are two installations and a link to the binary is the binary.
 * `undefined` when that file does not resolve. `engineFingerprint` names the revision.
 *
 * The entry is the first argument after Bun's own flags: a job an earlier version installed
 * runs `bun cli.ts`, without the `--no-env-file` that `archonCliInvocation` passes, and is
 * still this installation's.
 */
export function installationOf(
  programArguments: readonly string[],
  binary: boolean = BUNDLED_IS_BINARY
): string | undefined {
  const file = binary
    ? programArguments[0]
    : programArguments.slice(1).find(argument => !argument.startsWith('-'));
  if (file === undefined) return undefined;
  try {
    return realpathSync(file);
  } catch {
    return undefined;
  }
}

/**
 * The argv for a job the OS scheduler starts later, after this process exits and after
 * upgrades: `archonCliInvocation` with the executable as `stableExecutable` finds it.
 */
export function scheduledCliProgramArguments(
  execPath: string = process.execPath
): [string, ...string[]] {
  const [, ...rest] = archonCliInvocation();
  return [stableExecutable(execPath), ...rest];
}
