/**
 * How this Archon was installed: the one decider every reader asks (`archon update`,
 * `archon doctor`, telemetry's install channel), so no reader infers it on its own.
 */
import { BUNDLED_IS_BINARY } from './bundled-build';

/**
 * - `source`: a checkout run by Bun.
 * - `homebrew`: a compiled binary Homebrew's `archon` formula installed.
 * - `quick-installer`: any other compiled binary (the install script or a downloaded release).
 * - `docker`: Archon's image, which runs the source tree. The image's Dockerfile sets
 *   `ARCHON_INSTALL_KIND=docker`. Not `ARCHON_DOCKER`: that one also chooses the home
 *   (`/.archon`), so the image cannot set it without moving the data of a `docker run`
 *   deployment that mounts its home elsewhere.
 */
export type InstallKind = 'source' | 'homebrew' | 'quick-installer' | 'docker';

export interface InstallKindInput {
  env: NodeJS.ProcessEnv;
  /** The running executable. Bun resolves it through symlinks, so a Homebrew binary is its Cellar path. */
  execPath: string;
  isBinary: boolean;
}

/**
 * A compiled build wins over Docker, as a binary can also run in a container. Homebrew is
 * told apart by its own layout: the formula's binary lives at
 * `<prefix>/Cellar/archon/<version>/bin/archon`.
 */
export function resolveInstallKind(
  input: InstallKindInput = {
    env: process.env,
    execPath: process.execPath,
    isBinary: BUNDLED_IS_BINARY,
  }
): InstallKind {
  if (input.isBinary) return inHomebrewCellar(input.execPath) ? 'homebrew' : 'quick-installer';
  return input.env.ARCHON_INSTALL_KIND === 'docker' ? 'docker' : 'source';
}

function inHomebrewCellar(execPath: string): boolean {
  const segments = execPath.split(/[\\/]/);
  return segments.some(
    (segment, index) =>
      segment === 'Cellar' &&
      segments[index + 1] === 'archon' &&
      Boolean(segments[index + 2]) &&
      segments[index + 3] === 'bin'
  );
}
