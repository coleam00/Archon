// @archon-test-windows
import { describe, expect, spyOn, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { confirmProcessGroupsGone, processHasExited } from './plugin-process';
import { findableCommand, type OwnedTree, spawnOwnedTree } from './owned-tree';
import { trackTempRoots } from './test-utils';

async function until(label: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function shell(script: string): OwnedTree {
  return spawnOwnedTree('/bin/sh', ['-c', script], { stdio: ['pipe', 'pipe', 'pipe'] });
}

/** The first line the tree's command writes, as a number: the pid of a child it started. */
async function firstPid(tree: OwnedTree): Promise<number> {
  const stdout = tree.child.stdout;
  if (!stdout) throw new Error('no stdout');
  const [data] = (await once(stdout, 'data')) as [Buffer];
  return Number(String(data).trim().split('\n')[0]);
}

function killIfAlive(pid: number | undefined): void {
  if (pid !== undefined && !processHasExited(pid)) process.kill(pid, 'SIGKILL');
}

describe.skipIf(process.platform === 'win32')('spawnOwnedTree on POSIX', () => {
  test.each([
    ['exit 7', [7, null]],
    ['exit 137', [137, null]],
    ['kill -TERM $$', [null, 'SIGTERM']],
    ['kill -KILL $$', [null, 'SIGKILL']],
  ] as const)('reports the command own exit for %p', async (script, expected) => {
    const tree = shell(script);
    try {
      expect(await once(tree.child, 'exit')).toEqual([...expected]);
    } finally {
      tree.release();
    }
  });

  test('passes stdin and stdout straight through', async () => {
    const tree = spawnOwnedTree('cat', [], { stdio: ['pipe', 'pipe', 'pipe'] });
    // Listened for before the output is read: `exit` does not wait for it.
    const exited = once(tree.child, 'exit');
    try {
      tree.child.stdin?.end('through the tree\n');
      const [data] = (await once(tree.child.stdout!, 'data')) as [Buffer];
      expect(String(data)).toBe('through the tree\n');
      expect(await exited).toEqual([0, null]);
    } finally {
      tree.release();
    }
  });

  test('a command that cannot start fails as spawn does', async () => {
    const tree = spawnOwnedTree('/nonexistent/archon-owned-tree', [], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const [error] = (await once(tree.child, 'error')) as [NodeJS.ErrnoException];
    expect(error.code).toBe('ENOENT');
    expect(await tree.stop()).toBe(false);
  });

  test('stops a child the command left running after it exited and was reaped', async () => {
    const tree = shell('sleep 30 >/dev/null 2>&1 & echo $!');
    let leftover: number | undefined;
    try {
      leftover = await firstPid(tree);
      // Output closes while the keeper still holds the group.
      await once(tree.child, 'close');
      expect(processHasExited(leftover)).toBe(false);
      expect(await tree.stop('SIGKILL')).toBe(true);
      expect(processHasExited(leftover)).toBe(true);
      await confirmProcessGroupsGone([tree.child.pid!], 2000);
    } finally {
      killIfAlive(leftover);
    }
  });

  test('catches children the command starts while the stop is under way', async () => {
    // Bounded, so a failed stop cannot leave an endless fork loop behind.
    const tree = shell(
      'i=0; while [ $i -lt 200 ]; do sleep 30 >/dev/null 2>&1 & echo $!; i=$((i+1)); done; wait'
    );
    const leader = tree.child.pid!;
    try {
      await firstPid(tree);
      expect(await tree.stop('SIGKILL')).toBe(true);
      await confirmProcessGroupsGone([leader], 2000);
    } finally {
      if (!processHasExited(leader)) process.kill(-leader, 'SIGKILL');
    }
  });

  test('SIGTERM reaches every member once and leaves the tree owned', async () => {
    const tree = shell('sleep 30 >/dev/null 2>&1 & echo $!; trap "exit 5" TERM; wait');
    let leftover: number | undefined;
    try {
      leftover = await firstPid(tree);
      const exited = once(tree.child, 'exit');
      expect(await tree.stop('SIGTERM')).toBe(true);
      expect(await exited).toEqual([5, null]);
      await until('the child to take SIGTERM', () => processHasExited(leftover!));
      expect(await tree.stop('SIGKILL')).toBe(true);
    } finally {
      killIfAlive(leftover);
    }
  });

  test('release ends ownership and leaves what is still running alone', async () => {
    const tree = shell('sleep 30 >/dev/null 2>&1 & echo $!');
    // Listened for before the output is read: `exit` does not wait for it.
    const exited = once(tree.child, 'exit');
    let leftover: number | undefined;
    try {
      leftover = await firstPid(tree);
      await exited;
      tree.release();
      await expect(tree.stop()).rejects.toThrow('no longer owned');
      expect(processHasExited(leftover)).toBe(false);
    } finally {
      killIfAlive(leftover);
    }
  });

  /** The keeper of the group `leader` leads, found by its group and its fixed argv0. */
  function keeperOf(leader: number): number {
    const listing = Bun.spawnSync(['/bin/ps', '-A', '-o', 'pid=,pgid=,args=']).stdout.toString();
    for (const line of listing.split('\n')) {
      const [pid, pgid] = line.trim().split(/\s+/).map(Number);
      if (pgid === leader && line.includes('archon-keeper')) return pid;
    }
    throw new Error(`no keeper in group ${String(leader)}`);
  }

  test('with its keeper killed, a running command is still stopped through its own group', async () => {
    const tree = shell('sleep 30 >/dev/null 2>&1 & echo $!; sleep 30');
    let leftover: number | undefined;
    try {
      leftover = await firstPid(tree);
      process.kill(keeperOf(tree.child.pid!), 'SIGKILL');
      await once(tree.child.stdio[3]!, 'end');
      const exited = once(tree.child, 'exit');
      expect(await tree.stop('SIGKILL')).toBe(true);
      expect(await exited).toEqual([null, 'SIGKILL']);
      await until('the leftover to end', () => processHasExited(leftover!));
    } finally {
      killIfAlive(leftover);
      if (!processHasExited(tree.child.pid!)) process.kill(-tree.child.pid!, 'SIGKILL');
    }
  });

  test('with its keeper killed and the command exited, a stop signals nothing', async () => {
    // The group id may already belong to another process once the command was reaped.
    const tree = shell('sleep 30 >/dev/null 2>&1 & echo $!; read -r _');
    let leftover: number | undefined;
    const kill = spyOn(process, 'kill');
    try {
      leftover = await firstPid(tree);
      process.kill(keeperOf(tree.child.pid!), 'SIGKILL');
      await once(tree.child.stdio[3]!, 'end');
      const exited = once(tree.child, 'exit');
      tree.child.stdin?.end();
      await exited;
      kill.mockClear();
      await expect(tree.stop()).rejects.toThrow('can no longer be reached');
      expect(kill.mock.calls.filter(([pid]) => pid < 0)).toEqual([]);
      expect(processHasExited(leftover)).toBe(false);
    } finally {
      kill.mockRestore();
      killIfAlive(leftover);
    }
  });
});

test('the tree ends when its owner dies', async () => {
  // The owner is the subject: a separate process that is killed without any cleanup.
  const idle = `setInterval(() => {}, 1000);`;
  const command = `const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(idle)}], { stdio: 'ignore' }); console.log(process.pid + ' ' + c.pid); ${idle}`;
  const owner = spawn(
    process.execPath,
    [
      '-e',
      `const { spawnOwnedTree } = await import(${JSON.stringify(require.resolve('./owned-tree'))});
       const tree = spawnOwnedTree(process.execPath, ['-e', ${JSON.stringify(command)}], { stdio: ['ignore', 'pipe', 'inherit'], windowsJob: true });
       tree.child.stdout.on('data', data => process.stdout.write(String(data)));
       ${idle}`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
  let pids: number[] = [];
  try {
    const [data] = (await once(owner.stdout, 'data')) as [Buffer];
    pids = String(data).trim().split(/\s+/).map(Number);
    expect(pids).toHaveLength(2);
    expect(pids.some(processHasExited)).toBe(false);
    owner.kill('SIGKILL');
    await until('the owned tree to end', () => pids.every(processHasExited));
  } finally {
    owner.kill('SIGKILL');
    for (const pid of pids) killIfAlive(pid);
  }
});

describe.skipIf(process.platform === 'win32')('the environment of an owned command', () => {
  test('keeps a variable whose name no shell can hold, and never as an argument', async () => {
    const tree = spawnOwnedTree('/usr/bin/env', [], {
      env: { 'npm_config_@scope:registry': 'a b', PLAIN: '1' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = (await new Response(Readable.toWeb(tree.child.stdout!) as never).text()).split(
      '\n'
    );
    tree.release();
    expect(tree.child.spawnargs.join('\n')).not.toContain('a b');
    expect(lines).toContain('npm_config_@scope:registry=a b');
    expect(lines).toContain('PLAIN=1');
  });
});

describe.skipIf(process.platform !== 'win32')('a Windows tree held in a job', () => {
  const sleeper = `setInterval(() => {}, 1000)`;
  // The root waits for its owner, as a provider host does, then starts a child that starts a
  // grandchild and exits. Only the job still connects the grandchild to the root.
  const middle = `const g = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(sleeper)}], { stdio: 'ignore', detached: true }); g.unref(); require('fs').writeSync(1, g.pid + '\\n'); process.exit(0)`;
  const root = `process.stdin.once('data', () => { const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(middle)}], { stdio: ['ignore', 'inherit', 'inherit'] }); c.on('exit', () => process.exit(0)); })`;

  /** A tree whose root and middle process exited, and the grandchild they left. */
  async function orphaned(): Promise<{ tree: OwnedTree; grandchild: number }> {
    const tree = spawnOwnedTree(process.execPath, ['-e', root], {
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsJob: true,
    });
    const exited = once(tree.child, 'exit');
    const pid = firstPid(tree);
    tree.child.stdin.write('go\n');
    const grandchild = await pid;
    await exited;
    return { tree, grandchild };
  }

  test('names and ends a process whose own parent and whose root both exited', async () => {
    const { tree, grandchild } = await orphaned();
    try {
      expect(await tree.members()).toEqual([{ pid: grandchild }]);
      expect(await tree.stop()).toBe(true);
      expect(await tree.members()).toEqual([]);
      // A process that is ending still answers to its PID for a moment.
      await until('the grandchild to end', () => processHasExited(grandchild));
    } finally {
      killIfAlive(grandchild);
      tree.release();
    }
  });

  test('release leaves what is still running alone', async () => {
    const { tree, grandchild } = await orphaned();
    try {
      tree.release();
      // Closing a kill-on-close job ends its members within milliseconds.
      await Bun.sleep(500);
      expect(processHasExited(grandchild)).toBe(false);
      await expect(tree.stop()).rejects.toThrow('no longer owned');
    } finally {
      killIfAlive(grandchild);
    }
  });
});

describe('findableCommand', () => {
  const trackTempRoot = trackTempRoots();

  test('reads the search path from an env that spells its key Path, as the spawn does', () => {
    const bin = trackTempRoot(mkdtempSync(join(tmpdir(), 'findable-bin-')));
    const empty = trackTempRoot(mkdtempSync(join(tmpdir(), 'findable-empty-')));
    const name = process.platform === 'win32' ? 'archon-probe.cmd' : 'archon-probe';
    writeFileSync(join(bin, name), process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n');
    chmodSync(join(bin, name), 0o755);
    expect(findableCommand('archon-probe', { env: { Path: bin } })).toBe(true);
    expect(findableCommand('archon-probe', { env: { Path: empty } })).toBe(false);
  });
});
