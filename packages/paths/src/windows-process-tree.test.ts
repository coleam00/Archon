import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { DEFAULT_TEST_TIMEOUT_MS } from './test-utils';
import {
  readWindowsProcesses,
  terminateWindowsTree,
  type WindowsProcessListing,
  type WindowsProcessRow,
  type WindowsTreeStopDeps,
} from './windows-process-tree';

const row = (
  pid: number,
  parentPid: number,
  created: number | null,
  name = `p${String(pid)}.exe`
): WindowsProcessRow => ({
  pid,
  parentPid,
  name,
  created: created === null ? null : BigInt(created),
});
const listing = (takenAt: number, rows: WindowsProcessRow[]): WindowsProcessListing => ({
  takenAt: BigInt(takenAt),
  rows,
});

/**
 * A stop against scripted listings on a fake clock that only waits move, recording every
 * taskkill and kill. `kill` may throw, as Windows does for a process already terminating.
 * `created` answers for a process object no listing shows; by default none can be opened.
 */
function scripted(
  listings: WindowsProcessListing[],
  taskkill: () => Promise<unknown>,
  kill: (pid: number) => void = () => undefined,
  created: (pid: number) => bigint | null = () => null
) {
  const killed: number[] = [];
  const taskkilled: number[] = [];
  let next = 0;
  let clock = 0;
  const deps: WindowsTreeStopDeps = {
    list: async () => listings[Math.min(next++, listings.length - 1)],
    taskkill: async pid => {
      taskkilled.push(pid);
      return taskkill();
    },
    kill: pid => {
      killed.push(pid);
      kill(pid);
    },
    created,
    now: () => clock,
    sleep: async ms => {
      clock += ms;
    },
  };
  return { deps, killed, taskkilled, reads: () => next, elapsed: () => clock };
}

const eperm = (): never => {
  throw Object.assign(new Error('kill() failed: EPERM: operation not permitted'), {
    code: 'EPERM',
  });
};

const unheld = { rootHeld: false };
const held = { rootHeld: true };

const taskkillFails = (): Promise<never> =>
  Promise.reject(Object.assign(new Error('taskkill exited 128'), { code: 128 }));

describe('terminateWindowsTree', () => {
  test('resolves on the first read that shows the tree gone, whatever taskkill exited with', async () => {
    const root = row(10, 1, 100);
    for (const taskkill of [async () => undefined, taskkillFails]) {
      const stop = scripted([listing(200, [root]), listing(300, [])], taskkill);
      await terminateWindowsTree(10, unheld, stop.deps);
      expect(stop.taskkilled).toEqual([10]);
      expect(stop.killed).toEqual([]);
      // One read before taskkill, one after; no wait.
      expect([stop.reads(), stop.elapsed()]).toEqual([2, 0]);
    }
  });

  test('waits for members that refuse a kill while terminating, and resolves once they leave', async () => {
    const root = row(10, 1, 100);
    const child = row(11, 10, 150);
    const other = row(12, 10, 160);
    // Both stay listed for more reads than a bound on attempts would allow, refusing the
    // kill with EPERM, as the compiled Pi plugin's members did in CI.
    const lingering = Array.from({ length: 8 }, () => listing(300, [child, other]));
    const stop = scripted(
      [listing(200, [root, child, other]), ...lingering, listing(400, [])],
      taskkillFails,
      eperm
    );
    await terminateWindowsTree(10, unheld, stop.deps);
    // Each is killed once, not once per read.
    expect(stop.killed).toEqual([11, 12]);
  });

  test('kills a child taskkill missed by its exact PID, and resolves once it is gone', async () => {
    const root = row(10, 1, 100);
    const child = row(11, 10, 150);
    const stop = scripted(
      [listing(200, [root, child]), listing(300, [child]), listing(400, [])],
      taskkillFails
    );
    await terminateWindowsTree(10, unheld, stop.deps);
    expect(stop.killed).toEqual([11]);
  });

  test('finds a child spawned during the stop, and rejects naming what never ends', async () => {
    const root = row(10, 1, 100);
    const late = row(12, 10, 250);
    // It refuses the kill with EPERM and stays listed past the deadline.
    const stop = scripted(
      [listing(200, [root]), listing(300, [late])],
      async () => undefined,
      eperm
    );
    await expect(terminateWindowsTree(10, unheld, stop.deps)).rejects.toThrow(
      'processes 12 (p12.exe) are still running after 1500 ms (kill() failed: EPERM'
    );
    expect(stop.killed).toEqual([12]);
    expect(stop.elapsed()).toBeGreaterThanOrEqual(1500);
  });

  test('never takes a process that reused a member PID, or its children, for the tree', async () => {
    const root = row(10, 1, 100);
    // The root is gone by 300; PID 10 is then reused, and the reuser starts a child.
    const reused = row(10, 1, 350);
    const reusersChild = row(13, 10, 360);
    const stop = scripted(
      [listing(200, [root]), listing(300, []), listing(400, [reused, reusersChild])],
      taskkillFails
    );
    await terminateWindowsTree(10, unheld, stop.deps);
    expect(stop.killed).toEqual([]);
  });

  test('keeps a child whose creation time cannot be read until its PID is gone', async () => {
    const root = row(10, 1, 100);
    const unreadable = row(11, 10, null);
    const stop = scripted(
      [listing(200, [root, unreadable]), listing(300, [unreadable]), listing(400, [])],
      taskkillFails
    );
    await terminateWindowsTree(10, unheld, stop.deps);
    expect(stop.killed).toEqual([11]);
  });

  test('resolves for a root already gone with nothing naming it as parent', async () => {
    const stop = scripted([listing(200, [row(99, 1, 100)])], taskkillFails);
    await terminateWindowsTree(10, unheld, stop.deps);
    expect(stop.taskkilled).toEqual([]);
  });

  test('rejects, killing nothing, when a root already gone is still named as a parent', async () => {
    const stop = scripted([listing(200, [row(11, 10, 150)])], taskkillFails);
    await expect(terminateWindowsTree(10, unheld, stop.deps)).rejects.toThrow(
      'its identity is unknown, and processes 11 (p11.exe) name it as their parent'
    );
    expect(stop.taskkilled).toEqual([]);
    expect(stop.killed).toEqual([]);
  });

  // A root that exited before the stop, its process object still held by its spawner, and
  // its console host still running: what a failed chat plugin left in Windows CI (7448).
  const exitedRoot = (pid: number) => (pid === 10 ? 100n : null);

  test('ends the descendants of a held root already gone by exact PID', async () => {
    const host = row(11, 10, 150, 'conhost.exe');
    const stop = scripted(
      [listing(200, [host]), listing(300, [])],
      taskkillFails,
      undefined,
      exitedRoot
    );
    await terminateWindowsTree(10, held, stop.deps);
    expect(stop.taskkilled).toEqual([]);
    expect(stop.killed).toEqual([11]);
  });

  test('leaves an orphan of an earlier holder of the PID alone', async () => {
    const stop = scripted([listing(200, [row(11, 10, 50)])], taskkillFails, undefined, exitedRoot);
    await terminateWindowsTree(10, held, stop.deps);
    expect(stop.killed).toEqual([]);
  });

  test('rejects, killing nothing, for a root it does not hold, even when the PID can be read', async () => {
    // The object holding PID 10 may be a later holder that also exited before the listing.
    const stop = scripted([listing(200, [row(11, 10, 150)])], taskkillFails, undefined, exitedRoot);
    await expect(terminateWindowsTree(10, unheld, stop.deps)).rejects.toThrow(
      'processes 11 (p11.exe) name it as their parent'
    );
    expect(stop.taskkilled).toEqual([]);
    expect(stop.killed).toEqual([]);
  });
});

describe.skipIf(process.platform !== 'win32')('readWindowsProcesses', () => {
  test('lists a child with this process as its parent and a creation time', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    if (child.pid === undefined) throw new Error('Fixture failed to spawn');
    const exited = once(child, 'exit');
    try {
      const { rows, takenAt } = readWindowsProcesses();
      const self = rows.find(entry => entry.pid === process.pid);
      const listed = rows.find(entry => entry.pid === child.pid);
      expect(listed?.parentPid).toBe(process.pid);
      expect(typeof self?.created).toBe('bigint');
      expect(typeof listed?.created).toBe('bigint');
      expect((listed?.created ?? 0n) >= (self?.created ?? 0n)).toBe(true);
      expect(takenAt >= (listed?.created ?? 0n)).toBe(true);
    } finally {
      child.kill();
      await exited;
    }
  });
});

// The real case: a root that exits before its stop leaves a child running, which
// `taskkill /T` can no longer reach through the root. The stop must not report it stopped.
describe.skipIf(process.platform !== 'win32')('terminateWindowsTree on real processes', () => {
  test(
    'rejects when the root exited before the stop and its child still runs',
    async () => {
      // PowerShell starts the child, as bash or a plugin would: a child a Bun root started
      // ended with that root in this fixture, so it could not show the orphan.
      const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
      const script = [
        `$p = Start-Process -PassThru -WindowStyle Hidden -FilePath '${process.execPath}' -ArgumentList '-e "setInterval(() => {}, 1000)"'`,
        '[Console]::Out.WriteLine($p.Id)',
        'Start-Sleep -Seconds 60',
      ].join('; ');
      const root = spawn(
        join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        // Encoded, so Windows argument quoting cannot alter the quotes inside it.
        [
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(script, 'utf16le').toString('base64'),
        ],
        { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
      );
      if (root.pid === undefined) throw new Error('Fixture failed to spawn');
      const [line] = (await once(root.stdout, 'data')) as [Buffer];
      const childPid = Number(line.toString().trim());
      expect(Number.isSafeInteger(childPid) && childPid > 0).toBe(true);
      try {
        // The root alone ends, by its exact PID; its child keeps running.
        const exited = once(root, 'exit');
        process.kill(root.pid);
        await exited;
        // Read from the table, not signal 0, which can misreport a process gone (5216).
        expect(readWindowsProcesses().rows.find(entry => entry.pid === childPid)?.parentPid).toBe(
          root.pid
        );

        // The child must be among the claimants named, not the only one: another process
        // of the PowerShell root, likely its console host, can outlive it as well.
        const stop = await terminateWindowsTree(root.pid, unheld).then(
          () => new Error('the stop resolved'),
          (error: unknown) => error
        );
        const claimants = /processes (.+) name it as their parent/.exec(String(stop))?.[1] ?? '';
        const pids = [...claimants.matchAll(/(\d+)(?: \([^)]*\))?(?:, |$)/g)];
        expect(pids.map(match => match[1])).toContain(String(childPid));
      } finally {
        try {
          process.kill(childPid);
        } catch {
          // Already gone.
        }
      }
    },
    DEFAULT_TEST_TIMEOUT_MS
  );
});
