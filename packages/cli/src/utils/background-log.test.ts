import { expect, test } from 'bun:test';
import { closeSync, mkdirSync, mkdtempSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { backgroundLogEnv, scheduleLogPath } from './background-log';

const trackTempRoot = trackTempRoots();

// A process: what its own stderr is open on is the subject.
test('a process knows whether its stderr is a log Archon opened for it', async () => {
  const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'background-log-')));
  const writes = async (path: string, env: Readonly<Record<string, string>> = {}) => {
    const stderr = openSync(path, 'a');
    try {
      const child = Bun.spawn(
        [
          process.execPath,
          '--no-env-file',
          '-e',
          `import { writesBackgroundLog } from ${JSON.stringify(join(import.meta.dir, 'background-log.ts'))};
           process.stdout.write(String(writesBackgroundLog(${JSON.stringify(home)})));`,
        ],
        { stdin: 'ignore', stdout: 'pipe', stderr, env: { ...process.env, ...env } }
      );
      return await new Response(child.stdout).text();
    } finally {
      closeSync(stderr);
    }
  };
  const byHand = join(home, 'by-hand.log');
  const detached = join(home, 'detached.log');
  // No schedule is installed in this home yet.
  expect(await writes(byHand)).toBe('false');
  expect(await writes(detached, backgroundLogEnv(detached))).toBe('true');
  // A command that the detached process runs inherits the name, not the output.
  expect(await writes(byHand, backgroundLogEnv(detached))).toBe('false');
  mkdirSync(join(home, 'schedules'));
  const scheduled = scheduleLogPath(home, 'com.archon.trigger.nightly');
  closeSync(openSync(scheduled, 'a'));
  expect(await writes(scheduled)).toBe('true');
  expect(await writes(byHand)).toBe('false');
});
