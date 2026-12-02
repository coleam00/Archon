/** Where a host process (the CLI or `archon serve`) finds forge plugins and their config. */
import { readFile } from 'node:fs/promises';
import { BUNDLED_IS_BINARY, getPluginsPath } from '@archon/paths';
import { getArchonConfigPath, getArchonHome } from '@archon/paths/archon-paths';
import { getSourceGithubForgeEntry } from '@archon/paths/source-tree-paths';
import type { SourcePlugin } from './discovery';
import { type ForgePluginConfig, forgePluginConfigSchema } from './plugin-config';

/** The `forge:` block of an Archon config file; empty when the file or the block is absent. */
export async function readForgeConfig(configPath: string): Promise<unknown> {
  let source: string;
  try {
    source = await readFile(configPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const config: unknown = Bun.YAML.parse(source);
  if (config === null) return {};
  if (typeof config !== 'object' || Array.isArray(config))
    throw new Error('Archon config must be an object');
  return 'forge' in config ? config.forge : {};
}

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
 * Where a host finds forge plugins, from `env`'s Archon home: the `forge:` block of its
 * config, the plugins directory `archon plugin add` writes, and the source checkout's
 * bundled plugins. Every host lookup goes through here, so a preflight never answers for a
 * different plugin than the one dispatch runs. Pass the trusted env: repo env must not move
 * the plugins directory. `configPath`, `readConfig` and `sourcePlugins` replace their
 * defaults for `archon forge --config-path` and tests.
 */
export async function hostForgeDiscovery(
  env: NodeJS.ProcessEnv,
  overrides: {
    configPath?: string;
    readConfig?: () => Promise<unknown>;
    sourcePlugins?: readonly SourcePlugin[];
  } = {}
): Promise<HostForgeDiscovery> {
  const archonHome = getArchonHome(env);
  const config = overrides.readConfig
    ? await overrides.readConfig()
    : await readForgeConfig(overrides.configPath ?? getArchonConfigPath(archonHome));
  return {
    config: forgePluginConfigSchema.parse(config),
    env,
    pluginsDir: getPluginsPath(archonHome),
    sourcePlugins: overrides.sourcePlugins ?? sourceForgePlugins(),
  };
}
