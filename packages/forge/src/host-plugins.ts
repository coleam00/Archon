/** Where a host process (the CLI or `archon serve`) finds forge plugins and their config. */
import { BUNDLED_IS_BINARY, getPluginsPath } from '@archon/paths';
import { getArchonConfigPath, getArchonHome } from '@archon/paths/archon-paths';
import { getSourceGithubForgeEntry } from '@archon/paths/source-tree-paths';
import type { z } from 'zod';
import type { SourcePlugin } from './discovery';
import { type ForgePluginConfig, forgePluginConfigSchema } from './plugin-config';
import { remoteWithoutCredentials } from './remote-url';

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
 * The `forge:` block of an Archon config file does not match `forgePluginConfigSchema`. The
 * message names the file and each refused key path with what was expected, never the value.
 */
export class ForgeConfigError extends Error {
  constructor(configPath: string, issues: readonly z.core.$ZodIssue[]) {
    const detail = leafIssues(issues)
      .map(issue => `${['forge', ...issue.path.map(shownKey)].join('.')}: ${issue.message}`)
      .join('; ');
    super(`Invalid forge config in '${configPath}': ${detail}`);
    this.name = 'ForgeConfigError';
  }
}

/** A clone URL pasted as a host key can carry a token, which no message may repeat. */
function shownKey(key: PropertyKey): string {
  return remoteWithoutCredentials(String(key).trim());
}

/**
 * A union failure resolved to the alternative that applies to the value, so a wrong field
 * inside a host's plugin map is named by its own path, not by the host. An alternative whose
 * only issue is a wrong type at its root does not apply; when none or several apply, the one
 * with the fewest issues is reported.
 */
function leafIssues(issues: readonly z.core.$ZodIssue[]): z.core.$ZodIssue[] {
  return issues.flatMap(issue => {
    if (issue.code !== 'invalid_union' || issue.errors.length === 0) return [issue];
    const applicable = issue.errors.filter(
      branch => !branch.every(nested => nested.path.length === 0 && nested.code === 'invalid_type')
    );
    const candidates = applicable.length > 0 ? applicable : issue.errors;
    const chosen = candidates.reduce((best, branch) =>
      branch.length < best.length ? branch : best
    );
    return leafIssues(chosen).map(nested => ({ ...nested, path: [...issue.path, ...nested.path] }));
  });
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
  const parsed = forgePluginConfigSchema.safeParse(await overrides.readConfig(configPath));
  if (!parsed.success) throw new ForgeConfigError(configPath, parsed.error.issues);
  return {
    config: parsed.data,
    env,
    pluginsDir: getPluginsPath(archonHome),
    sourcePlugins: overrides.sourcePlugins ?? sourceForgePlugins(),
  };
}
