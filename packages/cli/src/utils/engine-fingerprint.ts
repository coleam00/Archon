import { statSync } from 'node:fs';
import { BUNDLED_IS_BINARY } from '@archon/paths';
import { readSourceCommit } from '@archon/paths/source-commit';

/**
 * Names the revision of the Archon engine installed right now; `installationOf` names which
 * install it is. A resident process keeps the engine it loaded at start, so comparing this
 * with its start value tells it the install moved on. A compiled binary is named by its file identity: an
 * upgrade replaces or rewrites the file, while `BUNDLED_GIT_COMMIT` is a
 * compile-time constant that never changes in a running process. A source
 * install is named by the commit of the checkout this file sits in.
 * Undefined when neither can be read.
 *
 * `executable` is the binary to name, the running one by default. Its file is read through
 * any link, so a Homebrew `<prefix>/bin/archon` is named by the versioned file it leads to now:
 * after an upgrade, the file a process started from that link loads. `binary` is this build's
 * kind, as `installationOf` takes it.
 */
export function engineFingerprint(
  executable: string = process.execPath,
  binary: boolean = BUNDLED_IS_BINARY
): string | undefined {
  if (!binary) return readSourceCommit(import.meta.dir);
  try {
    const file = statSync(executable);
    return `${file.dev}:${file.ino}:${file.size}:${file.mtimeMs}`;
  } catch {
    return undefined;
  }
}

// The engine this process loaded, recorded once at start; null until recorded.
let loadedEngine: string | undefined | null = null;

/**
 * Record the engine this process loaded. Called when a CLI workflow host is built, before
 * any run executes, so a run that ends after an update compares against the code it runs.
 */
export function recordLoadedEngine(): void {
  if (loadedEngine === null) loadedEngine = engineFingerprint();
}

/**
 * Whether the installed engine is no longer the one this process loaded. False when the
 * loaded engine could not be named: the process cannot tell, so it acts as before. A
 * binary deleted by its upgrade (Homebrew removes the old version) names no engine now,
 * which counts as changed.
 */
export function engineChangedSinceLoad(): boolean {
  return (
    loadedEngine !== null && loadedEngine !== undefined && engineFingerprint() !== loadedEngine
  );
}
