/**
 * Preloaded into a CLI a test spawns (`bun --preload <this file> cli.ts ...`): the scheduler
 * commands (launchctl, systemctl, schtasks) succeed without running, and every other command
 * runs. A public `schedule install` then writes its definition where the child's `HOME` and
 * `XDG_CONFIG_HOME` place it, which the test points at a scratch directory, and loads nothing
 * into this machine's scheduler.
 */
import { mock } from 'bun:test';
import * as childProcess from 'node:child_process';
import { basename } from 'node:path';

const SCHEDULERS = new Set(['launchctl', 'systemctl', 'schtasks.exe']);
type Callback = (error: Error | null, stdout: string, stderr: string) => void;

mock.module('node:child_process', () => ({
  ...childProcess,
  execFile: (file: string, ...rest: unknown[]) => {
    if (!SCHEDULERS.has(basename(file)))
      return (childProcess.execFile as (...args: unknown[]) => unknown)(file, ...rest);
    const callback = rest.find((arg): arg is Callback => typeof arg === 'function');
    queueMicrotask(() => callback?.(null, '', ''));
    return undefined;
  },
}));
