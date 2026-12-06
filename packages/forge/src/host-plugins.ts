/** Where a host process (the CLI or `archon serve`) finds forge plugins and their config. */
import { BUNDLED_IS_BINARY, getPluginsPath } from '@archon/paths';
import { getArchonHome } from '@archon/paths/archon-paths';
import { getSourceGithubForgeEntry } from '@archon/paths/source-tree-paths';
import type { SourcePlugin } from './discovery';
import { type ForgePluginConfig, forgePluginConfigSchema } from './plugin-config';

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
 * Where a host finds forge plugins: the `forge:` block of its Archon config, which
 * `readConfig` returns (the host reads it through the config file schema, from `env`'s
 * Archon home), the plugins directory `archon plugin add` writes under that home, and the
 * source checkout's bundled plugins. Every host lookup goes through here, so a preflight
 * never answers for a different plugin than the one dispatch runs. Pass the trusted env:
 * repo env must not move the plugins directory. `sourcePlugins` replaces its default for
 * tests.
 */
export async function hostForgeDiscovery(
  env: NodeJS.ProcessEnv,
  overrides: {
    readConfig: () => Promise<unknown>;
    sourcePlugins?: readonly SourcePlugin[];
  }
): Promise<HostForgeDiscovery> {
  const parsed = forgePluginConfigSchema.safeParse(await overrides.readConfig());
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map(issue => `${['forge', ...issue.path].join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid forge config: ${issues}`);
  }
  return {
    config: parsed.data,
    env,
    pluginsDir: getPluginsPath(getArchonHome(env)),
    sourcePlugins: overrides.sourcePlugins ?? sourceForgePlugins(),
  };
}
