import { loadArchonEnv, loadSourceCheckoutEnv } from '@archon/paths/env-loader';

/**
 * The server's env: a source server first fills development settings from its Archon
 * checkout, which cannot supply an install-only key such as ARCHON_HOME or a GitHub App
 * key; then the install env and repo scope load as they do for the CLI.
 */
export function loadServerEnv(sourceCheckoutDir: string | undefined, cwd = process.cwd()): void {
  if (sourceCheckoutDir) loadSourceCheckoutEnv(sourceCheckoutDir);
  loadArchonEnv(cwd);
}
