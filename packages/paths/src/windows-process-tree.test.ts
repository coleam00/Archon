import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { DEFAULT_TEST_TIMEOUT_MS } from './test-utils';
import {
  readWindowsProcesses,
  terminateWindowsTree,
  toFileTime,
  WindowsProcessTree,
  type WindowsProcessListing,
  type WindowsProcessRow,
  type WindowsTreeStopDeps,
} from './windows-process-tree';

const row = (
  pid: number,
  parentPid: number,
  created: number | bigint | null,
  name = `p${String(pid)}.exe`
): WindowsProcessRow => ({
  pid,
  parentPid,
  name,
  created: created === null ? null : BigInt(created),
});
const listing = (takenAt: number | bigint, rows: WindowsProcessRow[]): WindowsProcessListing => ({
  takenAt: BigInt(takenAt),
  rows,
});

/**
 * A stop against scripted listings on a fake clock that only waits move, recording every
 * member it ends. `end` returns why it could not, as Windows refuses to open a process that
 * is terminating.
 */
function scripted(
  listings: WindowsProcessListing[],
  end: (pid: number) => string | undefined = () => undefined
) {
  const ended: number[] = [];
  let next = 0;
  let clock = 0;
  const deps: WindowsTreeStopDeps = {
    list: async () => listings[Math.min(next++, listings.length - 1)],
    end: member => {
      ended.push(member.pid);
      return end(member.pid);
    },
    now: () => clock,
    sleep: async ms => {
      clock += ms;
    },
  };
  return { deps, ended, reads: () => next, elapsed: () => clock };
}

const refused = (pid: number): string => `could not open process ${String(pid)}`;

describe('WindowsProcessTree.fromExitedRoot', () => {
  test('finds what the root left, and nothing of an earlier or later holder of its PID', () => {
    const tree = WindowsProcessTree.fromExitedRoot(10, listing(200, []), 100n);
    const first = listing(200, [
      row(10, 1, 190),
      row(20, 10, 90),
      row(21, 10, 150),
      row(22, 21, 160),
    ]);
    expect(tree.observe(first).map(({ pid }) => pid)).toEqual([21, 22]);
    // The PID's next holder starts a child of its own; 21 ended.
    const later = listing(300, [row(10, 1, 190), row(22, 21, 160), row(23, 10, 250)]);
    expect(tree.observe(later).map(({ pid }) => pid)).toEqual([22]);
    expect(tree.observe(listing(400, [row(10, 1, 190)]))).toEqual([]);
  });
});

describe('terminateWindowsTree', () => {
  test('ends the root and resolves on the first read that shows the tree gone', async () => {
    const stop = scripted([listing(200, [row(10, 1, 100)]), listing(300, [])]);
    await terminateWindowsTree(10, undefined, stop.deps);
    expect(stop.ended).toEqual([10]);
    expect(stop.reads()).toBe(2);
  });

  test('ends members that refuse while terminating once each, and resolves once they leave', async () => {
    const root = row(10, 1, 100);
    const child = row(11, 10, 150);
    const other = row(12, 10, 160);
    const lingering = Array.from({ length: 8 }, () => listing(300, [child, other]));
    const stop = scripted(
      [listing(200, [root, child, other]), ...lingering, listing(400, [])],
      refused
    );
    await terminateWindowsTree(10, undefined, stop.deps);
    expect(stop.ended).toEqual([10, 11, 12]);
  });

  test('finds a child spawned during the stop, and rejects naming what never ends', async () => {
    const root = row(10, 1, 100);
    const late = row(12, 10, 250);
    const stop = scripted([listing(200, [root]), listing(300, [late])], refused);
    await expect(terminateWindowsTree(10, undefined, stop.deps)).rejects.toThrow(
      /processes 12 \(p12\.exe, started .*\) are still running after 1500 ms \(could not open process 12\)/
    );
    expect(stop.ended).toEqual([10, 12]);
    expect(stop.elapsed()).toBeGreaterThanOrEqual(1500);
  });

  test('never takes a process that names a member PID but predates it for the tree', async () => {
    // csrss.exe and winlogon.exe of a fresh Windows session name an exited parent; a root
    // that reuses that PID must not end them.
    const root = row(10, 1, 100);
    const session = [row(20, 10, 0, 'csrss.exe'), row(21, 10, 0, 'winlogon.exe')];
    const stop = scripted([listing(200, [root, ...session]), listing(300, session)]);
    await terminateWindowsTree(10, undefined, stop.deps);
    expect(stop.ended).toEqual([10]);
  });

  test('never takes a process that reused a member PID, or its children, for the tree', async () => {
    const root = row(10, 1, 100);
    // The root is gone by 300; PID 10 is then reused, and the reuser starts a child.
    const reused = row(10, 1, 350);
    const reusersChild = row(13, 10, 360);
    const stop = scripted([
      listing(200, [root]),
      listing(300, []),
      listing(400, [reused, reusersChild]),
    ]);
    await terminateWindowsTree(10, undefined, stop.deps);
    expect(stop.ended).toEqual([10]);
  });

  test('never ends a child whose creation time cannot be read, and waits until its PID is gone', async () => {
    const root = row(10, 1, 100);
    const unreadable = row(11, 10, null);
    const stop = scripted([
      listing(200, [root, unreadable]),
      listing(300, [unreadable]),
      listing(400, []),
    ]);
    await terminateWindowsTree(10, undefined, stop.deps);
    expect(stop.ended).toEqual([10]);
  });

  test('resolves for a root already gone with nothing naming it as parent', async () => {
    const stop = scripted([listing(200, [row(99, 1, 100)])]);
    await terminateWindowsTree(10, undefined, stop.deps);
    expect(stop.ended).toEqual([]);
  });

  test('rejects, ending nothing, when a root already gone is named as a parent and its spawn time is unknown', async () => {
    const stop = scripted([listing(200, [row(11, 10, 150, 'winlogon.exe')])]);
    await expect(terminateWindowsTree(10, undefined, stop.deps)).rejects.toThrow(
      /processes 11 \(winlogon\.exe, started .*\) name it as their parent/
    );
    expect(stop.ended).toEqual([]);
  });

  test('with its spawn time, ends the children of a root already gone and leaves older claimants', async () => {
    const spawnedAt = 1_000;
    const floor = toFileTime(spawnedAt);
    const older = row(20, 10, floor - 1n, 'winlogon.exe');
    const child = row(11, 10, floor + 5n);
    const stop = scripted([listing(floor + 100n, [older, child]), listing(floor + 200n, [older])]);
    await terminateWindowsTree(10, spawnedAt, stop.deps);
    expect(stop.ended).toEqual([11]);
  });

  test('with its spawn time, resolves for a root already gone whose claimants all predate it', async () => {
    const spawnedAt = 1_000;
    const floor = toFileTime(spawnedAt);
    const stop = scripted([listing(floor + 100n, [row(20, 10, floor - 1n, 'csrss.exe')])]);
    await terminateWindowsTree(10, spawnedAt, stop.deps);
    expect(stop.ended).toEqual([]);
    expect(stop.reads()).toBe(1);
  });
});

describe.skipIf(process.platform !== 'win32')('readWindowsProcesses', () => {
  test('lists a child with this process as its parent and the time it was created', async () => {
    const spawnedAt = Date.now();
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
      // Created between the spawn and the listing, not merely ordered: a read that returns
      // zero for every process passes an ordering check and pins nothing.
      expect((listed?.created ?? 0n) >= toFileTime(spawnedAt)).toBe(true);
      expect(takenAt >= (listed?.created ?? 0n)).toBe(true);
    } finally {
      child.kill();
      await exited;
    }
  });
});

// The real case: a root that exits before its stop leaves a child running, which no walk
// from the live root can reach any more.
describe.skipIf(process.platform !== 'win32')('terminateWindowsTree on real processes', () => {
  /**
   * A cmd.exe root that starts a Bun child and exits by itself, leaving the child running.
   * Every wait here ends on an event the fixture is sure to get, a stdout line or stdout end,
   * and cmd's exit, so a slow machine makes it slower but never leaves it waiting forever.
   */
  async function orphanedChild(): Promise<{
    rootPid: number;
    childPid: number;
    spawnedAt: number;
  }> {
    // cmd starts the child, as bash or a plugin would: a child a Bun root started ended with
    // that root in this fixture, so it could not show the orphan. `start /b` hands the child
    // cmd's stdout, so the child prints its own PID. The script holds no `>`, which cmd would
    // read as a redirect.
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const child = `"${process.execPath}" -e "console.log(process.pid);setInterval(function(){},1000)"`;
    const spawnedAt = Date.now();
    const root = spawn(
      join(systemRoot, 'System32', 'cmd.exe'),
      // Verbatim, so Windows argument quoting cannot alter the quotes cmd reads; /s strips
      // only the outer pair.
      ['/d', '/s', '/c', `"start "" /b ${child}"`],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, windowsVerbatimArguments: true }
    );
    // Registered at spawn, so neither the exit nor a spawn error can pass unseen.
    const exited = once(root, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
    let childPid: number | undefined;
    try {
      const [pid, [code]] = await Promise.all([
        firstLine(root.stdout).then(line => {
          if (line === undefined) {
            throw new Error(
              `cmd.exe ${String(root.pid)} closed stdout without printing the child PID (exit ${String(root.exitCode)})`
            );
          }
          const parsed = Number(line.trim());
          if (!Number.isSafeInteger(parsed) || parsed <= 0) {
            throw new Error(
              `cmd.exe ${String(root.pid)} printed ${JSON.stringify(line)}, not a PID`
            );
          }
          childPid = parsed;
          return parsed;
        }),
        exited,
      ]);
      if (code !== 0) throw new Error(`cmd.exe ${String(root.pid)} exited ${String(code)}`);
      // Read from the table, not signal 0, which can misreport a process gone (5216).
      const listed = readWindowsProcesses().rows.find(entry => entry.pid === pid);
      if (listed === undefined || listed.parentPid !== root.pid) {
        throw new Error(
          `child ${String(pid)} is listed with parent ${String(listed?.parentPid)}, not cmd.exe ${String(root.pid)}`
        );
      }
      return { rootPid: listed.parentPid, childPid: pid, spawnedAt };
    } catch (error) {
      if (childPid !== undefined) endQuietly(childPid);
      // A no-op once cmd has exited: the handle, not the PID, names it, so nothing reuses it.
      root.kill();
      throw error;
    }
  }

  /** The first line of `stream`, or undefined when it ends without one. */
  async function firstLine(stream: Readable): Promise<string | undefined> {
    let text = '';
    for await (const chunk of stream) {
      text += String(chunk);
      const end = text.indexOf('\n');
      if (end !== -1) return text.slice(0, end);
    }
    return undefined;
  }

  function endQuietly(pid: number): void {
    try {
      process.kill(pid);
    } catch {
      // Already gone.
    }
  }

  test(
    'rejects when the root exited before the stop, its child still runs, and its spawn time is unknown',
    async () => {
      const { rootPid, childPid } = await orphanedChild();
      try {
        // The root's own conhost.exe may still be listed beside the child, so the child is
        // looked for among the processes the refusal names.
        const refusal = await terminateWindowsTree(rootPid).then(
          () => undefined,
          (error: unknown) => (error as Error).message
        );
        expect(refusal).toMatch(
          new RegExp(
            `its root was already gone, and processes .*\\b${String(childPid)} \\(bun\\.exe, started .* name it as their parent`
          )
        );
      } finally {
        endQuietly(childPid);
      }
    },
    DEFAULT_TEST_TIMEOUT_MS
  );

  test(
    'ends the child of a root that exited before the stop, given the root spawn time',
    async () => {
      const { rootPid, childPid, spawnedAt } = await orphanedChild();
      try {
        await terminateWindowsTree(rootPid, spawnedAt);
        expect(readWindowsProcesses().rows.some(entry => entry.pid === childPid)).toBe(false);
      } finally {
        endQuietly(childPid);
      }
    },
    DEFAULT_TEST_TIMEOUT_MS
  );
});
