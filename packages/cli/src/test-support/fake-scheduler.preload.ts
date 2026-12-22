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
import { basename, join } from 'node:path';

// Taken before the mock below, which replaces it on `childProcess` too.
const { execFile } = childProcess;
const state = process.env.ARCHON_FAKE_SCHEDULER_DIR;
if (!state) throw new Error('fake-scheduler.preload.ts needs ARCHON_FAKE_SCHEDULER_DIR');
const loaded = (label: string) => join(state, label);

/** Whether the command succeeds, after applying it to the fake; undefined for a non-scheduler command. */
function fakeScheduler(file: string, args: string[]): boolean | undefined {
  const name = basename(file);
  if (name === 'launchctl') {
    const [verb, domain, plist] = args;
    if (verb === 'bootstrap') writeFileSync(loaded(basename(plist ?? '', '.plist')), '');
    else if (verb === 'bootout') rmSync(loaded(basename(plist ?? '', '.plist')), { force: true });
    else if (verb === 'print') return existsSync(loaded(basename(domain ?? '')));
    return true;
  }
  if (name === 'systemctl') {
    const [, verb, ...rest] = args;
    const timer = rest.at(-1) ?? '';
    const label = basename(timer, '.timer');
    if (verb === 'enable') writeFileSync(loaded(label), '');
    else if (verb === 'disable') rmSync(loaded(label), { force: true });
    else if (verb === 'is-active') return existsSync(loaded(label));
    return true;
  }
  if (name === 'schtasks.exe') {
    const [verb, , task = ''] = args;
    const label = task.slice(task.lastIndexOf('\\') + 1);
    if (verb === '/Create') writeFileSync(loaded(label), '');
    else if (verb === '/Delete') rmSync(loaded(label), { force: true });
    else if (verb === '/Query') return existsSync(loaded(label));
    return true;
  }
  return undefined;
}

type Callback = (error: Error | null, stdout: string, stderr: string) => void;

mock.module('node:child_process', () => ({
  ...childProcess,
  execFile: (file: string, ...rest: unknown[]) => {
    const args = Array.isArray(rest[0]) ? (rest[0] as string[]) : [];
    const succeeded = fakeScheduler(file, args);
    if (succeeded === undefined)
      return (execFile as (...args: unknown[]) => unknown)(file, ...rest);
    const callback = rest.find((arg): arg is Callback => typeof arg === 'function');
    queueMicrotask(() =>
      callback?.(
        succeeded ? null : new Error(`${basename(file)} ${args.join(' ')}: not loaded`),
        '',
        ''
      )
    );
    return undefined;
  },
}));
