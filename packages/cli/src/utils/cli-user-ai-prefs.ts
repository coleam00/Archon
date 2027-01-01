import type { CliReaders } from './command-host';
import type { UserAiPrefsError, UserAiPrefsLayer } from '@archon/workflows/base-ai-profile';
import { readActorAiPrefs } from '@archon/core/operations/execution-user-ai-prefs';

/**
 * The acting CLI user's stored AI preferences, for a command that starts no run. None with
 * the file store or without a CLI identity.
 */
export async function readCliUserAiPrefs(
  host: CliReaders
): Promise<UserAiPrefsLayer | UserAiPrefsError> {
  return readActorAiPrefs(
    { getUserAiPrefs: host.deps.getUserAiPrefs, users: host.records.users },
    { kind: 'operator' }
  );
}
