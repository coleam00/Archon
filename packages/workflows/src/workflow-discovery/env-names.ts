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

/**
 * The env names live discovery of `cwd` parses with, so a caller that parses one of the
 * workflows it found again (a by-name read or save) judges env reads the same way.
 */
export async function liveConfiguredEnvNames(
  cwd: string | null,
  loadConfig: (cwd: string) => Promise<{ envVars?: Record<string, string> }>
): Promise<ReadonlySet<string>> {
  return configuredEnvNames(
    cwd,
    cwd === null ? undefined : configEnvVarNames(await loadConfig(cwd))
  );
}
