/**
 * End processes an ended run left running: the operator's action on a `processes_left`
 * attention item. Archon ends none of them by itself, since the id that links a process to its
 * run is inherited and proves no ownership (`services/leftover-processes.ts`).
 *
 * It signals only a process that the stored listing names for this run, that still is the one
 * listed (by its start, not its PID alone), and that the rule still finds. Attention shows the
 * listed ones once they have outlived the run for a while; this does not wait for that. Each is
 * signalled by its own PID, never a group, so nothing unlisted ends with it.
 */
import { isPidRunning, isSameProcess } from '@archon/paths/process-table';
import { isTerminalRunStatus } from '@archon/workflows/schemas/run-status';
import {
  currentLeftovers,
  listedProcessesOf,
  searchLeftovers,
  type ListedProcess,
} from '../../services/leftover-processes';
import { TERMINATION_CONFIRM_MS, TERMINATION_GRACE_MS } from '../../services/run-stop-bounds';
import type { RunActor } from '../run-authorization';
import type { OperationContext } from './context';

const POLL_INTERVAL_MS = 50;

export type EndProcessesRefusal = 'not_ended' | 'none_listed' | 'not_listed' | 'unreadable';

export class EndProcessesRefusedError extends Error {
  constructor(
    readonly reason: EndProcessesRefusal,
    message: string
  ) {
    super(message);
    this.name = 'EndProcessesRefusedError';
  }
}

/** What became of one listed process. */
export interface EndedProcess {
  pid: number;
  /**
   * `already_gone`: it had ended before. `changed`: it is no longer the process that was listed,
   * or no longer a leftover, and was left alone. `still_running`: it outlived SIGKILL or refused
   * the signal.
   */
  outcome: 'ended' | 'already_gone' | 'changed' | 'still_running';
  detail?: string;
}

/** End the processes listed for ended run `runId`, or only those of `pids`. */
export async function endRunProcesses(
  ctx: OperationContext,
  runId: string,
  pids: readonly number[] | undefined,
  actor: RunActor
): Promise<EndedProcess[]> {
  const run = await ctx.getRunOrThrow(runId, 'operations.workflow_end_processes_lookup_failed');
  await ctx.assertMayAct(run, actor, 'end_processes');
  if (!isTerminalRunStatus(run.status))
    throw new EndProcessesRefusedError(
      'not_ended',
      `Run ${runId} is ${run.status}; its processes are its own until it ends.`
    );
  const listed = await orUnreadable(listedProcessesOf(runId));
  if (listed.length === 0)
    throw new EndProcessesRefusedError(
      'none_listed',
      `No process is listed as left by run ${runId}; nothing was signalled.`
    );
  const unlisted = pids?.filter(pid => !listed.some(process => process.pid === pid)) ?? [];
  if (unlisted.length > 0)
    throw new EndProcessesRefusedError(
      'not_listed',
      `Not listed as left by run ${runId}: ${unlisted.join(', ')}; nothing was signalled. ` +
        `Listed: ${listed.map(({ pid }) => pid).join(', ')}.`
    );
  const current = await orUnreadable(currentLeftovers(ctx.store));
  const isLeftover = ({ pid, start }: ListedProcess): boolean =>
    current.some(
      leftover =>
        leftover.runId === runId && leftover.process.pid === pid && leftover.process.start === start
    );
  const chosen = listed.filter(({ pid }) => pids?.includes(pid) ?? true);
  const ended = await Promise.all(chosen.map(process => endProcess(process, isLeftover(process))));
  await searchLeftovers(ctx.store);
  return ended;
}

async function orUnreadable<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (error) {
    throw new EndProcessesRefusedError(
      'unreadable',
      `Archon cannot tell which processes are left, so nothing was signalled: ${(error as Error).message}`
    );
  }
}

async function endProcess(listed: ListedProcess, isLeftover: boolean): Promise<EndedProcess> {
  const { pid } = listed;
  if (!isSameProcess(listed))
    return isPidRunning(pid)
      ? { pid, outcome: 'changed', detail: 'another process has this id now; it was left alone' }
      : { pid, outcome: 'already_gone' };
  if (!isLeftover)
    return {
      pid,
      outcome: 'changed',
      detail: 'it no longer counts as left by this run; it was left alone',
    };
  const refused = signal(listed, 'SIGTERM');
  if (await isGoneWithin(listed, TERMINATION_GRACE_MS)) return { pid, outcome: 'ended' };
  const killRefused = signal(listed, 'SIGKILL');
  if (await isGoneWithin(listed, TERMINATION_CONFIRM_MS)) return { pid, outcome: 'ended' };
  return { pid, outcome: 'still_running', detail: killRefused ?? refused ?? 'it outlived SIGKILL' };
}

/**
 * Signal the listed process, checked right before. Returns why the system refused; a process
 * that is gone is no refusal, since the wait that follows sees it.
 */
function signal(listed: ListedProcess, name: 'SIGTERM' | 'SIGKILL'): string | undefined {
  if (!isSameProcess(listed)) return undefined;
  try {
    process.kill(listed.pid, name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return (error as Error).message;
  }
  return undefined;
}

async function isGoneWithin(listed: ListedProcess, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isSameProcess(listed)) {
    if (Date.now() >= deadline) return false;
    await new Promise<void>(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  return true;
}
