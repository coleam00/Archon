import { execFile, spawnSync } from 'node:child_process';
import { extname, isAbsolute } from 'node:path';
import type { Writable } from 'node:stream';
import { promisify } from 'node:util';
import { createLogger } from './logger';
import { terminateWindowsTree } from './windows-process-tree';

const execFileAsync = promisify(execFile);

export type ProcessGroupStop =
  | { pgid: number; leaderReaped: true }
  | { pgid: number; leaderReaped: false; signalError?: string };

async function listPosixProcessGroups(): Promise<string> {
  const { stdout } = await execFileAsync('/bin/ps', ['-A', '-o', 'pgid='], { timeout: 5000 });
  return stdout;
}

/** Inspect recorded groups without a signal, including signal 0 after leader reaping. */
export async function inspectProcessGroups(
  pgids: readonly number[],
  listGroups: () => Promise<string> = listPosixProcessGroups
): Promise<number[]> {
  if (pgids.length === 0) return [];
  const groups = new Set(pgids);
  const members: number[] = [];
  for (const line of (await listGroups()).split('\n')) {
    if (!line.trim()) continue;
    const fields = /^\s*(\d+)\s*$/.exec(line);
    if (!fields) throw new Error('Invalid POSIX process listing');
    const pgid = Number(fields[1]);
    if (!Number.isSafeInteger(pgid) || pgid < 0) {
      throw new Error('Invalid POSIX process identifier');
    }
    if (groups.has(pgid)) members.push(pgid);
  }
  return members;
}

/** Wait for every group of `pgids` to leave the listing; returns those still in it after `timeoutMs`. */
export async function awaitProcessGroupsGone(
  pgids: readonly number[],
  timeoutMs: number
): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const running = [...new Set(await inspectProcessGroups(pgids))];
    if (running.length === 0 || Date.now() >= deadline) return running;
    await new Promise<void>(resolve => setTimeout(resolve, 25));
  }
}

export async function confirmProcessGroupsGone(
  pgids: readonly number[],
  timeoutMs: number
): Promise<void> {
  const running = await awaitProcessGroupsGone(pgids, timeoutMs);
  if (running.length > 0) throw new Error(`Process groups still running: ${running.join(', ')}`);
}

/**
 * Why a plugin that Archon started to check was refused. It never holds text from the plugin,
 * which can contain credentials or user messages.
 */
export type PluginCheckFailure =
  | { kind: 'did_not_start' | 'ended_early' | 'timed_out' | 'invalid_answer' }
  | { kind: 'not_stopped'; pid: number };

/** The failure in Archon's own words, to follow the plugin's name. */
export function describePluginCheckFailure(failure: PluginCheckFailure): string {
  switch (failure.kind) {
    case 'did_not_start':
      return 'did not start';
    case 'ended_early':
      return 'ended before it answered';
    case 'timed_out':
      return 'did not answer in time';
    case 'invalid_answer':
      return 'gave an answer that is not valid';
    case 'not_stopped':
      return `could not be stopped: process ${failure.pid} may still be running. Stop that process`;
  }
}

export function validateCommand(command: string): string | undefined {
  if (!isAbsolute(command)) return 'plugin command must be an absolute executable path';
  const extension = extname(command).toLowerCase();
  if (extension === '.cmd' || extension === '.bat')
    return 'plugin command cannot be a .cmd or .bat file';
  if (process.platform === 'win32' && extension !== '.exe')
    return 'Windows plugin command must be an .exe file';
  return undefined;
}

async function listPosixProcessGroupStates(): Promise<string> {
  const { stdout } = await execFileAsync('/bin/ps', ['-A', '-o', 'pgid=,stat='], { timeout: 5000 });
  return stdout;
}

const EXITING_GROUP_TIMEOUT_MS = 5_000;
const EXITING_GROUP_POLL_MS = 25;

type ProcessGroupState = 'ended' | 'exiting' | 'live';

function parseGroupStateLine(line: string): [number, string] {
  const fields = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
  if (!fields) throw new Error('Invalid POSIX process listing');
  const group = Number(fields[1]);
  if (!Number.isSafeInteger(group)) throw new Error('Invalid POSIX process identifier');
  return [group, fields[2]];
}

/** A zombie (`ps` state `Z`) has exited and only waits for its parent to reap it. */
function isZombieState(stat: string): boolean {
  return stat.startsWith('Z');
}

/**
 * On macOS/BSD, an `E` after the run-state character (`?E`, `SE`, `RE`, ...) marks `P_WEXIT`:
 * the kernel is tearing down the process and refuses signals to it with `EPERM` just before it
 * becomes a zombie or disappears. Linux `ps` has no `E` flag.
 */
function isExitingState(stat: string): boolean {
  return process.platform === 'darwin' && stat.slice(1).includes('E');
}

function classifyProcessGroup(pgid: number, listing: string): ProcessGroupState {
  let state: ProcessGroupState = 'ended';
  for (const line of listing.split('\n')) {
    if (!line.trim()) continue;
    const [group, stat] = parseGroupStateLine(line);
    if (group !== pgid || isZombieState(stat)) continue;
    if (!isExitingState(stat)) return 'live';
    state = 'exiting';
  }
  return state;
}

async function waitForGroupToEnd(pid: number, listGroups: () => Promise<string>): Promise<boolean> {
  const deadline = Date.now() + EXITING_GROUP_TIMEOUT_MS;
  while (true) {
    const state = classifyProcessGroup(pid, await listGroups());
    if (state === 'ended') return true;
    const remaining = deadline - Date.now();
    if (state === 'live' || remaining <= 0) return false;
    await new Promise<void>(resolve =>
      setTimeout(resolve, Math.min(EXITING_GROUP_POLL_MS, remaining))
    );
  }
}

/**
 * Whether `pid` has exited: it is gone, or it is a zombie, by the same `isZombieState` rule
 * `classifyProcessGroup` applies to group members. `process.kill(pid, 0)` cannot tell, because
 * it succeeds for an unreaped zombie. This is a point-in-time observation for a process the
 * caller owns; a PID another process has since reused reads as running.
 *
 * A failing `ps` throws rather than reading as gone. Windows has no zombies, so there an
 * `ESRCH` from `kill(pid, 0)` is the answer.
 */
export function processHasExited(pid: number): boolean {
  // Zero and negative ids address process groups for both `kill` and `ps`.
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid process id: ${pid}`);
  if (process.platform === 'win32') {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
      throw error;
    }
  }
  const ps = spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], {
    encoding: 'utf8',
    timeout: 5000,
  });
  const stat = ps.stdout?.trim() ?? '';
  // `ps -p` exits 1 with no output for a missing PID; any other failure is not an answer.
  if (ps.error || (ps.status !== 0 && (ps.status !== 1 || stat !== ''))) {
    throw new Error(`ps failed for PID ${pid}: ${ps.error?.message ?? ps.stderr}`);
  }
  return stat === '' || isZombieState(stat);
}

/** The parts of a spawned child that say whether the runtime has seen it exit. */
export type OwnedChild = {
  readonly pid?: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
};

/**
 * Stop the group `child` leads, only while its id is still ours: the POSIX side of the owned
 * process tree (issue 7039).
 *
 * A group id is ours while its leader is unreaped: even a zombie keeps its PID, so no other
 * process can create a group with that id. Bun and Node reap a child only in the event-loop
 * step that reports its exit, so a child whose exit is not yet observed is unreaped, and
 * `terminateTree` sends its signal before its first `await`. Once the exit is observed the PID
 * may already belong to another process, of this user or another, so nothing is signalled:
 * descendants a leader left behind are then not stopped, which beats stopping someone else's.
 *
 * One signal is sent. On macOS a child the leader is starting while that signal goes out can
 * join the group after it and survive; closing that window needs an owner that outlives the
 * leader, which the owned process tree is for.
 *
 * On Windows the runtime holds a handle to an unreaped child, so its PID is ours by the same
 * rule. `spawnedAt` is the time (ms) the owner read just before spawning it: with it, the stop
 * still reaches the tree of a leader that has exited but is not yet reaped, telling its
 * children from processes an earlier holder of the PID left.
 */
export async function stopOwnedGroup(child: OwnedChild, spawnedAt: number): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') await terminateWindowsTree(child.pid, spawnedAt);
  else await terminateTree(child.pid);
}

/**
 * A plugin's stdin as a web stream whose close leaves it open. A handshake closes its side when
 * it ends, and a plugin exits when its stdin does; a probe keeps the plugin running until
 * `stopOwnedGroup`, so the stop reaches its group while the group id is still ours.
 */
export function stdinKeptOpen(stdin: Writable): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write: chunk =>
      new Promise<void>((resolve, reject) => {
        stdin.write(chunk, error => {
          if (error) reject(error);
          else resolve();
        });
      }),
  });
}

/** End the process group led by `pid` on POSIX, or the tree rooted at `pid` on Windows. */
export async function terminateTree(
  pid: number,
  posixSignal: NodeJS.Signals = 'SIGKILL',
  listGroups: () => Promise<string> = listPosixProcessGroupStates
): Promise<void> {
  if (process.platform === 'win32') {
    await terminateWindowsTree(pid);
    return;
  }
  try {
    process.kill(-pid, posixSignal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return;
    if (code !== 'EPERM') throw error;
    // Darwin can refuse signals to zombie-only or exiting groups. Wait for exiting members to
    // finish exiting; failed observation or a live member still reports the original EPERM.
    try {
      if (await waitForGroupToEnd(pid, listGroups)) return;
    } catch (inspectionError) {
      try {
        createLogger('paths.plugin-process').warn(
          { err: inspectionError, targetPid: pid },
          'process_group_inspection_failed'
        );
      } catch {
        // Optional diagnostics must not replace the original signal error.
      }
    }
    throw error;
  }
}
