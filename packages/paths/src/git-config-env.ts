/**
 * Command-scoped git config in GIT_CONFIG_PARAMETERS, the variable behind `git -c`. Every git
 * that inherits the environment reads it, and no config file is written.
 *
 * Imports no logger, directly or indirectly: `strip-cwd-env-boot` runs this before the logger
 * loads.
 */
import { shellQuote } from './shell-word';

/** One `key=value` entry as git writes it into GIT_CONFIG_PARAMETERS: single-quoted. */
export function gitConfigParameter(key: string, value: string): string {
  return shellQuote(`${key}=${value}`);
}

/**
 * Append entries to the GIT_CONFIG_PARAMETERS in `env`, keeping what is already there.
 * Later entries win, and an empty helper resets the list built before it, so an entry
 * appended here also overrides an inherited one.
 */
export function appendGitConfigParameters(
  env: NodeJS.ProcessEnv,
  entries: readonly string[]
): string {
  const inherited = env.GIT_CONFIG_PARAMETERS?.trim();
  return [...(inherited ? [inherited] : []), ...entries].join(' ');
}

const MAINTENANCE_IN_FOREGROUND = gitConfigParameter('maintenance.autoDetach', 'false');

/**
 * Make every git started with `env` do its automatic maintenance in the foreground.
 *
 * Git starts maintenance by itself after a commit or a fetch, and `objects/maintenance.lock`
 * lets one run at a time work on a clone. Git 2.54 loses that lock when it detaches: the lock
 * belongs to the parent, which exits, and the child repacks without it. Worktrees of one clone
 * then repack it at the same time, and objects are lost. In the foreground the lock is held to
 * the end, and a second automatic run does nothing. The commit or fetch waits for the repack.
 *
 * `core.multiPackIndex=false` is not the fix: repacks still overlap, and a repack that ignores
 * the pack table deletes packs the table names, which breaks every git that reads the table.
 */
export function holdGitMaintenanceLock(env: NodeJS.ProcessEnv = process.env): void {
  // A CLI started inside a run inherits the entry.
  if (env.GIT_CONFIG_PARAMETERS?.includes(MAINTENANCE_IN_FOREGROUND)) return;
  env.GIT_CONFIG_PARAMETERS = appendGitConfigParameters(env, [MAINTENANCE_IN_FOREGROUND]);
}
