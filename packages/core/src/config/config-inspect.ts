/**
 * The config files as `archon doctor` reports them: each read once, fresh, with nothing
 * cached and no template created, so a run reports every warning in the files as they are.
 */
import { join } from 'path';
import { getArchonConfigPath } from '@archon/paths';
import {
  type ConfigFileRead,
  type ConfigFileScope,
  type ConfigWarning,
  readConfigFileAt,
} from './config-file';
import {
  applyEnvOverrides,
  getDefaults,
  mergeGlobalConfig,
  mergeRepoConfig,
  unusedStreamingWarnings,
} from './config-merge';
import type { GlobalConfig, MergedConfig } from './config-types';

/** One config file's warnings. */
export interface ConfigFileWarnings {
  configPath: string;
  scope: ConfigFileScope;
  warnings: ConfigWarning[];
}

export interface ConfigInspection {
  /** The merged config, when both files loaded and merged. */
  config?: MergedConfig;
  /** Every warning of each file that loaded, whether or not the other one did. */
  files: ConfigFileWarnings[];
  /** Why a file did not load, or why the files did not merge. */
  errors: Error[];
}

/** The global file with every warning, including those that need the platform policies. */
async function readGlobalFile(
  configPath: string
): Promise<ConfigFileRead<GlobalConfig> | undefined> {
  const read = await readConfigFileAt(configPath, 'global');
  return read && { ...read, warnings: [...read.warnings, ...unusedStreamingWarnings(read.config)] };
}

/** Read the global and repository config files and merge them as `loadConfig` does; only the global one when `repoPath` is null. */
export async function inspectConfig(repoPath: string | null): Promise<ConfigInspection> {
  const files: ConfigFileWarnings[] = [];
  const errors: Error[] = [];
  const settle = async <T extends { warnings: ConfigWarning[] }>(
    configPath: string,
    scope: ConfigFileScope,
    read: Promise<T | undefined>
  ): Promise<T | undefined> => {
    try {
      const result = await read;
      if (result) files.push({ configPath, scope, warnings: result.warnings });
      return result;
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(String(error)));
      return undefined;
    }
  };
  const globalPath = getArchonConfigPath();
  const global = await settle(globalPath, 'global', readGlobalFile(globalPath));
  const repoFile = repoPath === null ? undefined : join(repoPath, '.archon', 'config.yaml');
  const repo =
    repoFile === undefined
      ? undefined
      : await settle(repoFile, 'repo', readConfigFileAt(repoFile, 'repo'));
  if (errors.length > 0) return { files, errors };
  try {
    const globalConfig = global?.config ?? {};
    const repoConfig = repo?.config ?? {};
    const merged = mergeRepoConfig(mergeGlobalConfig(getDefaults(), globalConfig), repoConfig);
    return { config: applyEnvOverrides(merged, globalConfig, repoConfig), files, errors };
  } catch (error) {
    return { files, errors: [error instanceof Error ? error : new Error(String(error))] };
  }
}
