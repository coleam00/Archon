import { settingsBase } from '@archon/isolation/worktree-config';
import type { Codebase } from '../schemas/codebase';
import { toSafeConfig } from './config-loader';
import type { MergedConfig, SafeProjectConfig } from './config-types';

/**
 * Project a registered project's MergedConfig for clients: the safe subset, its env key names,
 * and the base branch its settings name.
 */
export function toSafeProjectConfig(
  config: MergedConfig,
  codebase: Pick<Codebase, 'kind' | 'default_branch'>
): SafeProjectConfig {
  const baseBranch =
    codebase.kind === 'folder'
      ? undefined
      : settingsBase(config.baseBranch, codebase.default_branch);
  return {
    config: toSafeConfig(config),
    envKeys: Object.keys(config.envVars ?? {}).sort(),
    ...(baseBranch ? { baseBranch } : {}),
  };
}
