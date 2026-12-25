import type { RemoteAliases } from './project-registration-identity';
import { ProjectRegistrationError } from './registration-remote';

/** Throws when it cannot say whether `remote` is on an alias; see {@link installRemoteAliases}. */
export type RemoteAliasSource = (remote: string | null) => Promise<RemoteAliases>;

let source: RemoteAliasSource | undefined;

/**
 * Says where this install's remote aliases come from: the forge plugins, which core does not
 * import. Hosts call this at start. It reads nothing; each lookup asks `read`, which the host
 * caches.
 */
export function setRemoteAliasSource(read: RemoteAliasSource): void {
  source = read;
}

/**
 * The aliases the install's forge plugins declare, by which core compares remotes with
 * `remote`, or null when no one remote is looked for. None when the host has no forge plugins
 * to ask. Refused when the plugins cannot be discovered, or when one did not answer and no
 * other serves the host of `remote`: going on without its aliases could register one
 * repository as two projects.
 *
 * Call it before a transaction or a store lock and pass the value down: a read can start
 * plugin processes.
 */
export async function installRemoteAliases(remote: string | null): Promise<RemoteAliases> {
  if (!source) return {};
  try {
    return await source(remote);
  } catch (error) {
    throw new ProjectRegistrationError(
      'Archon cannot tell which project a remote belongs to, because the forge plugins could not ' +
        `be read: ${error instanceof Error ? error.message : String(error)}. ` +
        'Run the named plugin with the argument `metadata` to see why it fails, or reinstall it. ' +
        '`archon doctor` checks the `forge:` block of the Archon config. Then retry.',
      {
        cause: error,
        // The discovery error can name a plugin's path.
        publicMessage:
          'Archon cannot tell which project this repository belongs to, because its forge plugins could not be read.',
      }
    );
  }
}

/** Test reset: returns to no source. */
export function clearRemoteAliasSource(): void {
  source = undefined;
}
