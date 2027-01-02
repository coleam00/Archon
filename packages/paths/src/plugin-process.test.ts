import { describe, expect, test } from 'bun:test';
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_TEST_TIMEOUT_MS, trackTempRoots } from './test-utils';
import { confirmProcessGroupsGone, inspectProcessGroups, processHasExited } from './plugin-process';

describe('inspectProcessGroups', () => {
  test('selects matching numeric groups', async () => {
    expect(await inspectProcessGroups([12], async () => ' 12\n 120\n 12\n')).toEqual([12, 12]);
  });

  test('distinguishes no members from failed or malformed inspection', async () => {
    expect(await inspectProcessGroups([12], async () => '')).toEqual([]);
    await expect(
      inspectProcessGroups([12], async () => {
        throw new Error('ps refused');
      })
    ).rejects.toThrow('ps refused');
    await expect(inspectProcessGroups([12], async () => 'invalid listing')).rejects.toThrow(
      'Invalid POSIX process listing'
    );
    await expect(inspectProcessGroups([12], async () => '99999999999999999')).rejects.toThrow(
      'Invalid POSIX process identifier'
    );
  });

  test.skipIf(process.platform === 'win32')(
    'inspects a real group and confirms its disappearance',
    async () => {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      if (child.pid === undefined) throw new Error('Fixture failed to spawn');
      const exited = once(child, 'exit');
      try {
        const members = await inspectProcessGroups([child.pid]);
        expect(members).toContain(child.pid);
        await expect(confirmProcessGroupsGone([child.pid], 0)).rejects.toThrow('still running');
      } finally {
        child.kill('SIGKILL');
        await exited;
      }
      await confirmProcessGroupsGone([child.pid], 1000);
    }
  );
});

const trackTempRoot = trackTempRoots();
const exec = promisify(execFile);

/**
 * Run `check` while `fixtures/zombie-process-group.c` holds its exited child unreaped, then let
 * the fixture reap it. The child leads its own group, so its PID is also that group's id.
 */
async function withZombie(
  check: (zombie: number, parent: ChildProcess) => Promise<void>
): Promise<number> {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-zombie-')));
  const executable = join(root, 'zombie');
  await exec('cc', [
    '-Wall',
    '-Wextra',
    join(import.meta.dir, 'fixtures/zombie-process-group.c'),
    '-o',
    executable,
  ]);
  const parent = spawn(executable, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(parent, 'exit');
  try {
    const [data] = await once(parent.stdout, 'data', {
      signal: AbortSignal.timeout(DEFAULT_TEST_TIMEOUT_MS - 1000),
    });
    const zombie = Number(String(data).trim());
    expect(Number.isSafeInteger(zombie) && zombie > 0).toBe(true);
    await check(zombie, parent);
    return zombie;
  } finally {
    parent.stdin.end();
    expect(await exited).toEqual([0, null]);
  }
}

async function groupStates(pgid: number): Promise<string[]> {
  const { stdout } = await exec('/bin/ps', ['-A', '-o', 'pgid=,stat=']);
  return stdout
    .trim()
    .split('\n')
    .map(line => line.trim().split(/\s+/))
    .filter(([group]) => Number(group) === pgid)
    .map(([, state]) => state);
}

test.skipIf(process.platform === 'win32')(
  'processHasExited reads an unreaped zombie as exited where kill(pid, 0) reads it as alive',
  async () => {
    const zombie = await withZombie(async (pid, parent) => {
      expect(await groupStates(pid)).toEqual([expect.stringMatching(/^Z/)]);
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(processHasExited(pid)).toBe(true);
      expect(processHasExited(parent.pid as number)).toBe(false);
    });
    expect(processHasExited(zombie)).toBe(true);
  }
);

test('processHasExited refuses an id that addresses a process group', () => {
  expect(() => processHasExited(0)).toThrow('Invalid process id');
  expect(() => processHasExited(-1)).toThrow('Invalid process id');
});
