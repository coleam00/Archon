import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { BUNDLED_IS_BINARY } from '@archon/paths';
import { archonCliInvocation } from '@archon/paths/cli-command';

function realpathOrUndefined(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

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
  return file === undefined ? undefined : realpathOrUndefined(file);
}

/**
 * A path to the running executable that outlives an upgrade of it. A package manager that
 * keeps each version in its own directory and deletes the old one on upgrade publishes the
 * executable as a link in its prefix's `bin`, which the upgrade repoints: Homebrew's
 * `<prefix>/bin/archon` (and `<prefix>/bin/bun` for a source install) leads to the versioned
 * file the upgrade deletes. So each directory above the executable's own `bin` is checked for
 * `bin/<its name>`, and the outermost one whose realpath is the running executable is taken:
 * outermost, because a link inside the versioned directory goes with it. Nothing is read from
 * PATH, argv0 or the working directory, so how Archon was started does not change the answer.
 * A link to any other file is never taken. With none, a real-file install (the quick
 * installer, Bun's own installer) records execPath, as it always has.
 */
export function stableExecutable(execPath: string = process.execPath): string {
  const running = realpathOrUndefined(execPath);
  if (running === undefined) return execPath;
  const name = basename(running);
  let stable = execPath;
  for (let directory = dirname(dirname(running)); ; directory = dirname(directory)) {
    const candidate = join(directory, 'bin', name);
    if (candidate !== running && realpathOrUndefined(candidate) === running) stable = candidate;
    if (dirname(directory) === directory) return stable;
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
