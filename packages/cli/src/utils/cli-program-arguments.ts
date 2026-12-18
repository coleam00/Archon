import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { BUNDLED_IS_BINARY } from '@archon/paths';

/** The argv that runs this Archon now: the executable that is running, by its resolved path. */
export function cliProgramArguments(): [string, ...string[]] {
  return BUNDLED_IS_BINARY ? [process.execPath] : [process.execPath, resolve(process.argv[1])];
}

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
 */
export function installationOf(
  programArguments: readonly string[],
  binary: boolean = BUNDLED_IS_BINARY
): string | undefined {
  const file = programArguments[binary ? 0 : 1];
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
 * upgrades: `cliProgramArguments` with the executable as `stableExecutable` finds it.
 */
export function scheduledCliProgramArguments(
  execPath: string = process.execPath
): [string, ...string[]] {
  const [, ...rest] = cliProgramArguments();
  return [stableExecutable(execPath), ...rest];
}
