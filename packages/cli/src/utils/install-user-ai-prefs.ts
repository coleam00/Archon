import type { UserAiPrefsError, UserAiPrefsLayer } from '@archon/workflows/base-ai-profile';
import { markDatabaseRouteLoaded, usesDatabaseStore } from '../routes/route-loader';

/**
 * The CLI user's stored AI preferences, for a command that opens no workflow host of its
 * own. None with the file store, which keeps no preferences.
 */
export async function readInstallUserAiPrefs(): Promise<UserAiPrefsLayer | UserAiPrefsError> {
  if (!(await usesDatabaseStore())) return {};
  markDatabaseRouteLoaded();
  const { createCliWorkflowHost } = await import('./workflow-host');
  const { readCliUserAiPrefs } = await import('./cli-user-ai-prefs');
  return await readCliUserAiPrefs(await createCliWorkflowHost());
}
