import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_TEST_TIMEOUT_MS, trackTempRoots } from './test-utils';
import { getLogLevel, setLogLevel, setLogSink } from './logger';
import {
  confirmProcessGroupsGone,
  inspectProcessGroups,
  stopOwnedGroup,
  terminateTree,
} from './plugin-process';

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

describe.skipIf(process.platform === 'win32')('terminateTree POSIX', () => {
  let kill: ReturnType<typeof spyOn<typeof process, 'kill'>>;
  const refused = Object.assign(new Error('signal refused'), { code: 'EPERM' });
  const originalLevel = getLogLevel();
  let lines: string[];
  beforeEach(() => {
    lines = [];
    setLogLevel('info');
    setLogSink(line => {
      lines.push(line);
    });
    kill = spyOn(process, 'kill').mockImplementation(() => {
      throw refused;
    });
  });
  afterEach(() => {
    kill.mockRestore();
    setLogSink(undefined);
    setLogLevel(originalLevel);
  });

  test.each(['', '120 R\n', '12 Z\n12 ZN\n120 R\n', '012 Z+\n'])(
    'accepts ended group %p',
    async listing => {
      await terminateTree(12, 'SIGTERM', async () => listing);
      expect(kill.mock.calls).toEqual([[-12, 'SIGTERM']]);
    }
  );

  test.each([
    '12 R\n',
    '12 Z\n12 S\n',
    '12 T\n',
    '12 ?\n',
    '12 Z\n120 R\n12 S\n',
    '12',
    'invalid',
    '12 Z extra',
    '99999999999999999 Z',
    '12 Z\ninvalid',
  ])('retains original EPERM for live or ambiguous listing %p', async listing => {
    await expect(terminateTree(12, undefined, async () => listing)).rejects.toBe(refused);
    expect(kill.mock.calls).toEqual([[-12, 'SIGKILL']]);
  });

  test('logs failed inspection and retains EPERM', async () => {
    await expect(
      terminateTree(12, undefined, async () => {
        throw new Error('ps failed');
      })
    ).rejects.toBe(refused);
    expect(lines.map(line => JSON.parse(line).msg)).toEqual(['process_group_inspection_failed']);
  });

  test('retains EPERM when inspection and logging both fail', async () => {
    setLogSink(() => {
      throw new Error('sink failed');
    });
    await expect(
      terminateTree(12, undefined, async () => {
        throw new Error('ps failed');
      })
    ).rejects.toBe(refused);
  });

  test.each(['success', 'ESRCH', 'EIO'])('never inspects after %s', async code => {
    const error = Object.assign(new Error('kill failed'), { code });
    kill.mockImplementation(() => {
      if (code === 'success') return true;
      throw error;
    });
    const list = mock(async () => '');
    const result = await terminateTree(12, undefined, list).then(
      () => 'resolved',
      caught => caught
    );
    expect(result).toBe(code === 'EIO' ? error : 'resolved');
    expect(list).not.toHaveBeenCalled();
  });

  test('stopOwnedGroup signals only a group whose leader has not been seen to exit', async () => {
    kill.mockImplementation(() => true);
    expect(await stopOwnedGroup({ pid: 12, exitCode: 0, signalCode: null })).toBe(false);
    expect(await stopOwnedGroup({ pid: 12, exitCode: null, signalCode: 'SIGTERM' })).toBe(false);
    expect(await stopOwnedGroup({ exitCode: null, signalCode: null })).toBe(false);
    expect(kill).not.toHaveBeenCalled();
    expect(await stopOwnedGroup({ pid: 12, exitCode: null, signalCode: null })).toBe(true);
    expect(kill.mock.calls).toEqual([[-12, 'SIGKILL']]);
  });
});

const trackTempRoot = trackTempRoots();
test.skipIf(process.platform !== 'darwin')(
  'stops a real unreaped zombie-only group on macOS',
  async () => {
    const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-zombie-')));
    const executable = join(root, 'zombie');
    const exec = promisify(execFile);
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
      const pgid = Number(String(data).trim());
      expect(Number.isSafeInteger(pgid) && pgid > 0).toBe(true);
      const states = async () => {
        const { stdout } = await exec('/bin/ps', ['-A', '-o', 'pgid=,stat=']);
        return stdout
          .trim()
          .split('\n')
          .map(line => line.trim().split(/\s+/))
          .filter(([group]) => Number(group) === pgid)
          .map(([, state]) => state);
      };
      expect(await states()).toEqual([expect.stringMatching(/^Z/)]);
      expect(() => process.kill(-pgid, 'SIGKILL')).toThrow(
        expect.objectContaining({ code: 'EPERM' })
      );
      await terminateTree(pgid);
      expect(await states()).toEqual([expect.stringMatching(/^Z/)]);
    } finally {
      parent.stdin.end();
      expect(await exited).toEqual([0, null]);
    }
  }
);
