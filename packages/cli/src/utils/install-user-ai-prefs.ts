import type { UserAiPrefsError, UserAiPrefsLayer } from '@archon/workflows/base-ai-profile';
import { markDatabaseRouteLoaded, usesDatabaseStore } from '../routes/route-loader';

/**
 * The CLI user's stored AI preferences, for a command that opens no workflow host of its
 * own. None with the file store, which keeps no preferences.
 */
export async function readInstallUserAiPrefs(): Promise<UserAiPrefsLayer | UserAiPrefsError> {
  if (!(await usesDatabaseStore())) return {};
  markDatabaseRouteLoaded();
  const { createCliCommandHost } = await import('./command-host');
  const { readCliUserAiPrefs } = await import('./cli-user-ai-prefs');
  return await readCliUserAiPrefs(await createCliCommandHost());
}
