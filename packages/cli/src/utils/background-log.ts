/**
 * Whether this process's output goes to a log Archon opened for it, with nobody reading: a
 * scheduled job's, or that of a process another Archon process started detached. Its command
 * line can be the one a person types, so only its output tells the two apart. The CLI reads this
 * at startup, so it imports no core module.
 */
import { type BigIntStats, fstatSync, readdirSync, statSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';

export const LABEL_PREFIX = 'com.archon.trigger.';

/**
 * Every platform writes its job's output to the same place, and status reads it from there.
 * The path is joined by the target platform's rules, as the job's other paths are checked.
 */
export function scheduleLogPath(
  archonHome: string,
  label: string,
  platform: NodeJS.Platform = process.platform
): string {
  return (platform === 'win32' ? win32 : posix).join(archonHome, 'schedules', `${label}.log`);
}

const BACKGROUND_LOG_ENV = 'ARCHON_BACKGROUND_LOG';

/**
 * What a detached launch adds to its child's environment: the log the child's output goes to.
 * A command the child runs inherits the name but not the output, so it is not taken for the child.
 */
export function backgroundLogEnv(log: string): Readonly<Record<string, string>> {
  return { [BACKGROUND_LOG_ENV]: log };
}

function isFile(path: string, open: BigIntStats): boolean {
  const file = statSync(path, { bigint: true, throwIfNoEntry: false });
  return file !== undefined && file.dev === open.dev && file.ino === open.ino;
}

/** Whether descriptor `fd` (stderr) is open on such a log. */
export function writesBackgroundLog(archonHome: string, fd = 2): boolean {
  try {
    const open = fstatSync(fd, { bigint: true });
    if (!open.isFile()) return false;
    const named = process.env[BACKGROUND_LOG_ENV];
    if (named && isFile(named, open)) return true;
    const directory = join(archonHome, 'schedules');
    return readdirSync(directory).some(
      name =>
        name.startsWith(LABEL_PREFIX) &&
        name.endsWith('.log') &&
        isFile(join(directory, name), open)
    );
  } catch {
    // A closed stderr, or a home with no schedules: no log of Archon's.
    return false;
  }
}
