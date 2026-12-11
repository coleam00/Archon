import * as archonPaths from '@archon/paths';

/**
 * The env names discovery's exec env-read check treats as supplied: `.archon/.env` and
 * `~/.archon/.env` (read fresh, not the process's ambient environment; see @archon/paths'
 * getArchonEnvNames) plus config.yaml's `env:` names.
 */
export function configuredEnvNames(
  cwd: string | null,
  envVarNames: readonly string[] = []
): ReadonlySet<string> {
  return new Set([...archonPaths.getArchonEnvNames(cwd ?? process.cwd()), ...envVarNames]);
}

/** The `env:` names of a loaded config. */
export function configEnvVarNames(cfg: { envVars?: Record<string, string> }): string[] | undefined {
  return cfg.envVars && Object.keys(cfg.envVars);
}
