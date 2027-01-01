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

const GC_STRATEGY = gitConfigParameter('maintenance.strategy', 'gc');

/**
 * Make every git started with `env` do its automatic maintenance with `git gc`, as git did by
 * default before 2.54.
 *
 * Git starts maintenance by itself after a commit or a fetch, and detaches it. The default since
 * 2.54 relies on `objects/maintenance.lock` alone. In 2.54 that lock belongs to the parent and
 * goes when it exits, so worktrees of one clone repack it at the same time, and objects are lost.
 * Git's notes say 2.55 corrects this. `git gc` also holds `gc.pid`, which names the detached
 * process itself: a second one does nothing while that process lives, and a `gc.pid` whose process
 * is dead does not block the next.
 *
 * Settings that look like the fix and are not:
 * - `maintenance.autoDetach=false` keeps the first lock, but a run stopped with SIGKILL leaves it
 *   behind, and then nothing packs the clone again.
 * - `core.multiPackIndex=false` still lets repacks overlap, and a repack that ignores the pack
 *   table deletes packs the table names, which breaks every git that reads the table.
 */
export function useGcForGitMaintenance(env: NodeJS.ProcessEnv = process.env): void {
  // A CLI started inside a run inherits the entry.
  if (env.GIT_CONFIG_PARAMETERS?.includes(GC_STRATEGY)) return;
  env.GIT_CONFIG_PARAMETERS = appendGitConfigParameters(env, [GC_STRATEGY]);
}
