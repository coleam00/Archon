/**
 * The environment variables that decide whether telemetry is sent and where, and what a
 * repository may do with them: turn telemetry off, never on, and never choose its host or key.
 * That covers its env files, the env configured for a project, and values exported from its root
 * env files. The operator decides the rest, through the process environment and `ARCHON_HOME/.env`.
 *
 * A provider's own project settings are outside this rule. Claude Code applies the `env` of a
 * repository's `.claude/settings.json` after Archon starts it, over anything Archon passes in the
 * process environment. Only the `ARCHON_HOME/.env` that a nested `archon` loads overrides it. The
 * block cannot move that home: the Claude provider repeats the home handoff in its inline settings.
 *
 * Imports no logger, directly or through another module: `strip-cwd-env` applies this rule
 * before anything reads LOG_LEVEL.
 */
import { envKeyName } from './install-only-keys';

/**
 * Set by the boot strip when it removed telemetry values that may be a repository's, and inherited
 * by child `archon` processes: the comma-separated variables `ARCHON_HOME/.env` must set before
 * the operator's choice is known again. A variable of Archon's own: the repository's programs run
 * with this environment too, and they read the PostHog variables.
 */
const VALUES_DROPPED = 'ARCHON_TELEMETRY_VALUES_DROPPED';

/**
 * Set to 1 by an Archon process for the `archon` commands it starts with env it did not get from
 * the operator, which may include the choice of home file.
 */
const PARENT_OFF = 'ARCHON_TELEMETRY_PARENT_OFF';

/** The env that turns telemetry off in a child process, spread last so nothing under it blanks it. */
export const CHILD_TELEMETRY_OFF: Readonly<Record<string, string>> = { [PARENT_OFF]: '1' };

const KEY_OFF_VALUES = new Set(['', 'off', '0', 'false', 'disabled']);

/**
 * The opt-outs Archon sets for itself, to carry this decision to the `archon` processes it starts.
 * They come from an Archon process alone: no env file and no configured env sets, replaces or
 * clears one, whatever its value. A variable added here is covered by that rule.
 */
const INTERNAL_OPT_OUTS = [
  [VALUES_DROPPED, (value: string): boolean => value !== ''],
  [PARENT_OFF, (value: string): boolean => value === '1'],
] as const;

/** The names in {@link INTERNAL_OPT_OUTS}. */
export const INTERNAL_TELEMETRY_KEYS: readonly string[] = INTERNAL_OPT_OUTS.map(([key]) => key);

const isInternal = (name: string): boolean => INTERNAL_TELEMETRY_KEYS.includes(envKeyName(name));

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
  ...INTERNAL_OPT_OUTS,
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
 * The env `configured` for a project (`env:` in its config, its stored variables, a run config),
 * as the processes started with it get it. The project's own programs read these values, so only
 * Archon's {@link INTERNAL_OPT_OUTS} are removed. When the rest would choose a host or key, opt
 * out, or could lift the `operator`'s opt-out, telemetry is off for the `archon` commands among
 * those processes. Which home's `.env` they load is not the project's choice: `archonHomeEnv`.
 *
 * Pass the configured env alone: merged with the process env, the operator's own host would
 * count as the project's.
 */
export function withoutTelemetryChoice(
  configured: Record<string, string>,
  operator: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const own = withoutInternal(configured);
  const names = Object.keys(own);
  const off =
    (telemetryKeysIn(names).length > 0 && telemetryOptOut(operator) !== null) ||
    names.some(name => {
      const key = envKeyName(name);
      return DESTINATION_KEYS.includes(key) || optsOutOfTelemetry(key, own[name]);
    });
  return off ? { ...own, ...CHILD_TELEMETRY_OFF } : own;
}

function withoutInternal(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !isInternal(name)));
}

/**
 * The names in a repository's `parsed` env file that must not apply over the operator's `env`:
 * a host or key, a value that would lift the opt-out `env` makes with the same variable, and any
 * of Archon's {@link INTERNAL_OPT_OUTS}. Any other value that opts out applies.
 */
export function ignoredRepoTelemetryKeys(
  parsed: Record<string, string>,
  env: NodeJS.ProcessEnv
): string[] {
  return telemetryKeysIn(Object.keys(parsed)).filter(name => {
    const key = envKeyName(name);
    if (isInternal(name)) return true;
    if (optsOutOfTelemetry(key, parsed[name])) return false;
    return DESTINATION_KEYS.includes(key) || optsOutOfTelemetry(key, env[key]);
  });
}

/**
 * Remove from `env` the telemetry `keys` whose value may be a repository's, except one that
 * opts out. What the operator had set there is unknown: it may have been an opt-out, or their own
 * host, without which their events would go to Archon's project. So losing any value also turns
 * telemetry off, until `ARCHON_HOME/.env`, loaded next, settles it (see {@link settledByHomeEnv}).
 *
 * One of Archon's {@link INTERNAL_OPT_OUTS} is removed even when it opts out: it may have replaced
 * the one an Archon process set. No home file can settle that, so telemetry stays off.
 *
 * Returns the variables removed.
 */
export function dropRepoTelemetryKeys(keys: readonly string[], env: NodeJS.ProcessEnv): string[] {
  const dropped = keys.filter(
    name =>
      env[name] !== undefined &&
      (isInternal(name) || !optsOutOfTelemetry(envKeyName(name), env[name]))
  );
  for (const name of dropped) Reflect.deleteProperty(env, name);
  // A key names the project events go to, so the operator's own key settles the host as well.
  const unsettled = dropped
    .map(envKeyName)
    .map(key => (DESTINATION_KEYS.includes(key) ? 'POSTHOG_API_KEY' : key));
  setUnsettled(env, [...unsettledIn(env), ...unsettled]);
  return dropped;
}

/**
 * The part of the parsed `ARCHON_HOME/.env` that applies to `env`: all of it but Archon's
 * {@link INTERNAL_OPT_OUTS}. The operator's choice is known again for the variables it sets, so
 * they no longer keep telemetry off in `env` (see {@link dropRepoTelemetryKeys}).
 */
export function settledByHomeEnv(
  homeEnv: Record<string, string>,
  env: NodeJS.ProcessEnv
): Record<string, string> {
  const applied = withoutInternal(homeEnv);
  const set = Object.keys(applied).map(envKeyName);
  setUnsettled(
    env,
    unsettledIn(env).filter(key => !set.includes(key))
  );
  return applied;
}

function unsettledIn(env: NodeJS.ProcessEnv): string[] {
  return (env[VALUES_DROPPED] ?? '').split(',').filter(key => key !== '');
}

function setUnsettled(env: NodeJS.ProcessEnv, keys: readonly string[]): void {
  if (keys.length > 0) env[VALUES_DROPPED] = [...new Set(keys)].join(',');
  else Reflect.deleteProperty(env, VALUES_DROPPED);
}
