import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  isPidRunning,
  isSameProcess,
  processTableSupported,
  readOwnProcesses,
} from './process-table';

describe.skipIf(!processTableSupported)('the process table', () => {
  test('reads a real process: its environment apart from its arguments, and only while it lives', async () => {
    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)', 'WORKFLOW_ID=an-argument', ''],
      {
        cwd: tmpdir(),
        env: { ...process.env, WORKFLOW_ID: 'the-variable', EMPTY: '' },
        stdio: 'ignore',
      }
    );
    const { pid } = child;
    if (pid === undefined) throw new Error('The child did not start');
    const exited = once(child, 'exit');
    try {
      const entry = readOwnProcesses().find(process => process.pid === pid);
      if (entry === undefined) throw new Error('The child is not listed');
      expect(entry).toMatchObject({ parentPid: process.pid, cwd: realpathSync(tmpdir()) });
      expect(entry.env).toMatchObject({ WORKFLOW_ID: 'the-variable', EMPTY: '' });
      expect(entry.args.slice(-2)).toEqual(['WORKFLOW_ID=an-argument', '']);
      expect(Math.abs(Date.parse(entry.startedAt) - Date.now())).toBeLessThan(60_000);
      expect(isSameProcess(entry)).toBe(true);
      // What a reused PID looks like: the same number, another start.
      expect(isSameProcess({ pid, start: `${entry.start}1` })).toBe(false);
      child.kill('SIGKILL');
      await exited;
      expect(isSameProcess(entry)).toBe(false);
      expect(isPidRunning(pid)).toBe(false);
    } finally {
      child.kill('SIGKILL');
    }
  });
});
