import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import { resolveCliUserId } from './cli-user';

/**
 * The Archon user this CLI identity acts as: what `archon trigger whoami` prints and what
 * `archon pack bindings` writes as `runAsUserId` when `--run-as` is omitted. The user is
 * created on first use, as any CLI identity is.
 */
export async function cliRunAsUser(
  users: WorkflowHost['records']['users']
): Promise<{ runAsUserId: string; cliIdentity: string }> {
  const cliId = resolveCliUserId();
  if (!cliId)
    throw new Error('Could not determine your CLI identity. Set ARCHON_USER_ID or $USER.');
  const user = await users.findOrCreateUserByPlatformIdentity('cli', cliId, cliId);
  if (!user) throw new FileStoreUnsupportedError('trigger identities');
  return { runAsUserId: user.id, cliIdentity: cliId };
}
