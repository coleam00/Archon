import type { Codebase } from '@archon/core';
import { markDatabaseRouteLoaded, usesDatabaseStore } from '../routes/route-loader';

/** The project registered at `cwd`, for a command that opens no workflow host of its own. */
export async function installProjectOf(cwd: string): Promise<Codebase | null> {
  if (await usesDatabaseStore()) markDatabaseRouteLoaded();
  const { createCliCommandHost } = await import('./command-host');
  const { registeredProjectForPath } = await import(
    '@archon/core/services/codebase-checkout-resolver'
  );
  return await registeredProjectForPath(cwd, (await createCliCommandHost()).records.codebases);
}
