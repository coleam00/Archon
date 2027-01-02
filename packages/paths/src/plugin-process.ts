import { execFile, spawnSync } from 'node:child_process';
import { extname, isAbsolute } from 'node:path';
import { promisify } from 'node:util';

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

/** A zombie (`ps` state `Z`) has exited and only waits for its parent to reap it. */
function isZombieState(stat: string): boolean {
  return stat.startsWith('Z');
}

/**
 * Whether `pid` has exited: it is gone, or it is a zombie. `process.kill(pid, 0)` cannot tell,
 * because it succeeds for an unreaped zombie. This is a point-in-time observation for a process the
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
