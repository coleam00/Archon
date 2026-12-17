import type { IWorkflowHostStore } from '@archon/core/workflows/host-store';
import { UserLookupFailedError } from '@archon/core/operations/run-authorization';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import { requireCliUser } from './cli-user';

/**
 * The Archon user this CLI identity acts as: what `archon trigger whoami` prints and what
 * `archon pack bindings` writes as `runAsUserId` when `--run-as` is omitted. The user is
 * created on first use, as any CLI identity is. A lookup that fails is reported as
 * `UserLookupFailedError`, never with the store's own text, which may quote its records.
 */
export async function cliRunAsUser(
  users: Pick<IWorkflowHostStore['users'], 'findOrCreateUserByPlatformIdentity'>
): Promise<{ runAsUserId: string; cliIdentity: string }> {
  const { cliId, user } = await requireCliUser(id =>
    users.findOrCreateUserByPlatformIdentity('cli', id, id).catch((error: unknown) => {
      throw new UserLookupFailedError(error as Error);
    })
  );
  if (!user) throw new FileStoreUnsupportedError('trigger identities');
  return { runAsUserId: user.id, cliIdentity: cliId };
}
