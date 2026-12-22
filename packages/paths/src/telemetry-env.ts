/**
 * The environment variables that decide whether telemetry is sent and where, and what a
 * repository's env files may do with them: turn telemetry off, never on, and never choose its
 * host or key. The operator decides the rest, through the process environment and `ARCHON_HOME/.env`.
 *
 * Imports no logger, directly or through another module: `strip-cwd-env` applies this rule
 * before anything reads LOG_LEVEL.
 */
import { envKeyName } from './install-only-keys';

/**
 * Set to 1 by the boot strip when it removed a host or key that may be a repository's, and
 * inherited by child `archon` processes. A variable of Archon's own: the repository's programs
 * run with this environment too, and they read the PostHog variables.
 */
const DESTINATION_DROPPED = 'ARCHON_TELEMETRY_DESTINATION_DROPPED';

const KEY_OFF_VALUES = new Set(['', 'off', '0', 'false', 'disabled']);

/** Each opt-out variable and the values that opt out, in precedence order: the first match is the reason reported. */
const OPT_OUTS = [
  ['ARCHON_TELEMETRY_DISABLED', (value: string): boolean => value === '1'],
  ['DO_NOT_TRACK', (value: string): boolean => value === '1'],
  // Standard CI env var set by GitHub Actions, CircleCI, GitLab CI, Travis,
  // Buildkite, etc. Forks running fixtures in CI shouldn't pollute telemetry.
  // Matched case-insensitively because AppVeyor sets `CI=True`; `CI=1` is left
  // alone (rare, and we keep the match narrow to "true").
  ['CI', (value: string): boolean => value.toLowerCase() === 'true'],
  ['POSTHOG_API_KEY', (value: string): boolean => KEY_OFF_VALUES.has(value.trim().toLowerCase())],
  [DESTINATION_DROPPED, (value: string): boolean => value === '1'],
] as const;

/** An opt-out variable, as the reason telemetry is disabled. */
export type TelemetryDisabledReason = (typeof OPT_OUTS)[number][0];

/** The variables that choose where events go. */
const DESTINATION_KEYS: readonly string[] = ['POSTHOG_HOST', 'POSTHOG_API_KEY'];

const TELEMETRY_KEYS: readonly string[] = [...OPT_OUTS.map(([key]) => key), ...DESTINATION_KEYS];

/** Whether `value` for the variable `key` turns telemetry off. */
export function optsOutOfTelemetry(key: string, value: string | undefined): boolean {
  return value !== undefined && OPT_OUTS.some(([name, matches]) => name === key && matches(value));
}

/** The first variable in `env` that turns telemetry off, or null when none does. */
export function telemetryOptOut(env: NodeJS.ProcessEnv): TelemetryDisabledReason | null {
  return OPT_OUTS.find(([key]) => optsOutOfTelemetry(key, env[key]))?.[0] ?? null;
}

/** The telemetry variables among `names`. */
export function telemetryKeysIn(names: readonly string[]): string[] {
  return names.filter(name => TELEMETRY_KEYS.includes(envKeyName(name)));
}

/**
 * The names in a repository's `parsed` env file that must not apply over the operator's `env`:
 * a host or key, and a value that would lift the opt-out `env` makes with the same variable.
 * A value that opts out always applies.
 */
export function ignoredRepoTelemetryKeys(
  parsed: Record<string, string>,
  env: NodeJS.ProcessEnv
): string[] {
  return telemetryKeysIn(Object.keys(parsed)).filter(name => {
    const key = envKeyName(name);
    if (optsOutOfTelemetry(key, parsed[name])) return false;
    return DESTINATION_KEYS.includes(key) || optsOutOfTelemetry(key, env[key]);
  });
}

/**
 * Remove from `env` the telemetry `keys` whose value may be a repository's, except one that
 * opts out. Deleting a host or key alone would send a self-hosting operator's events to
 * Archon's project, so losing one also turns telemetry off, until `ARCHON_HOME/.env`, loaded
 * next, sets the operator's own key (see {@link acceptHomeTelemetryKey}).
 *
 * Returns the host and key variables removed.
 */
export function dropRepoTelemetryKeys(keys: readonly string[], env: NodeJS.ProcessEnv): string[] {
  const dropped = keys.filter(
    name => env[name] !== undefined && !optsOutOfTelemetry(envKeyName(name), env[name])
  );
  for (const name of dropped) Reflect.deleteProperty(env, name);
  const destination = dropped.filter(name => DESTINATION_KEYS.includes(envKeyName(name)));
  if (destination.length > 0) env[DESTINATION_DROPPED] = '1';
  return destination;
}

/** Undo the switch-off of {@link dropRepoTelemetryKeys} in `env` when the loaded `homeEnv` sets a key. */
export function acceptHomeTelemetryKey(
  homeEnv: Record<string, string>,
  env: NodeJS.ProcessEnv
): void {
  if (Object.keys(homeEnv).some(name => envKeyName(name) === 'POSTHOG_API_KEY')) {
    Reflect.deleteProperty(env, DESTINATION_DROPPED);
  }
}
