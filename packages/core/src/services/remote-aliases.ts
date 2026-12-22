import type { RemoteAliases } from './project-registration-identity';
import { ProjectRegistrationError } from './registration-remote';

type RemoteAliasSource = () => Promise<RemoteAliases>;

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
 * The aliases the install's forge plugins declare, by which core compares remotes. None when
 * the host has no forge plugins to ask. Plugins that cannot be read refuse the comparison:
 * going on without their aliases would register one repository as two projects.
 *
 * Call it before a transaction or a store lock and pass the value down: a read can start
 * plugin processes.
 */
export async function installRemoteAliases(): Promise<RemoteAliases> {
  if (!source) return {};
  try {
    return await source();
  } catch (error) {
    throw new ProjectRegistrationError(
      'Archon cannot tell which project a remote belongs to, because the forge plugins could not ' +
        `be read: ${error instanceof Error ? error.message : String(error)}. ` +
        'Repair them (`archon doctor` checks them), then retry.',
      { cause: error }
    );
  }
}

/** Test reset: returns to no source. */
export function clearRemoteAliasSource(): void {
  source = undefined;
}
