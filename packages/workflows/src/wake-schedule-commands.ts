/**
 * The `archon` arguments of the wake commands: the one owner of their spelling. Every
 * surface that prints or runs one derives it from here: the engine's `no_waker` advice,
 * core's quiet-check advice, and the CLI's schedule refusals, repairs, `archon update` and the
 * sentence a watch started by hand ends with.
 * The engine owns them because the engine and core both print them and neither may import
 * the CLI.
 */

/** The one-shot waker: one pass over what waits, as a cron or a person runs it. */
export const WAKE_ONCE_ARGS: readonly string[] = ['workflow', 'wake'];

/** The recurring waker: what the wake job runs, and what an operator runs by hand. */
export const WAKE_WATCH_ARGS: readonly string[] = [...WAKE_ONCE_ARGS, '--watch'];

const WAKE_SCHEDULE: readonly string[] = [...WAKE_ONCE_ARGS, 'schedule'];

export const WAKE_SCHEDULE_REMOVE_ARGS: readonly string[] = [...WAKE_SCHEDULE, 'remove'];
/** Its `passesHere` says whether the wake job's own watch passes on this archon (`archon update` asks it). */
export const WAKE_SCHEDULE_STATUS_ARGS: readonly string[] = [...WAKE_SCHEDULE, 'status'];

/** Install, with `--interval` only when one is given, so the installing code's default applies otherwise. */
export function wakeScheduleInstallArgs(intervalSeconds: number | null = null): string[] {
  return [
    ...WAKE_SCHEDULE,
    'install',
    ...(intervalSeconds === null ? [] : ['--interval', String(intervalSeconds)]),
  ];
}

/** `args` as the `archon` command an operator reads. Every word here is bare, so no quoting. */
export const archonCommand = (args: readonly string[]): string => `archon ${args.join(' ')}`;

/** The command that runs the wake watcher in the foreground, installing nothing. */
export const WAKE_WATCH_COMMAND = archonCommand(WAKE_WATCH_ARGS);

/** The command that installs the install's wake watcher job. */
export const WAKE_SCHEDULE_INSTALL_COMMAND = archonCommand(wakeScheduleInstallArgs());
