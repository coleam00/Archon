/** Where a host process (the CLI or `archon serve`) finds forge plugins and their config. */
import { BUNDLED_IS_BINARY, getPluginsPath } from '@archon/paths';
import { getArchonConfigPath, getArchonHome } from '@archon/paths/archon-paths';
import { getSourceGithubForgeEntry } from '@archon/paths/source-tree-paths';
import type { GitHubAppForHost } from './credentials';
import type { SourcePlugin } from './discovery';
import { type ForgePluginConfig, parseForgePluginConfig } from './plugin-config';

export { ForgeConfigError } from './plugin-config';

/**
 * Release binaries carry no forge plugin and load only installed executables. Source
 * checkouts and Docker run the GitHub plugin from this checkout, as they run the
 * maintained providers, so the plugin is never older than the host that calls it.
 */
export function sourceForgePlugins(isBinary: boolean = BUNDLED_IS_BINARY): SourcePlugin[] {
  if (isBinary) return [];
  return [
    {
      name: 'github',
      command: process.execPath,
      args: ['--no-env-file', getSourceGithubForgeEntry()],
    },
  ];
}

/** What `discoverPlugins`, `checkForgeAccess` and `dispatchForge` need to find a host's forge plugins. */
export interface HostForgeDiscovery {
  config: ForgePluginConfig;
  env: NodeJS.ProcessEnv;
  pluginsDir: string;
  sourcePlugins: readonly SourcePlugin[];
}

/**
 * Where a host finds forge plugins, all from `env`'s Archon home: the `forge:` block of its
 * config, which `readConfig` reads from the path given (the host reads it through the config
 * file schema), the plugins directory `archon plugin add` writes, and the source checkout's
 * bundled plugins. Every host lookup goes through here, so a preflight never answers for a
 * different plugin than the one dispatch runs. Pass the trusted env: repo env must not move
 * the plugins directory. `configPath` replaces the config path for `archon forge
 * --config-path`; `sourcePlugins` replaces its default for tests.
 */
export async function hostForgeDiscovery(
  env: NodeJS.ProcessEnv,
  overrides: {
    readConfig: (configPath: string) => Promise<unknown>;
    configPath?: string;
    sourcePlugins?: readonly SourcePlugin[];
  }
): Promise<HostForgeDiscovery> {
  const archonHome = getArchonHome(env);
  const configPath = overrides.configPath ?? getArchonConfigPath(archonHome);
  return {
    config: parseForgePluginConfig(await overrides.readConfig(configPath), configPath),
    env,
    pluginsDir: getPluginsPath(archonHome),
    sourcePlugins: overrides.sourcePlugins ?? sourceForgePlugins(),
  };
}

/**
 * `start`, run on first use and shared by every caller while it is in flight. A success is
 * kept, so discovery is not repeated per call, and a later config change then needs a
 * restart. A failure, or a success that `keep` refuses, is dropped once it settles: the next
 * use runs `start` again, so a fixed config is picked up without a restart.
 */
export function discoveryOnce<T>(
  start: () => Promise<T>,
  keep: (found: T) => boolean = () => true
): () => Promise<T> {
  let held: Promise<T> | null = null;
  const drop = (settled: Promise<T>): void => {
    if (held === settled) held = null;
  };
  return () => {
    if (held !== null) return held;
    const started = start();
    held = started;
    started.then(
      found => {
        if (!keep(found)) drop(started);
      },
      () => {
        drop(started);
      }
    );
    return started;
  };
}

/** What a dispatch or access check needs from a host: its discovery and the env credentials come from. */
export type HostForgeOptions = HostForgeDiscovery & HostForgeCredentials;

/** What a host's forge calls take their credential from. */
interface HostForgeCredentials {
  credentialEnv: NodeJS.ProcessEnv;
  /** The install's GitHub App, used where the machine has no login (see `dispatchForge`). */
  githubApp: GitHubAppForHost | undefined;
}

/**
 * A long-lived host's forge config, for a reader that keeps running while the operator edits
 * it. `use(target, read)` runs one whole read about `target`, such as the forge host or remote
 * it asks about, on one config: the one read on first use, shared and kept (`discoveryOnce`).
 * The read worked only when it returns `ok: true`. A read that throws or returns `ok: false`
 * marks its target: that target's next read uses a freshly read config, and that config
 * replaces the kept one only when that whole read works. Other targets keep using the kept
 * config, so a repair the operator makes for one target is picked up without a restart, and
 * a file that is mid-edit or broken does not reach the targets that work.
 */
export function keptForgeConfig(
  env: NodeJS.ProcessEnv,
  options: {
    readConfig: (configPath: string) => Promise<unknown>;
  } & HostForgeCredentials
): <R extends { ok: boolean }>(
  target: string,
  read: (options: HostForgeOptions) => Promise<R>
) => Promise<R> {
  const readFresh = async (): Promise<HostForgeOptions> => ({
    ...(await hostForgeDiscovery(env, { readConfig: options.readConfig })),
    credentialEnv: options.credentialEnv,
    githubApp: options.githubApp,
  });
  let kept = discoveryOnce(readFresh);
  const refused = new Set<string>();
  return async <R extends { ok: boolean }>(
    target: string,
    read: (options: HostForgeOptions) => Promise<R>
  ): Promise<R> => {
    const fresh = refused.has(target);
    let config: HostForgeOptions;
    let result: R;
    try {
      config = fresh ? await readFresh() : await kept();
      result = await read(config);
    } catch (err) {
      refused.add(target);
      throw err;
    }
    if (!result.ok) refused.add(target);
    else if (fresh) {
      refused.delete(target);
      kept = () => Promise.resolve(config);
    }
    return result;
  };
}
