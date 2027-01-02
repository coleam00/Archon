// @archon-test-isolated
import { describe, expect, it, setSystemTime, spyOn, test } from 'bun:test';
import * as childProcess from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import * as git from '@archon/git';
import { spawnOwnedTree } from '@archon/paths/owned-tree';
import * as processTools from '@archon/paths/plugin-process';
import * as windowsTree from '@archon/paths/windows-process-tree';
import { dockerExecPrefix } from '@archon/provider-contract';
import { bashInvocation } from './bash-invocation';
import { registerSecret } from '@archon/paths/credential-redaction';
import { processHasExited, trackTempRoots } from '@archon/paths/test-utils';
import { forgetRunTrees, keepForRun } from './run-trees';
import {
  buildSubprocessDockerArgs,
  execOwnedProcessGroup,
  containerCommandName,
  endRunProcessTrees,
  isSubprocessTimeout,
  NODE_OUTPUT_MAX_BYTES,
  recordNodeProcessTrees,
  runSubprocess,
  type RawSubprocessRejection,
} from './subprocess';

const trackTempRoot = trackTempRoots();
const posixOnly = process.platform === 'win32' ? test.skip : test;
/** A small output limit, so proving the limit never takes a 64 MiB write. */
const TEST_OUTPUT_LIMIT = 64 * 1024;

test('a node may write 64 MiB to each stream by default', () => {
  expect(NODE_OUTPUT_MAX_BYTES).toBe(64 * 1024 * 1024);
});

posixOnly('an owned probe group reports a surviving tree even after root success', async () => {
  const child = Object.defineProperties(new childProcess.ChildProcess(), {
    pid: { value: 424242 },
    stdin: { value: null },
    stdout: { value: null },
    stderr: { value: null },
    stdio: { value: [] },
  });
  const spawn = spyOn(childProcess, 'spawn').mockReturnValue(child);
  const kill = spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('cannot confirm process group stopped'), { code: 'EIO' });
  });
  try {
    const pending = execOwnedProcessGroup('mock-probe', [], {
      cwd: import.meta.dir,
      env: {},
      maxBuffer: NODE_OUTPUT_MAX_BYTES,
    }).then(
      () => undefined,
      (error: unknown) => error as RawSubprocessRejection
    );
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
    const failure = await pending;
    expect(failure?.treeSurvived).toBe(true);
    expect(failure && isSubprocessTimeout(failure)).toBe(false);
  } finally {
    kill.mockRestore();
    spawn.mockRestore();
  }
});

/**
 * The Windows process table showing `pids`: the root of the stubbed tree, or children of it.
 * They started as the first read began and stay for `reads` reads, always by default. Each read takes 2 s on a clock the caller
 * restores with `setSystemTime()`, so the wait for them to leave ends without passing.
 */
function listsWindowsProcesses(pids: readonly number[], reads = Infinity) {
  let read = 0;
  let created: bigint | undefined;
  return spyOn(windowsTree, 'readWindowsProcesses').mockImplementation(() => {
    const startedAt = (created ??= windowsTree.toFileTime(Date.now()));
    setSystemTime(new Date(Date.now() + 2000));
    const listed = read++ < reads ? pids : [];
    return {
      takenAt: windowsTree.toFileTime(Date.now()),
      rows: listed.map(pid => ({ pid, parentPid: 424242, name: 'node.exe', created: startedAt })),
    };
  });
}

/** What a run's end reports of a Windows node whose root exited and left process 77 listed. */
async function endWindowsLeftover(reads?: number): Promise<{ left: string[]; read: number }> {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const child = Object.defineProperties(new childProcess.ChildProcess(), {
    pid: { value: 424242 },
    exitCode: { value: 0 },
  });
  const spawn = spyOn(childProcess, 'spawn').mockReturnValue(child);
  const table = listsWindowsProcesses([77], reads);
  setSystemTime(new Date('2027-01-01T18:49:40.123Z'));
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  const run = { runId: 'windows-leftover', nodeId: 'build' };
  try {
    const tree = spawnOwnedTree('mock-node', [], { stdio: ['ignore', 'pipe', 'pipe'] });
    await keepForRun({ ...run, pgid: 424242, tree, killed: false, outputHeld: false });
    return { left: await endRunProcessTrees(run.runId), read: table.mock.calls.length };
  } finally {
    forgetRunTrees(run.runId);
    Object.defineProperty(process, 'platform', platform);
    table.mockRestore();
    spawn.mockRestore();
    setSystemTime();
  }
}

test('a Windows leftover that is only exiting is confirmed gone at the run end', async () => {
  // Listed when the node ended and once more at the run's end, then gone.
  expect(await endWindowsLeftover(2)).toEqual({ left: [], read: 3 });
});

test('a Windows leftover still listed after the wait is reported with its pid, program and start time', async () => {
  const { left, read } = await endWindowsLeftover();
  expect(left).toEqual([
    'process group 424242 of node build (its root exited, and the tree can no longer be reached: 77 (node.exe, started 2027-01-01T18:49:40.123Z))',
  ]);
  // Read as the node ended, then more than once while the run's end waited.
  expect(read).toBeGreaterThan(2);
});

test.each([
  { exit: 'running', terminationFails: false, left: [] },
  { exit: 'running', terminationFails: true, left: [424242] },
  { exit: 'code', terminationFails: false, left: [] },
  { exit: 'code', terminationFails: false, left: [77] },
  { exit: 'signal', terminationFails: false, left: [] },
  { exit: 'signal', terminationFails: false, left: [77] },
])('ending Windows node trees: %j', async ({ exit, terminationFails, left }) => {
  const exited = exit !== 'running';
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const child = Object.defineProperties(new childProcess.ChildProcess(), {
    pid: { value: 424242 },
    stdin: { value: null },
    stdout: { value: null },
    stderr: { value: null },
  });
  const spawn = spyOn(childProcess, 'spawn').mockReturnValue(child);
  const terminate = spyOn(processTools, 'stopOwnedGroup').mockImplementation(async () => {
    if (terminationFails) throw new Error('termination failed');
  });
  const table = listsWindowsProcesses(left);
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  const trees = recordNodeProcessTrees();
  const run = () =>
    runSubprocess({ kind: 'host' }, 'mock-node', [], {
      cwd: import.meta.dir,
      env: {},
      retention: { standalone: true },
    });
  const pending = run();
  try {
    if (exited) {
      Object.defineProperty(child, exit === 'code' ? 'exitCode' : 'signalCode', {
        value: exit === 'code' ? 0 : 'SIGTERM',
      });
      child.emit('exit', child.exitCode, child.signalCode);
    }

    const reason = exited
      ? 'its root exited, and the tree can no longer be reached'
      : 'termination failed';
    expect(await trees.end()).toEqual(
      left.map(pid =>
        expect.stringContaining(`process group 424242 (${reason}: ${String(pid)} (node.exe`)
      )
    );
    if (exited) {
      expect(terminate).not.toHaveBeenCalled();
    } else
      expect(terminate).toHaveBeenCalledWith(
        expect.objectContaining({ pid: 424242 }),
        expect.any(Number)
      );

    await expect(run()).rejects.toThrow(
      'The run owner is terminating; node subprocess not started'
    );
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    child.emit('close', 0, null);
    trees.release();
    await pending;
    Object.defineProperty(process, 'platform', platform);
    table.mockRestore();
    terminate.mockRestore();
    spawn.mockRestore();
    setSystemTime();
  }
});

test.each([false, true])(
  'ending a live Windows root after an older root with the same PID closes (termination fails: %j)',
  async terminationFails => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const children = Array.from({ length: 2 }, () =>
      Object.defineProperties(new childProcess.ChildProcess(), {
        pid: { value: 424242 },
        stdin: { value: null },
        stdout: { value: null },
        stderr: { value: null },
      })
    );
    const [older, live] = children;
    const spawn = spyOn(childProcess, 'spawn').mockReturnValueOnce(older).mockReturnValueOnce(live);
    const terminate = spyOn(processTools, 'stopOwnedGroup').mockImplementation(async () => {
      if (terminationFails) throw new Error('termination failed');
    });
    const table = listsWindowsProcesses(terminationFails ? [424242] : []);
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const trees = recordNodeProcessTrees();
    const pending: ReturnType<typeof runSubprocess>[] = [];
    const run = () =>
      runSubprocess({ kind: 'host' }, 'mock-node', [], {
        cwd: import.meta.dir,
        env: {},
        retention: { standalone: true },
      });
    try {
      pending.push(run());
      Object.defineProperty(older, 'exitCode', { value: 0 });
      older.emit('exit', 0, null);
      pending.push(run());
      older.emit('close', 0, null);
      await pending[0];
      expect(spawn).toHaveBeenCalledTimes(2);

      expect(await trees.end()).toEqual(
        terminationFails
          ? [expect.stringContaining('process group 424242 (termination failed: 424242 (node.exe')]
          : []
      );
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(terminate).toHaveBeenCalledWith(
        expect.objectContaining({ pid: 424242 }),
        expect.any(Number)
      );
    } finally {
      for (const child of children) child.emit('close', 0, null);
      trees.release();
      await Promise.all(pending);
      Object.defineProperty(process, 'platform', platform);
      table.mockRestore();
      terminate.mockRestore();
      spawn.mockRestore();
      setSystemTime();
    }
  }
);

function runHostBash(script: string, timeout?: number): ReturnType<typeof runSubprocess> {
  const invocation = bashInvocation(script);
  return runSubprocess({ kind: 'host' }, git.resolveBashPath(), invocation.args, {
    input: invocation.input,
    cwd: import.meta.dir,
    timeout,
    env: {},
    retention: { standalone: true },
  });
}

async function waitUntil(label: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>(resolve => setTimeout(resolve, 25));
  }
}

posixOnly('ending recorded node trees ends the in-flight node and its descendants', async () => {
  const pidFile = join(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-node-tree-'))), 'pid');
  const trees = recordNodeProcessTrees();
  try {
    const node = runHostBash(`/bin/sleep 30 & echo $! > '${pidFile}'; wait`);
    const settled = node.then(
      () => 'resolved',
      () => 'rejected'
    );
    await waitUntil(
      'the descendant pid',
      () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== ''
    );
    const descendant = Number(readFileSync(pidFile, 'utf8'));

    expect(await trees.end()).toEqual([]);

    expect(processHasExited(descendant)).toBe(true);
    trees.release();
    expect(await settled).toBe('rejected');
  } finally {
    trees.release();
  }
});

posixOnly('a node whose root exited stays endable while its job holds the output', async () => {
  const pidFile = join(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-node-tree-'))), 'pid');
  const trees = recordNodeProcessTrees();
  try {
    const node = runHostBash(`/bin/sleep 30 & echo $! > '${pidFile}'`);
    const settled = node.then(
      () => 'settled',
      () => 'settled'
    );
    await waitUntil(
      'the descendant pid',
      () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== ''
    );
    const descendant = Number(readFileSync(pidFile, 'utf8'));

    expect(await trees.end()).toEqual([]);

    expect(processHasExited(descendant)).toBe(true);
    trees.release();
    expect(await settled).toBe('settled');
  } finally {
    trees.release();
  }
});

/** Whether a keeper still holds the group `pgid`: its argv0 and the group it holds. */
function keeperHolds(pgid: number): boolean {
  const ps = Bun.spawnSync(['/bin/ps', '-A', '-o', 'pgid=,args=']);
  return ps.stdout
    .toString()
    .split('\n')
    .some(line => {
      const [group] = line.trim().split(/\s+/);
      return Number(group) === pgid && line.includes('archon-keeper');
    });
}

posixOnly('a node that completes releases its tree and leaves its job running', async () => {
  const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-node-tree-')));
  const pidFile = join(dir, 'pid');
  const jobFile = join(dir, 'job');
  const release = join(dir, 'release');
  const trees = recordNodeProcessTrees();
  let job: number | undefined;
  try {
    // The job leaves the node's output, so the node completes while its group lives on.
    const node = runHostBash(
      `/bin/sleep 30 >/dev/null 2>&1 & echo $! > '${jobFile}'; echo $$ > '${pidFile}'; ` +
        `while [ ! -e '${release}' ]; do /bin/sleep 0.05; done`
    );
    await waitUntil(
      'the node pid',
      () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== ''
    );
    const root = Number(readFileSync(pidFile, 'utf8'));
    job = Number(readFileSync(jobFile, 'utf8'));
    expect(keeperHolds(root)).toBe(true);

    writeFileSync(release, '');
    await node;

    await waitUntil('the keeper to exit', () => !keeperHolds(root));
    expect(processHasExited(job)).toBe(false);
  } finally {
    trees.release();
    if (job !== undefined && !processHasExited(job)) process.kill(job, 'SIGKILL');
  }
});

posixOnly('no node subprocess starts after the recorded trees are ended', async () => {
  const marker = join(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-node-tree-'))), 'ran');
  const trees = recordNodeProcessTrees();
  try {
    await trees.end();
    await expect(runHostBash(`touch '${marker}'`)).rejects.toThrow(
      'The run owner is terminating; node subprocess not started'
    );
    expect(existsSync(marker)).toBe(false);
  } finally {
    trees.release();
  }
});

posixOnly('a recorded node without a declared timeout arms no deadline', async () => {
  const trees = recordNodeProcessTrees();
  const timers = spyOn(globalThis, 'setTimeout');
  try {
    await runHostBash('printf undeclared');
    expect(timers).not.toHaveBeenCalled();
    await runHostBash('printf declared', 5000);
    expect(timers.mock.calls.map(call => call[1])).toEqual([5000]);
  } finally {
    timers.mockRestore();
    trees.release();
  }
});

posixOnly('a recorded node deadline still reports the documented SIGTERM', async () => {
  const trees = recordNodeProcessTrees();
  try {
    const error = await runHostBash('exec /bin/sleep 5', 100).then(
      () => undefined,
      (e: unknown) => e as RawSubprocessRejection
    );
    expect(error && isSubprocessTimeout(error)).toBe(true);
    expect(error?.signal).toBe('SIGTERM');
  } finally {
    trees.release();
  }
});

posixOnly('a recorded node timeout without endTreeOnTimeout ends its root only', async () => {
  const pidFile = join(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-node-tree-'))), 'pid');
  const trees = recordNodeProcessTrees();
  let job: number | undefined;
  try {
    const error = await runHostBash(
      `/bin/sleep 30 >/dev/null 2>&1 & echo $! > '${pidFile}'; exec /bin/sleep 5`,
      200
    ).then(
      () => undefined,
      (e: unknown) => e as RawSubprocessRejection
    );
    expect(error && isSubprocessTimeout(error)).toBe(true);
    job = Number(readFileSync(pidFile, 'utf8'));
    expect(processHasExited(job)).toBe(false);
  } finally {
    trees.release();
    if (job !== undefined && !processHasExited(job)) process.kill(job, 'SIGKILL');
  }
});

// Nothing ends an unrecorded node's tree after its deadline, so the deadline ends all of it.
describe('an unrecorded node deadline', () => {
  const stubborn = (script: string): Promise<RawSubprocessRejection> =>
    runSubprocess({ kind: 'host' }, '/bin/bash', ['-c', script], {
      cwd: import.meta.dir,
      timeout: 300,
      env: {},
      endTreeOnTimeout: true,
      retention: { standalone: true },
    }).then(
      () => Promise.reject(new Error('the node did not time out')),
      (e: unknown) => e as RawSubprocessRejection
    );

  posixOnly('ends a background child that ignores SIGTERM', async () => {
    const pidFile = join(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-node-tree-'))), 'pid');
    const error = await stubborn(
      `(trap '' TERM; exec /bin/sleep 30) >/dev/null 2>&1 & echo $! > '${pidFile}'; exec /bin/sleep 30`
    );
    expect(isSubprocessTimeout(error)).toBe(true);
    expect(processHasExited(Number(readFileSync(pidFile, 'utf8')))).toBe(true);
  });

  posixOnly('kills a root that ignores SIGTERM, and reports no plain timeout', async () => {
    const error = await stubborn("trap '' TERM; exec /bin/sleep 30");
    expect(error.treeSurvived).toBe(true);
    expect(isSubprocessTimeout(error)).toBe(false);
  });
});

test('an owned-group deadline remains a timeout whatever exit evidence arrives', () => {
  const error = Object.assign(new Error('deadline'), { timedOut: true, code: 7 });
  expect(isSubprocessTimeout(error)).toBe(true);
  expect(isSubprocessTimeout(Object.assign(new Error('exit'), { code: 7 }))).toBe(false);
});

test('owned process groups are rejected before container execution', async () => {
  await expect(
    runSubprocess({ kind: 'container', containerId: 'must-not-execute' }, 'bash', ['-c', 'true'], {
      cwd: '/workspace',
      timeout: 100,
      env: {},
      ownProcessGroup: true,
      retention: { standalone: true },
    })
  ).rejects.toThrow('Owned subprocess groups require host execution');
});

test.skipIf(process.platform === 'win32')(
  'an owned setup command works when project PATH contains no external utilities',
  async () => {
    const result = await runSubprocess(
      { kind: 'host' },
      '/bin/bash',
      ['-c', '/bin/sleep 0.05; printf completed'],
      {
        cwd: import.meta.dir,
        timeout: 2000,
        env: { PATH: '/nonexistent' },
        ownProcessGroup: true,
        retention: { standalone: true },
      }
    );
    expect(result.stdout).toBe('completed');
    expect(result.stderr).toBe('');
  }
);

posixOnly.each(['stdout', 'stderr'] as const)(
  'an owned group whose %s overflows the node output limit is ended and rejected',
  async stream => {
    const started = Date.now();
    const redirect = stream === 'stderr' ? ' >&2' : '';
    const failure = (await runSubprocess(
      { kind: 'host' },
      '/bin/bash',
      ['-c', `head -c ${TEST_OUTPUT_LIMIT * 4} /dev/zero | tr '\\0' x${redirect}; /bin/sleep 30`],
      {
        cwd: import.meta.dir,
        env: {},
        ownProcessGroup: true,
        outputLimitBytes: TEST_OUTPUT_LIMIT,
        retention: { standalone: true },
      }
    ).catch((error: unknown) => error)) as RawSubprocessRejection;

    expect(failure.code).toBe('ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
    expect(failure[stream]).toHaveLength(TEST_OUTPUT_LIMIT);
    const receivedBytes = failure.outputLimit?.receivedBytes ?? 0;
    expect(failure.outputLimit).toEqual({
      limitBytes: TEST_OUTPUT_LIMIT,
      stream,
      receivedBytes,
    });
    expect(receivedBytes).toBeGreaterThan(TEST_OUTPUT_LIMIT);
    expect(failure.message).toContain(stream);
    expect(failure.message).toContain(String(TEST_OUTPUT_LIMIT));
    expect(failure.message).toContain(String(receivedBytes));
    expect(failure.message).not.toContain('xxxx');
    expect(Date.now() - started).toBeLessThan(10_000);
  }
);

posixOnly('an owned group keeps output of exactly the limit whole', async () => {
  const result = await runSubprocess(
    { kind: 'host' },
    '/bin/bash',
    ['-c', `head -c ${TEST_OUTPUT_LIMIT} /dev/zero | tr '\\0' x`],
    {
      cwd: import.meta.dir,
      env: {},
      ownProcessGroup: true,
      outputLimitBytes: TEST_OUTPUT_LIMIT,
      retention: { standalone: true },
    }
  );
  expect(result.stdout).toBe('x'.repeat(TEST_OUTPUT_LIMIT));
});

posixOnly(
  'evidence masks a token Archon registered, with no per-run credential values',
  async () => {
    // No `ghs_` prefix and an empty env: only the process-wide registration can mask it.
    const token = 'registered-installation-token-4711';
    registerSecret(token);
    const logDir = join(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-registered-'))), 'logs');
    const failure = (await runSubprocess(
      { kind: 'host' },
      '/bin/bash',
      ['-c', `printf 'auth failed with %s' '${token}' >&2; exit 1`],
      {
        cwd: import.meta.dir,
        timeout: 5000,
        env: {},
        retention: { logDir, workflowRunId: 'run-1', nodeId: 'node-1', label: 'bash' },
      }
    ).catch((error: unknown) => error)) as RawSubprocessRejection;

    expect(failure.stderr).toBe('auth failed with [REDACTED]');
    expect(failure.message.includes(token)).toBe(false);
    const retained = readdirSync(logDir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
      .join('\n');
    expect(retained).toContain('auth failed with [REDACTED]');
    expect(retained.includes(token)).toBe(false);
  }
);

posixOnly('evidence keeps no GitHub App token a command obtained after it started', async () => {
  // Stands in for the App-mode gh shim: the token is minted inside the child, so it is
  // not among the credential values runSubprocess collected before spawning.
  const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-minted-token-')));
  const helper = join(dir, 'git-credential-archon');
  writeFileSync(helper, '#!/bin/sh\nprintf "password=ghs_%sMintedInsideTheChild0123\\n" "$$"\n', {
    mode: 0o755,
  });
  const obtain = `token=$(printf 'host=github.com\\n\\n' | ${helper} get | sed -n 's/^password=//p')`;
  const logDir = join(dir, 'logs');
  const run = (script: string): ReturnType<typeof runSubprocess> =>
    runSubprocess({ kind: 'host' }, '/bin/bash', ['-c', script], {
      cwd: import.meta.dir,
      timeout: 5000,
      env: {},
      retention: { logDir, workflowRunId: 'run-1', nodeId: 'node-1', label: 'bash' },
    });

  await run(`${obtain}; printf 'token=%s' "$token"; printf 'stderr %s' "$token" >&2`);
  const failure = (await run(
    `${obtain}; printf 'out %s' "$token"; printf 'auth failed with %s' "$token" >&2; exit 1`
  ).catch((error: unknown) => error)) as RawSubprocessRejection;

  expect(failure.stderr).toBe('auth failed with [REDACTED]');
  expect(failure.stdout).toBe('out [REDACTED]');
  expect(failure.message).not.toContain('ghs_');
  const retained = readdirSync(logDir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
    .join('\n');
  expect(retained).toContain('token=[REDACTED]');
  expect(retained).toContain('auth failed with [REDACTED]');
  expect(retained).not.toContain('ghs_');
});

describe('containerCommandName', () => {
  it('returns a bare command unchanged', () => {
    expect(containerCommandName('bash')).toBe('bash');
    expect(containerCommandName('bun')).toBe('bun');
  });

  it('strips a unix directory to the basename', () => {
    expect(containerCommandName('/usr/local/bin/bash')).toBe('bash');
  });

  it('strips a Windows path + .exe (container is always Linux)', () => {
    expect(containerCommandName('C:\\Program Files\\Git\\bin\\bash.exe')).toBe('bash');
  });
});

describe('subprocess input delivery', () => {
  it.each([false, true])('delivers Unicode and EOF with recording=%s', async recorded => {
    const trees = recorded ? recordNodeProcessTrees() : undefined;
    try {
      for (const input of ["€\nquote' \\ $()`\n\n", '']) {
        expect(
          await runSubprocess(
            { kind: 'host' },
            process.execPath,
            ['-e', 'process.stdout.write(require("node:fs").readFileSync(0))'],
            {
              cwd: import.meta.dir,
              env: {},
              retention: { standalone: true },
              input,
            }
          )
        ).toMatchObject({ stdout: input, stderr: '' });
      }
    } finally {
      trees?.release();
    }
  });

  it.each(['delivery error', 'command error'] as const)(
    'settles recorded-node input delivery before command completion: %s',
    async outcome => {
      const deliveryError = new Error('stdin failed');
      const stdin = new Writable({
        write(_chunk, _encoding, callback) {
          callback(deliveryError);
        },
      });
      const stderr = new PassThrough();
      const child = Object.defineProperties(new childProcess.ChildProcess(), {
        stdin: { value: stdin },
        stdout: { value: null },
        stderr: { value: stderr },
      });
      const spawn = spyOn(childProcess, 'spawn').mockReturnValue(child);
      const trees = recordNodeProcessTrees();
      const delivered = once(stdin, 'error');
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        child.emit('exit', outcome === 'command error' ? 7 : 0, null);
        child.emit('close', outcome === 'command error' ? 7 : 0, null);
      };
      const pending = runSubprocess({ kind: 'host' }, 'controlled-node', [], {
        cwd: import.meta.dir,
        env: {},
        retention: { standalone: true },
        input: 'x',
      });
      try {
        const observed = await delivered;
        expect(spawn).toHaveBeenCalledTimes(1);
        expect(observed[0]).toBe(deliveryError);
        stderr.end('evidence');
        close();
        if (outcome === 'command error') {
          const rejection = await pending.then(
            () => undefined,
            (error: unknown) => error
          );
          expect(rejection).not.toBe(deliveryError);
          expect(rejection).toMatchObject({
            code: 7,
            stderr: 'evidence',
            signal: null,
          });
        } else {
          await expect(pending).rejects.toBe(deliveryError);
          expect(deliveryError).toMatchObject({
            stderr: 'evidence',
          });
        }
      } finally {
        close();
        await pending.catch(() => undefined);
        trees.release();
        spawn.mockRestore();
        stdin.destroy();
        stderr.destroy();
      }
    }
  );

  it.each([undefined, '', '€\nexact\n'])(
    'forwards input %j through Docker without putting it in argv',
    async input => {
      const execSpy = spyOn(git, 'execFileAsync').mockResolvedValue({ stdout: 'ok', stderr: '' });
      try {
        const invocation = bashInvocation(input ?? '');
        await runSubprocess(
          { kind: 'container', containerId: 'payload-container', execUser: '1000' },
          git.resolveBashPath(),
          invocation.args,
          {
            cwd: '/workspace',
            env: { KEEP: 'yes', HOME: '/denied' },
            retention: { standalone: true },
            input,
          }
        );
        expect(execSpy).toHaveBeenCalledWith(
          'docker',
          [
            'exec',
            ...(input !== undefined ? ['-i'] : []),
            '-u',
            '1000',
            '-w',
            '/workspace',
            '-e',
            'KEEP=yes',
            'payload-container',
            'bash',
            ...invocation.args,
          ],
          expect.objectContaining({ input, timeout: undefined })
        );
      } finally {
        execSpy.mockRestore();
      }
    }
  );
});

test('a container node that passes the output limit fails naming the limit', async () => {
  const execSpy = spyOn(git, 'execFileAsync').mockRejectedValue(
    Object.assign(new Error('stdout maxBuffer length exceeded'), {
      code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      stdout: 'partial',
      stderr: '',
    })
  );
  try {
    const failure = (await runSubprocess(
      { kind: 'container', containerId: 'limit-container' },
      'bash',
      ['-c', 'yes'],
      { cwd: '/workspace', env: {}, retention: { standalone: true } }
    ).catch((error: unknown) => error)) as RawSubprocessRejection;
    expect(execSpy.mock.calls[0]?.[2]?.maxBuffer).toBe(NODE_OUTPUT_MAX_BYTES);
    expect(failure.code).toBe('ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
    expect(failure.outputLimit).toEqual({ limitBytes: NODE_OUTPUT_MAX_BYTES });
    expect(failure.message).toContain(String(NODE_OUTPUT_MAX_BYTES));
    expect(failure.message).not.toContain('maxBuffer length exceeded');
  } finally {
    execSpy.mockRestore();
  }
});

describe('buildSubprocessDockerArgs — bash/script env isolation', () => {
  const CTX = { kind: 'container' as const, containerId: 'cid-9' };

  it('delivers the Archon-managed env via -e flags only and runs at the same cwd', () => {
    const args = buildSubprocessDockerArgs(CTX, 'bash', ['-c', 'echo hi'], {
      cwd: '/tmp/ops-client',
      env: { ARTIFACTS_DIR: '/a', ANTHROPIC_API_KEY: 'sk', BASE_BRANCH: 'main' },
    });
    const wIdx = args.indexOf('-w');
    expect(wIdx).toBeGreaterThan(-1);
    expect(args[wIdx + 1]).toBe('/tmp/ops-client');
    // Every managed var is delivered as an explicit -e flag.
    expect(args).toContain('-e');
    expect(args).toContain('ARTIFACTS_DIR=/a');
    expect(args).toContain('ANTHROPIC_API_KEY=sk');
    expect(args).toContain('BASE_BRANCH=main');
    // Container id, then the normalized command, then the node args.
    const cidIdx = args.indexOf('cid-9');
    expect(cidIdx).toBeGreaterThan(-1);
    expect(args[cidIdx + 1]).toBe('bash');
    expect(args.slice(cidIdx + 2)).toEqual(['-c', 'echo hi']);
  });

  it('does NOT leak host process.env (only the passed env bag is forwarded)', () => {
    const canary = 'ARCHON_DAGEXEC_CANARY';
    process.env[canary] = 'leaked';
    try {
      const args = buildSubprocessDockerArgs(CTX, 'bash', ['-c', 'true'], {
        cwd: '/w',
        env: { ONLY_THIS: '1' },
      });
      const joined = args.join(' ');
      expect(joined).toContain('ONLY_THIS=1');
      expect(joined).not.toContain(canary);
    } finally {
      delete process.env[canary];
    }
  });

  it('normalizes a host bash path to the in-container binary name', () => {
    const args = buildSubprocessDockerArgs(CTX, '/usr/local/bin/bash', ['-c', 'x'], {
      cwd: '/w',
      env: {},
    });
    const cidIdx = args.indexOf('cid-9');
    expect(args[cidIdx + 1]).toBe('bash');
  });

  it('never forwards denylisted keys (PATH/HOME) — a project env var must not clobber resolution', () => {
    const args = buildSubprocessDockerArgs(CTX, 'bash', ['-c', 'true'], {
      cwd: '/w',
      env: { PATH: '/evil/bin', HOME: '/evil', PWD: '/x', KEEP: '1' },
    });
    const joined = args.join(' ');
    expect(joined).not.toContain('PATH=/evil/bin');
    expect(joined).not.toContain('HOME=/evil');
    expect(joined).not.toContain('PWD=/x');
    expect(joined).toContain('KEEP=1'); // non-denylisted keys still forwarded
  });

  it('emits exec, -i for stdin, -u and -w, then the container env args, then the command', () => {
    const args = buildSubprocessDockerArgs({ ...CTX, execUser: 'runner' }, 'bash', ['-c', 'true'], {
      cwd: '/w',
      env: { KEEP: '1' },
      input: '',
    });
    expect(args).toEqual([
      'exec',
      '-i',
      '-u',
      'runner',
      '-w',
      '/w',
      '-e',
      'KEEP=1',
      'cid-9',
      'bash',
      '-c',
      'true',
    ]);
    // Without stdin, no -i.
    expect(buildSubprocessDockerArgs(CTX, 'bash', [], { cwd: '/w', env: {} }).slice(0, 4)).toEqual([
      'exec',
      '-w',
      '/w',
      'cid-9',
    ]);
  });

  it('forwards exactly the env args of the shared docker exec prefix', () => {
    // Every way the env filter treats a key: kept, denylisted, undefined, empty, `=` in a value.
    const env = {
      KEEP: '1',
      PATH: '/host/bin',
      HOME: '/Users/x',
      PWD: '/p',
      OLDPWD: '/o',
      SHLVL: '8',
      UNSET: undefined,
      EMPTY: '',
      EQ: 'a=b',
    };
    const args = buildSubprocessDockerArgs(CTX, 'bash', [], { cwd: '/w', env });
    const shared = dockerExecPrefix(CTX, { interactive: false, env });
    expect(shared).toContain('KEEP=1');
    expect(args.slice(args.indexOf('-e'), args.indexOf('cid-9'))).toEqual(shared.slice(1, -1));
  });
});
