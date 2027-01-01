/**
 * Preloaded into a CLI a test spawns (`bun --preload <this file> cli.ts ...`): the scheduler
 * commands (launchctl, systemctl, schtasks) act on a fake scheduler instead of this machine's, and
 * every other command runs. The fake keeps which jobs are loaded as one empty file per label in
 * `ARCHON_FAKE_SCHEDULER_DIR`, so a test can see whether install loaded a job and remove unloaded
 * it, and `status` reports what the fake holds. A public `schedule install` writes its definition
 * where the child's `HOME` and `XDG_CONFIG_HOME` place it, or on Windows its `ARCHON_HOME`, which
 * the test points at a scratch directory.
 */
import { mock } from 'bun:test';
import * as childProcess from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, win32 } from 'node:path';
import { promisify } from 'node:util';

// Taken before the mock below, which replaces it on `childProcess` too.
const { execFile } = childProcess;
const state = process.env.ARCHON_FAKE_SCHEDULER_DIR;
if (!state) throw new Error('fake-scheduler.preload.ts needs ARCHON_FAKE_SCHEDULER_DIR');
const loaded = (label: string) => join(state, label);

/** For each scheduler command, what its verbs do to a job and which argument names that job. */
const SCHEDULERS: Record<
  string,
  {
    verb: (args: string[]) => string | undefined;
    does: Record<string, 'load' | 'unload' | 'query'>;
    label: (args: string[]) => string;
  }
> = {
  launchctl: {
    verb: args => args[0],
    does: { bootstrap: 'load', bootout: 'unload', print: 'query' },
    label: args => basename(args.at(-1) ?? '', '.plist'),
  },
  systemctl: {
    verb: args => args[1],
    does: { enable: 'load', disable: 'unload', 'is-active': 'query' },
    label: args => basename(args.at(-1) ?? '', '.timer'),
  },
  'schtasks.exe': {
    verb: args => args[0],
    does: { '/Create': 'load', '/Delete': 'unload', '/Query': 'query' },
    label: args => win32.basename(args[2] ?? ''),
  },
};

/** Whether the command succeeds, after applying it to the fake; undefined for a non-scheduler command. */
function fakeScheduler(file: string, args: string[]): boolean | undefined {
  const scheduler = SCHEDULERS[basename(file)];
  if (scheduler === undefined) return undefined;
  const job = loaded(scheduler.label(args));
  switch (scheduler.does[scheduler.verb(args) ?? '']) {
    case 'load':
      writeFileSync(job, '');
      return true;
    case 'unload':
      rmSync(job, { force: true });
      return true;
    case 'query':
      return existsSync(job);
    default:
      return true;
  }
}

type Callback = (error: Error | null, stdout: string, stderr: string) => void;

const realExecFileAsync = promisify(execFile) as (...args: unknown[]) => Promise<unknown>;

const fakeExecFile = (file: string, ...rest: unknown[]): unknown => {
  const args = Array.isArray(rest[0]) ? (rest[0] as string[]) : [];
  const succeeded = fakeScheduler(file, args);
  if (succeeded === undefined) return (execFile as (...args: unknown[]) => unknown)(file, ...rest);
  const callback = rest.find((arg): arg is Callback => typeof arg === 'function');
  queueMicrotask(() =>
    callback?.(
      succeeded ? null : new Error(`${basename(file)} ${args.join(' ')}: not loaded`),
      '',
      ''
    )
  );
  return undefined;
};
// As the real `execFile`: promisified, it resolves to `{ stdout, stderr }`, not to stdout alone.
Object.defineProperty(fakeExecFile, promisify.custom, {
  value: (file: string, ...rest: unknown[]): Promise<unknown> =>
    basename(file) in SCHEDULERS
      ? new Promise((resolve, reject) => {
          fakeExecFile(file, ...rest, (error: Error | null, stdout: string, stderr: string) => {
            if (error) reject(error);
            else resolve({ stdout, stderr });
          });
        })
      : realExecFileAsync(file, ...rest),
});

mock.module('node:child_process', () => ({ ...childProcess, execFile: fakeExecFile }));
