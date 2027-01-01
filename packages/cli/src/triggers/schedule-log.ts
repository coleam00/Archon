/**
 * Where a scheduled job's output goes, and whether this process is writing there. The CLI reads
 * it at startup, so it imports no core module.
 */
import { fstatSync, readdirSync, statSync } from 'node:fs';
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

/**
 * Whether descriptor `fd` (stderr) is a scheduled job's log: the scheduler started this process
 * with nobody reading. The job's command line is the one a person types, so only its output
 * tells the two apart.
 */
export function writesScheduleLog(archonHome: string, fd = 2): boolean {
  try {
    const open = fstatSync(fd, { bigint: true });
    if (!open.isFile()) return false;
    const directory = join(archonHome, 'schedules');
    return readdirSync(directory).some(name => {
      if (!name.startsWith(LABEL_PREFIX) || !name.endsWith('.log')) return false;
      const log = statSync(join(directory, name), { bigint: true, throwIfNoEntry: false });
      return log !== undefined && log.dev === open.dev && log.ino === open.ino;
    });
  } catch {
    // A closed stderr, or a home with no schedules: no scheduler wrote this process's output.
    return false;
  }
}
