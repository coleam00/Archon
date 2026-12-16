import type { IWorkflowHostStore } from '@archon/core/workflows/host-store';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import { requireCliUser } from './cli-user';

/**
 * The Archon user this CLI identity acts as: what `archon trigger whoami` prints and what
 * `archon pack bindings` writes as `runAsUserId` when `--run-as` is omitted. The user is
 * created on first use, as any CLI identity is.
 */
export async function cliRunAsUser(
  users: Pick<IWorkflowHostStore['users'], 'findOrCreateUserByPlatformIdentity'>
): Promise<{ runAsUserId: string; cliIdentity: string }> {
  const { cliId, user } = await requireCliUser(id =>
    users.findOrCreateUserByPlatformIdentity('cli', id, id)
  );
  if (!user) throw new FileStoreUnsupportedError('trigger identities');
  return { runAsUserId: user.id, cliIdentity: cliId };
}
