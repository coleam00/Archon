import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { UserAiPrefsError, UserAiPrefsLayer } from '@archon/workflows/base-ai-profile';
import { readActorAiPrefs } from '@archon/core/operations/execution-user-ai-prefs';
import { resolveCliUser } from './cli-user';

/**
 * The acting CLI user's stored AI preferences, for a command that starts no run. None with
 * the file store or without a CLI identity.
 */
export async function readCliUserAiPrefs(
  host: WorkflowHost
): Promise<UserAiPrefsLayer | UserAiPrefsError> {
  if (!host.deps.getUserAiPrefs) return {};
  return readActorAiPrefs(host.deps, await resolveCliUser(host));
}
