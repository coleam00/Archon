import type { BindingDefinitionsDeps } from '@archon/core/workflows/definition-source';
import type { ValidationConfig } from '@archon/workflows/validator';
import { markDatabaseRouteLoaded, usesDatabaseStore } from '../routes/route-loader';
import { readInstallUserAiPrefs } from './install-user-ai-prefs';

/** What `validate workflows` reads of the install: it opens no workflow host of its own. */
export interface ValidationInstall {
  userAiPrefs?: ValidationConfig['userAiPrefs'];
  /** The registered project at a path, whose base branch a run reads its pack settings from. */
  projectOf: BindingDefinitionsDeps['projectOf'];
}

export async function readValidationInstall(): Promise<ValidationInstall> {
  return { userAiPrefs: await readInstallUserAiPrefs(), projectOf: installProjectOf };
}

async function installProjectOf(cwd: string): ReturnType<BindingDefinitionsDeps['projectOf']> {
  if (await usesDatabaseStore()) markDatabaseRouteLoaded();
  const { createCliCommandHost } = await import('./command-host');
  const { registeredProjectForPath } = await import(
    '@archon/core/services/codebase-checkout-resolver'
  );
  return await registeredProjectForPath(cwd, (await createCliCommandHost()).records.codebases);
}
