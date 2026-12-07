import type { WorkflowHost } from '@archon/core/workflows/host-store';
import {
  readUserAiPrefs,
  type UserAiPrefsError,
  type UserAiPrefsLayer,
} from '@archon/workflows/base-ai-profile';
import { resolveCliUserId } from './cli-user';

/**
 * The acting CLI user's stored AI preferences, for a command that starts no run. None with
 * the file store or without a CLI identity.
 */
export async function readCliUserAiPrefs(
  host: WorkflowHost
): Promise<UserAiPrefsLayer | UserAiPrefsError> {
  const cliId = resolveCliUserId();
  const { getUserAiPrefs } = host.deps;
  if (!cliId || !getUserAiPrefs) return {};
  return readUserAiPrefs(async () => {
    const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', cliId, cliId);
    return user ? await getUserAiPrefs(user.id) : {};
  });
}
