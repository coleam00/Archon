import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { UserAiPrefsError, UserAiPrefsLayer } from '@archon/workflows/base-ai-profile';
import { loadUserAiPrefs } from '@archon/workflows/run-preflight';
import { resolveCliUserRecord } from './cli-user';

/**
 * The acting CLI user's stored AI preferences, for a command that starts no run. None with
 * the file store or without a CLI identity.
 */
export async function readCliUserAiPrefs(
  host: WorkflowHost
): Promise<UserAiPrefsLayer | UserAiPrefsError> {
  if (!host.deps.getUserAiPrefs) return {};
  const { cliUserId, cliUserLookupError } = await resolveCliUserRecord(host);
  return loadUserAiPrefs(host.deps, cliUserId, cliUserLookupError);
}
