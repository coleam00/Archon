import { BUNDLED_IS_BINARY, getPluginsPath, shutdownTelemetry } from '@archon/paths';
import { tellOperator } from '@archon/paths/operator-warning';
import type { RemoteAliasSource } from '@archon/core/services/remote-aliases';
import { exitWithDrain } from '../utils/exit-with-drain';
import { recordLoadedPlugins } from '../utils/loaded-plugins';
import { getLog } from './context';

let providersRegistered = false;
let fatalErrorHandlersInstalled = false;
let databaseRouteLoaded = false;

function installFatalErrorHandlers(): void {
  const exitForUnhandledError = (
    reason: unknown,
    event: 'unhandled_rejection' | 'uncaught_exception',
    origin?: NodeJS.UncaughtExceptionOrigin
  ): void => {
    getLog().fatal({ err: reason, origin }, `${event}.fatal`);
    // No command reports this one, and the process is about to exit.
    console.error(`Error: ${reason instanceof Error ? reason.message : String(reason)}`);
    void shutdownTelemetry()
      .catch((error: unknown) => {
        getLog().error({ err: error }, 'telemetry_shutdown_failed');
      })
      .then(() => exitWithDrain(1));
  };

  process.on('unhandledRejection', reason => {
    exitForUnhandledError(reason, 'unhandled_rejection');
  });
  process.on('uncaughtException', (error, origin) => {
    exitForUnhandledError(error, 'uncaught_exception', origin);
  });
}

export async function registerProviders(): Promise<void> {
  if (providersRegistered) return;
  const { registerHostProviders } = await import('@archon/core/providers/register-host-providers');
  if (BUNDLED_IS_BINARY && !fatalErrorHandlersInstalled) {
    fatalErrorHandlersInstalled = true;
    installFatalErrorHandlers();
  }
  // Before the read, so a plugin installed while it runs counts as a change since.
  recordLoadedPlugins();
  await registerHostProviders();
  providersRegistered = true;
}

/**
 * Whether this install uses the database store. Reads only the `store` setting: the rest of
 * the config file is the command's to load, so `archon doctor` and the settings repair
 * commands still run on a file with an invalid setting elsewhere.
 */
export async function usesDatabaseStore(): Promise<boolean> {
  const { loadStoreKindSetting } = await import('@archon/core/config/store-selection');
  return (await loadStoreKindSetting()) === 'database';
}

/** Records that this invocation opened the database, so `closeDb` closes it. */
export function markDatabaseRouteLoaded(): void {
  databaseRouteLoaded = true;
}

export async function loadRoute<T>(
  loader: () => Promise<T>,
  options: { providers?: false; database?: boolean } = {}
): Promise<T> {
  const [
    { setPlatformPolicies },
    { defaultPlatformPolicies },
    { loadChatPlugins, platformPolicies },
    { setRemoteAliasSource },
  ] = await Promise.all([
    import('@archon/core/platforms/registry'),
    import('@archon/adapters/platform-policies'),
    import('@archon/core/platforms/chat-plugins'),
    import('@archon/core/services/remote-aliases'),
  ]);
  setPlatformPolicies(
    platformPolicies(defaultPlatformPolicies, await loadChatPlugins(getPluginsPath()))
  );
  // Discovered on first use, so a command that compares no remote starts no plugin.
  let readAliases: RemoteAliasSource | undefined;
  setRemoteAliasSource(async remote => {
    const { forgePluginsOnce, pluginRemoteAliases } = await import('@archon/adapters/forge-host');
    readAliases ??= pluginRemoteAliases(forgePluginsOnce(process.env));
    return readAliases(remote);
  });
  if (options.providers !== false) await registerProviders();
  if (options.database) {
    if (!(await usesDatabaseStore())) {
      const { FileStoreUnsupportedError: fileStoreUnsupportedError } = await import(
        '@archon/workflows/file-store'
      );
      throw new fileStoreUnsupportedError('this SQL-only CLI command');
    }
    databaseRouteLoaded = true;
  }
  return loader();
}

/**
 * Safely close the database connection
 */
export async function closeDb(): Promise<void> {
  if (!databaseRouteLoaded) return;
  try {
    const { closeDatabase } = await import('@archon/core/db/connection');
    await closeDatabase();
  } catch (error) {
    const err = error as Error;
    // Log with details but don't throw - we want the original error to be visible
    getLog().warn({ err }, 'db_close_failed');
    tellOperator(`The database did not close cleanly: ${err.message}`);
  }
}
