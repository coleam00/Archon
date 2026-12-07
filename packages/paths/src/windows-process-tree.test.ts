import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { DEFAULT_TEST_TIMEOUT_MS } from './test-utils';
import {
  parseWindowsProcessListing,
  terminateWindowsTree,
  type WindowsProcessListing,
  type WindowsProcessRow,
  type WindowsTreeStopDeps,
} from './windows-process-tree';

const row = (pid: number, parentPid: number, created: number): WindowsProcessRow => ({
  pid,
  parentPid,
  created: BigInt(created),
});
const listing = (takenAt: number, rows: WindowsProcessRow[]): WindowsProcessListing => ({
  takenAt: BigInt(takenAt),
  rows,
});

/** A stop against scripted listings, recording every taskkill and kill. */
function scripted(listings: WindowsProcessListing[], taskkill: () => Promise<unknown>) {
  const killed: number[] = [];
  const taskkilled: number[] = [];
  let next = 0;
  const deps: WindowsTreeStopDeps = {
    list: async () => listings[Math.min(next++, listings.length - 1)],
    taskkill: async pid => {
      taskkilled.push(pid);
      return taskkill();
    },
    kill: pid => {
      killed.push(pid);
    },
  };
  return { deps, killed, taskkilled };
}

const taskkillFails = (): Promise<never> =>
  Promise.reject(Object.assign(new Error('taskkill exited 128'), { code: 128 }));

describe('terminateWindowsTree', () => {
  test('resolves when the listing shows the tree gone, whatever taskkill exited with', async () => {
    const root = row(10, 1, 100);
    for (const taskkill of [async () => undefined, taskkillFails]) {
      const stop = scripted([listing(200, [root]), listing(300, [])], taskkill);
      await terminateWindowsTree(10, stop.deps);
      expect(stop.taskkilled).toEqual([10]);
      expect(stop.killed).toEqual([]);
    }
  });

  test('kills a child taskkill missed by its exact PID, and resolves once it is gone', async () => {
    const root = row(10, 1, 100);
    const child = row(11, 10, 150);
    const stop = scripted(
      [listing(200, [root, child]), listing(300, [child]), listing(400, [])],
      taskkillFails
    );
    await terminateWindowsTree(10, stop.deps);
    expect(stop.killed).toEqual([11]);
  });

  test('finds a child spawned during the stop, and rejects naming what never ends', async () => {
    const root = row(10, 1, 100);
    const late = row(12, 10, 250);
    const stop = scripted([listing(200, [root]), listing(300, [late])], async () => undefined);
    await expect(terminateWindowsTree(10, stop.deps)).rejects.toThrow(
      'processes 12 are still running'
    );
    expect(stop.killed).toEqual([12, 12, 12, 12]);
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
    await terminateWindowsTree(10, stop.deps);
    expect(stop.killed).toEqual([]);
  });

  test('resolves for a root already gone with nothing naming it as parent', async () => {
    const stop = scripted([listing(200, [row(99, 1, 100)])], taskkillFails);
    await terminateWindowsTree(10, stop.deps);
    expect(stop.taskkilled).toEqual([]);
  });

  test('rejects, killing nothing, when a root already gone is still named as a parent', async () => {
    const stop = scripted([listing(200, [row(11, 10, 150)])], taskkillFails);
    await expect(terminateWindowsTree(10, stop.deps)).rejects.toThrow(
      'processes 11 name it as their parent'
    );
    expect(stop.taskkilled).toEqual([]);
    expect(stop.killed).toEqual([]);
  });
});

describe('parseWindowsProcessListing', () => {
  test('reads the listing script output and refuses any other shape', () => {
    expect(
      parseWindowsProcessListing(
        '{"takenAt":"300","rows":[{"pid":10,"parentPid":1,"created":"100"}]}'
      )
    ).toEqual(listing(300, [row(10, 1, 100)]));
    for (const json of ['null', '{"takenAt":3,"rows":[]}', '{"takenAt":"3","rows":[{"pid":"10"}]}'])
      expect(() => parseWindowsProcessListing(json)).toThrow('unexpected shape');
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
        `$p = Start-Process -PassThru -WindowStyle Hidden -FilePath '${process.execPath}' -ArgumentList '-e','setInterval(() => {}, 1000)'`,
        '[Console]::Out.WriteLine($p.Id)',
        'Start-Sleep -Seconds 60',
      ].join('; ');
      const root = spawn(
        join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', script],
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
        expect(() => process.kill(childPid, 0)).not.toThrow();

        await expect(terminateWindowsTree(root.pid)).rejects.toThrow(
          `processes ${String(childPid)} name it as their parent`
        );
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
