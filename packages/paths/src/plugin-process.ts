import { execFile } from 'node:child_process';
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

export async function confirmProcessGroupsGone(
  pgids: readonly number[],
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const members = await inspectProcessGroups(pgids);
    if (members.length === 0) return;
    if (Date.now() >= deadline) {
      throw new Error(`Process groups still running: ${[...new Set(members)].join(', ')}`);
    }
    await new Promise<void>(resolve => setTimeout(resolve, 25));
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

function processGroupHasEnded(pgid: number, listing: string): boolean {
  for (const line of listing.split('\n')) {
    if (!line.trim()) continue;
    const fields = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
    if (!fields) throw new Error('Invalid POSIX process listing');
    const group = Number(fields[1]);
    if (!Number.isSafeInteger(group)) throw new Error('Invalid POSIX process identifier');
    if (group === pgid && !fields[2].startsWith('Z')) return false;
  }
  return true;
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
 * On Windows the same unobserved exit means this process still holds the child's process
 * object, so the tree stop can identify a root that has already left the table (`rootHeld`).
 *
 * One signal is sent. On macOS a child the leader is starting while that signal goes out can
 * join the group after it and survive; closing that window needs an owner that outlives the
 * leader, which the owned process tree is for.
 */
export async function stopOwnedGroup(child: OwnedChild): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') await terminateWindowsTree(child.pid, { rootHeld: true });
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
    // A PID alone does not show that the object holding it is the caller's child.
    await terminateWindowsTree(pid, { rootHeld: false });
    return;
  }
  try {
    process.kill(-pid, posixSignal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return;
    if (code !== 'EPERM') throw error;
    // Darwin can refuse signals to zombie-only groups. Failed observation proves nothing.
    try {
      if (processGroupHasEnded(pid, await listGroups())) return;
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
