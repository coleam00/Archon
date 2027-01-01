import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { scheduleLogPath } from './schedule-log';

const trackTempRoot = trackTempRoots();

// A process: what its own stderr is open on is the subject.
test('a process knows whether its stderr is the log of a scheduled job', async () => {
  const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'schedule-log-')));
  const writes = async (path: string): Promise<string> => {
    const stderr = openSync(path, 'a');
    try {
      const child = Bun.spawn(
        [
          process.execPath,
          '--no-env-file',
          '-e',
          `import { writesScheduleLog } from ${JSON.stringify(join(import.meta.dir, 'schedule-log.ts'))};
           process.stdout.write(String(writesScheduleLog(${JSON.stringify(home)})));`,
        ],
        { stdin: 'ignore', stdout: 'pipe', stderr }
      );
      return await new Response(child.stdout).text();
    } finally {
      closeSync(stderr);
    }
  };
  // No schedule is installed in this home yet.
  expect(await writes(join(home, 'by-hand.log'))).toBe('false');
  mkdirSync(join(home, 'schedules'));
  const log = scheduleLogPath(home, 'com.archon.trigger.nightly');
  closeSync(openSync(log, 'a'));
  expect(await writes(log)).toBe('true');
  expect(await writes(join(home, 'by-hand.log'))).toBe('false');
});
