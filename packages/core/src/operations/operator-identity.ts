/**
 * The install operator's identity, read from the environment: `ARCHON_USER_ID`, else the
 * system user (`$USER`, `$USERNAME`), trimmed; null when all are unset or blank. The CLI acts
 * as it, and a server runs an operator's `runStart` as it, so a start from the console and one
 * from the CLI on the same machine record the same user.
 */
export function installOperatorId(env: NodeJS.ProcessEnv): string | null {
  const explicit = env.ARCHON_USER_ID?.trim();
  if (explicit) return explicit;
  return env.USER?.trim() || env.USERNAME?.trim() || null;
}

/**
 * The name the unnamed operator is recorded and started under: `installOperatorId`, else the
 * literal `operator`. An answer, claim or end by an operator that declared no name records it,
 * and a server runs an operator's `runStart` as the user it names.
 */
export function installOperatorName(env: NodeJS.ProcessEnv): string {
  return installOperatorId(env) ?? 'operator';
}
