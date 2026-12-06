import { getArchonConfigPath, type ArchonStoreKind } from '@archon/paths';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import type { WorkflowStoreKind } from '@archon/workflows/store';
import { logConfigWarnings, readConfigFileAt, readGlobalConfigKey } from './config-file';
import { isPerUserGitHubEnabled } from '../github-auth/config';
import { loadRunLimit } from './concurrency-config';
import { loadProviderConcurrencyCaps } from './provider-concurrency';

function refuseDatabaseUrl(): void {
  if (process.env.DATABASE_URL)
    throw new FileStoreUnsupportedError(
      'DATABASE_URL with store: files (ambiguous storage selection)'
    );
}
/** The store this install uses, read with the whole config file, which must be valid. */
export async function loadStoreSelection(): Promise<WorkflowStoreKind> {
  const configPath = getArchonConfigPath();
  const read = await readConfigFileAt(configPath, 'global');
  if (read) logConfigWarnings(configPath, 'global', read.warnings);
  const selected = read?.config.store ?? 'database';
  if (selected === 'files') refuseDatabaseUrl();
  return selected;
}

/**
 * The store setting alone, checked by its own schema field, for CLI route preflight. The
 * rest of the file is left to the command: `archon doctor` reports an invalid file and the
 * settings repair commands fix one, so neither may be blocked before it runs.
 */
export async function loadStoreKindSetting(): Promise<WorkflowStoreKind> {
  const selected = (await readGlobalConfigKey(getArchonConfigPath(), 'store')) ?? 'database';
  if (selected === 'files') refuseDatabaseUrl();
  return selected;
}
/** The store a process opens: the file store, or the database `DATABASE_URL` picks. */
export async function loadOpenedStoreKind(): Promise<ArchonStoreKind> {
  if ((await loadStoreSelection()) === 'files') return 'files';
  // Loaded here so a file-store install does not load the database adapters.
  return (await import('../db/connection')).getDatabaseType();
}

export async function assertFileStoreConfiguration(): Promise<void> {
  refuseDatabaseUrl();
  // Per-user GitHub routes a run through the user's stored token and scrubs the bot token.
  // Files store no user tokens, so refuse rather than run with the shared token.
  if (isPerUserGitHubEnabled())
    throw new FileStoreUnsupportedError(
      'per-user GitHub (GITHUB_APP_ID with TOKEN_ENCRYPTION_KEY)'
    );
  if ((await loadProviderConcurrencyCaps()).size)
    throw new FileStoreUnsupportedError('concurrency.providers (provider attempt slots)');
  if ((await loadRunLimit()) !== undefined)
    throw new FileStoreUnsupportedError('concurrency.runs (the install run limit)');
}
