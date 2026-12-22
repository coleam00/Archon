// @archon-test-isolated
// @archon-test-scheduled
import { expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processHasExited, trackTempRoots } from '@archon/paths/test-utils';
import type { OwnedTree } from '@archon/paths/owned-tree';
import { endKeptTrees, forgetRunTrees, keepForRun } from './run-trees';
import {
  isSubprocessTimeout,
  recordNodeProcessTrees,
  runSubprocess,
  type RawSubprocessRejection,
} from './subprocess';

const trackTempRoot = trackTempRoots();
const posixOnly = process.platform === 'win32' ? test.skip : test;

async function waitUntil(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('Fixture did not reach the expected state');
    await Bun.sleep(10);
  }
}

function killFixture(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid fixture PID');
  if (!processHasExited(pid)) process.kill(pid, 'SIGKILL');
}

function fixtureDir(): string {
  return trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-detached-node-')));
}

function body(cmd: string, args: string[], timeout?: number): ReturnType<typeof runSubprocess> {
  return runSubprocess({ kind: 'host' }, cmd, args, {
    cwd: import.meta.dir,
    endTreeOnTimeout: true,
    retention: { standalone: true },
    env: {},
    timeout,
  });
}

async function failure(node: ReturnType<typeof runSubprocess>): Promise<RawSubprocessRejection> {
  try {
    await node;
  } catch (error) {
    return error as RawSubprocessRejection;
  }
  throw new Error('Expected command to fail');
}

posixOnly(
  'a detached node timeout confirms wrapper, child and grandchild absence',
  async () => {
    const dir = fixtureDir();
    const ready = join(dir, 'ready');
    // The grandchild ignores SIGTERM, so it outlives the deadline unless the timeout's
    // SIGKILL pass ends it; the PID checks below prove that it did.
    const grandchild = `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(ready)}, String(process.pid)); setTimeout(() => {}, 30000)`;
    const child = `const c = Bun.spawn([process.execPath, '-e', ${JSON.stringify(grandchild)}], {stdio: ['ignore', 'inherit', 'inherit']}); require('fs').writeFileSync(${JSON.stringify(join(dir, 'child'))}, String(process.pid)); await c.exited;`;
    const wrapper = `const c = Bun.spawn([process.execPath, '-e', ${JSON.stringify(child)}], {stdio: ['ignore', 'inherit', 'inherit']}); require('fs').writeFileSync(${JSON.stringify(join(dir, 'root'))}, String(process.pid)); await c.exited;`;
    const trees = recordNodeProcessTrees({ mode: 'detached-posix' });
    try {
      const error = await failure(body(process.execPath, ['-e', wrapper], 3000));
      expect(error).toMatchObject({ timedOut: true, code: null, signal: 'SIGTERM' });
      expect(isSubprocessTimeout(error)).toBe(true);
      expect(existsSync(ready)).toBe(true);
      // When a detached POSIX timeout rejects, every member of the node's process group has
      // exited (a zombie awaiting its reaper counts as exited), so no wait is needed here.
      for (const file of ['root', 'child', 'ready'])
        expect(processHasExited(Number(readFileSync(join(dir, file), 'utf8')))).toBe(true);
    } finally {
      trees.release();
      for (const file of ['root', 'child', 'ready']) {
        if (existsSync(join(dir, file))) killFixture(Number(readFileSync(join(dir, file), 'utf8')));
      }
    }
  },
  10000
);

posixOnly('direct execution preserves numeric exit 143 versus SIGTERM', async () => {
  const trees = recordNodeProcessTrees({ mode: 'detached-posix' });
  try {
    expect(await failure(body('/bin/bash', ['-c', 'exit 143']))).toMatchObject({
      code: 143,
      signal: null,
      timedOut: false,
    });
    expect(await failure(body('/bin/bash', ['-c', 'kill -TERM $$']))).toMatchObject({
      code: null,
      signal: 'SIGTERM',
      timedOut: false,
    });
  } finally {
    trees.release();
  }
});

posixOnly(
  'completed commands preserve success and leave nothing for a preparation to report',
  async () => {
    const trees = recordNodeProcessTrees({ mode: 'detached-posix' });
    try {
      const fresh = trees.prepareTermination();
      expect(await fresh.ready).toEqual([]);
      fresh.release();
      expect(await body('/bin/echo', ['ordinary success'])).toMatchObject({
        stdout: 'ordinary success\n',
        stderr: '',
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        const prepared = trees.prepareTermination();
        expect(prepared.groups).toEqual([]);
        expect(await prepared.ready).toEqual([]);
        prepared.release();
      }
    } finally {
      trees.prepareTermination().release();
      trees.release();
    }
    const fresh = recordNodeProcessTrees({ mode: 'detached-posix' });
    try {
      expect(await fresh.prepareTermination().ready).toEqual([]);
    } finally {
      fresh.prepareTermination().release();
      fresh.release();
    }
  }
);

posixOnly(
  'termination preparation stops live trees once and holds results until release',
  async () => {
    const dir = fixtureDir();
    const ready = join(dir, 'root');
    const trees = recordNodeProcessTrees({ mode: 'detached-posix' });
    let settled = false;
    const node = failure(
      body('/bin/bash', ['-c', `echo $$ > '${ready}'; exec /bin/sleep 30`])
    ).then(error => {
      settled = true;
      return error;
    });
    try {
      await waitUntil(() => existsSync(ready) && readFileSync(ready, 'utf8').trim() !== '');
      const pgid = Number(readFileSync(ready, 'utf8'));
      const prepared = trees.prepareTermination();
      expect(trees.prepareTermination()).toBe(prepared);
      expect(prepared.groups).toEqual([{ pgid, leaderReaped: false }]);
      await waitUntil(() => processHasExited(pgid));
      expect(settled).toBe(false);
      expect(await prepared.ready).toEqual([]);
      for (const options of [{ endTreeOnTimeout: true }, {}, { ownProcessGroup: true }] as const) {
        await expect(
          runSubprocess({ kind: 'host' }, '/bin/echo', ['blocked'], {
            cwd: dir,
            env: {},
            ...options,
            retention: { standalone: true },
          })
        ).rejects.toThrow('The run owner is terminating');
      }
      prepared.release();
      prepared.release();
      expect(await node).toMatchObject({ code: null, signal: 'SIGKILL' });
      expect((await body('/bin/echo', ['resumed'])).stdout).toBe('resumed\n');
    } finally {
      trees.prepareTermination().release();
      trees.release();
      if (existsSync(ready)) killFixture(Number(readFileSync(ready, 'utf8')));
      await node;
    }
  }
);

posixOnly(
  'releasing a controller hold never reopens an owner ended by a genuine signal',
  async () => {
    const trees = recordNodeProcessTrees({ mode: 'detached-posix' });
    try {
      const prepared = trees.prepareTermination();
      await trees.end();
      prepared.release();
      await expect(body('/bin/echo', ['blocked'])).rejects.toThrow('The run owner is terminating');
    } finally {
      trees.release();
    }
  }
);

posixOnly.each(['end', 'timeout', 'abort'] as const)(
  "a reaped root's leftover job is stopped through its keeper on %s",
  async mode => {
    const dir = fixtureDir();
    const ready = join(dir, 'pids');
    const trees = recordNodeProcessTrees({ mode: 'detached-posix' });
    const controller = new AbortController();
    const node = runSubprocess(
      { kind: 'host' },
      '/bin/bash',
      ['-c', `/bin/sleep 30 & echo "$$ $!" > '${ready}'`],
      {
        cwd: dir,
        env: {},
        endTreeOnTimeout: true,
        timeout: mode === 'timeout' ? 1000 : undefined,
        abortSignal: controller.signal,
        retention: { standalone: true },
      }
    );
    const result = node.catch((error: RawSubprocessRejection) => error);
    let job: number | undefined;
    try {
      await waitUntil(() => existsSync(ready) && readFileSync(ready, 'utf8').trim() !== '');
      const [root, child] = readFileSync(ready, 'utf8').trim().split(' ').map(Number);
      job = child;
      await waitUntil(() => processHasExited(root));
      // The root was reaped; Archon never signals its group id, the keeper does from inside.
      const signals = spyOn(process, 'kill');
      try {
        if (mode === 'end') {
          const prepared = trees.prepareTermination();
          expect(prepared.groups).toEqual([{ pgid: root, leaderReaped: false }]);
          expect(await prepared.ready).toEqual([]);
          await trees.end();
          prepared.release();
        } else {
          if (mode === 'abort') controller.abort();
          const error = await result;
          expect(error).toMatchObject(
            mode === 'timeout' ? { timedOut: true, signal: null } : { cancelled: true }
          );
          expect(error).not.toHaveProperty('treeSurvived');
        }
        expect(processHasExited(job)).toBe(true);
        expect(signals.mock.calls.filter(([pid]) => pid === -root)).toEqual([]);
      } finally {
        signals.mockRestore();
      }
    } finally {
      trees.prepareTermination().release();
      trees.release();
      if (job !== undefined) killFixture(job);
      await result;
    }
  },
  10000
);

posixOnly(
  'an escaped holder of a reaped root is reported and neither group is signalled',
  async () => {
    const dir = fixtureDir();
    const ready = join(dir, 'pids');
    // The root starts a holder in its own process group that keeps the node's output open,
    // then exits: the root's group is reaped and the holder is outside it.
    const wrapper = `const c = Bun.spawn(['/bin/sleep', '30'], {detached: true, stdio: ['ignore', 'inherit', 'inherit']}); require('fs').writeFileSync(${JSON.stringify(ready)}, process.pid + ' ' + c.pid); process.exit(0);`;
    const trees = recordNodeProcessTrees({ mode: 'detached-posix' });
    const node = body(process.execPath, ['-e', wrapper]).catch(
      (error: RawSubprocessRejection) => error
    );
    let holder: number | undefined;
    try {
      await waitUntil(() => existsSync(ready) && readFileSync(ready, 'utf8').trim() !== '');
      const [root, escaped] = readFileSync(ready, 'utf8').trim().split(' ').map(Number);
      holder = escaped;
      await waitUntil(() => processHasExited(root));
      const signals = spyOn(process, 'kill');
      try {
        const prepared = trees.prepareTermination();
        expect(prepared.groups).toEqual([{ pgid: root, leaderReaped: false }]);
        expect(await prepared.ready).toEqual([
          expect.stringContaining("still holds the node's output"),
        ]);
        expect(
          signals.mock.calls.filter(([pid]) => pid === -root || Math.abs(pid) === escaped)
        ).toEqual([]);
        expect(processHasExited(escaped)).toBe(false);
        prepared.release();
      } finally {
        signals.mockRestore();
      }
    } finally {
      trees.prepareTermination().release();
      trees.release();
      if (holder !== undefined) killFixture(holder);
      await node;
    }
  },
  10000
);

posixOnly(
  'a root ignoring SIGTERM past its grace is killed with its tree and reported',
  async () => {
    const dir = fixtureDir();
    const ready = join(dir, 'root');
    const trees = recordNodeProcessTrees({ mode: 'detached-posix' });
    const node = failure(
      body('/bin/bash', ['-c', `trap '' TERM; echo $$ > '${ready}'; exec /bin/sleep 30`], 1000)
    );
    try {
      await waitUntil(() => existsSync(ready) && readFileSync(ready, 'utf8').trim() !== '');
      const root = Number(readFileSync(ready, 'utf8'));
      const signals = spyOn(process, 'kill');
      try {
        const error = await node;
        expect(error).toMatchObject({ treeSurvived: true, signal: 'SIGKILL' });
        expect(isSubprocessTimeout(error)).toBe(false);
        expect(processHasExited(root)).toBe(true);
        expect(signals.mock.calls.filter(([pid]) => pid === -root)).toEqual([]);
      } finally {
        signals.mockRestore();
      }
    } finally {
      trees.release();
      if (existsSync(ready)) killFixture(Number(readFileSync(ready, 'utf8')));
      await node;
    }
  },
  10000
);

posixOnly('a detached recorder leaves probes in the owner group', async () => {
  const trees = recordNodeProcessTrees({ mode: 'detached-posix' });
  try {
    const ownerGroup = Bun.spawnSync(['/bin/ps', '-o', 'pgid=', '-p', String(process.pid)])
      .stdout.toString()
      .trim();
    const { stdout } = await runSubprocess(
      { kind: 'host' },
      '/bin/bash',
      ['-c', '/bin/ps -o pgid= -p $$'],
      {
        cwd: import.meta.dir,
        env: {},
        retention: { standalone: true },
      }
    );
    expect(stdout.trim()).toBe(ownerGroup);
    expect(trees.prepareTermination().groups).toEqual([]);
  } finally {
    trees.prepareTermination().release();
    trees.release();
  }
});

posixOnly(
  'a live command with work escaped to its own process group neither signals nor reports it',
  async () => {
    const dir = fixtureDir();
    const ready = join(dir, 'child');
    const wrapper = `const child = Bun.spawn(['/bin/sleep', '30'], {detached: true, stdio: ['ignore', 'ignore', 'ignore']}); require('fs').writeFileSync(${JSON.stringify(ready)}, String(child.pid)); await child.exited;`;
    const trees = recordNodeProcessTrees({ mode: 'detached-posix' });
    const node = failure(body(process.execPath, ['-e', wrapper]));
    let survivor: number | undefined;
    try {
      await waitUntil(() => existsSync(ready) && readFileSync(ready, 'utf8').trim() !== '');
      survivor = Number(readFileSync(ready, 'utf8'));
      const signals = spyOn(process, 'kill');
      try {
        const prepared = trees.prepareTermination();
        expect(await prepared.ready).toEqual([]);
        expect(signals.mock.calls.filter(([pid]) => Math.abs(pid) === survivor)).toEqual([]);
        expect(processHasExited(survivor)).toBe(false);
        prepared.release();
      } finally {
        signals.mockRestore();
      }
      expect(await node).toMatchObject({ signal: 'SIGKILL' });
    } finally {
      trees.prepareTermination().release();
      trees.release();
      if (survivor !== undefined) killFixture(survivor);
      await node;
    }
  }
);

// Windows has no process group to list, so only the process table can show a survivor. The
// platform is stubbed; `windows-process-tree.test.ts` covers reading the table.
test.each([
  { left: 'nothing', listings: [[]], held: undefined },
  { left: 'a job that ended before the run did', listings: [[41], []], held: undefined },
  {
    left: 'a job still running',
    listings: [[41], [41]],
    held: /process group 40 of node build .*41/,
  },
  { left: 'a table that cannot be read', listings: [], held: /process group 40 .*unreadable/ },
])('on Windows, a node whose root exited and left $left', async ({ listings, held }) => {
  const reads = [...listings];
  const tree: OwnedTree = {
    child: {} as OwnedTree['child'],
    stop: async () => false,
    members: async () => {
      const pids = reads.shift();
      if (pids === undefined) throw new Error('unreadable');
      return [...pids];
    },
    release: () => undefined,
  };
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    const node = { runId: 'windows-run', nodeId: 'build', pgid: 40, tree };
    await keepForRun({ ...node, killed: false, outputHeld: false });
    const unconfirmed = await endKeptTrees('windows-run');
    if (held === undefined) expect(unconfirmed).toEqual([]);
    else expect(unconfirmed).toEqual([expect.stringMatching(held)]);
  } finally {
    forgetRunTrees('windows-run');
    if (platform) Object.defineProperty(process, 'platform', platform);
  }
});
