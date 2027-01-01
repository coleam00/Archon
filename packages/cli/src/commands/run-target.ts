/**
 * What the run id given to a by-id read names. Which run or start a full id names is core's to say
 * (`readNamedRun`), and every read asks it, so an id that one of them knows is never missing to
 * another. This adds the short id: `fullRunId` for the operations that read a run (`workflow get`,
 * `artifacts` and `logs`), and `readRunTarget` for the commands, `workflow wait` and a followed or
 * rendered `workflow logs`, with the `--chat-project-id` scope of the wait.
 */
import type { CliReaders } from '../utils/command-host';
import { refused } from '../utils/print-refusal';
import { runsProject } from './cwd-project-scope';
import { isFullRunId, resolveProjectRun } from '@archon/core/workflows/run-id';
import { endedStartText, type NamedRun, readNamedRun } from '@archon/core/workflows/start-state';
import { chatProjectScope, resolveRunIdArg, RunIdRefusedError } from './workflow-shared';
import { TRANSCRIPT_POLL_INTERVAL_MS } from './workflow-transcript';

/** A run, a start that still waits, queued or to be prepared, or no run and how its start ended. */
export type RunTarget = NamedRun;
export type WaitingTarget = Extract<RunTarget, { kind: 'queued' | 'pending' }>;
export type MissingTarget = Extract<RunTarget, { kind: 'missing' }>;

/**
 * The full id of `runId`, which may be the short one `workflow runs` prints for a run in `cwd`'s
 * project. A short id that names no one run is refused as `command`'s.
 */
export async function fullRunId(
  host: CliReaders,
  command: 'workflow get' | 'workflow artifacts' | 'workflow logs',
  runId: string,
  cwd: string
): Promise<string> {
  if (isFullRunId(runId)) return runId;
  const project = (await runsProject(host, cwd)) ?? undefined;
  try {
    return await resolveRunIdArg(host, runId, cwd, 'refuse-outside-project', project);
  } catch (error) {
    if (!(error instanceof RunIdRefusedError)) throw error;
    throw refused(command, error.refusal, {
      text: `Error: Failed to get workflow run: ${error.message}`,
    });
  }
}

/**
 * Read what `runId`, as typed, names: a run, or else a start. Under `--chat-project-id` the run or
 * start of another project is refused in the words of an unknown id, whatever its status.
 */
export async function readRunTarget(
  host: CliReaders,
  runId: string,
  cwd?: string
): Promise<RunTarget> {
  const { store } = host.deps;
  const scope = chatProjectScope();
  if (scope === undefined)
    return readNamedRun(store, await resolveRunIdArg(host, runId, cwd, 'refuse-outside-project'));
  const resolution = await resolveProjectRun(store, runId, scope);
  if (resolution.kind === 'found') return { kind: 'run', run: resolution.run };
  if (resolution.kind === 'ambiguous') throw new RunIdRefusedError(resolution);
  const named = await readNamedRun(store, runId);
  const codebaseId = named.kind === 'run' ? named.run.codebase_id : named.codebaseId;
  if (codebaseId !== scope) throw new RunIdRefusedError(resolution);
  return named;
}

/** The id of a start that waits, by which it is read again. */
export const waitingId = (waiting: WaitingTarget): string =>
  waiting.kind === 'queued' ? waiting.request.id : waiting.startId;

/**
 * Re-read a start that waits until it no longer does, or `deadlineAt` passes, which returns it
 * still waiting. It only reads: a drain of the start's host prepares and admits it.
 */
export async function awaitAdmission(
  host: CliReaders,
  waiting: WaitingTarget
): Promise<Exclude<RunTarget, WaitingTarget>>;
export async function awaitAdmission(
  host: CliReaders,
  waiting: WaitingTarget,
  deadlineAt: number | undefined
): Promise<RunTarget>;
export async function awaitAdmission(
  host: CliReaders,
  waiting: WaitingTarget,
  deadlineAt = Number.POSITIVE_INFINITY
): Promise<RunTarget> {
  let target: RunTarget = waiting;
  while (target.kind === 'queued' || target.kind === 'pending') {
    const left = deadlineAt - Date.now();
    if (left <= 0) break;
    await Bun.sleep(Math.min(TRANSCRIPT_POLL_INTERVAL_MS, left));
    target = await readRunTarget(host, waitingId(target));
  }
  return target;
}

/** How the start of an id with no run ended; none when no start had the id. */
export const endedStartLines = ({ start }: Pick<MissingTarget, 'start'>): string[] =>
  start === undefined ? [] : [endedStartText(start.state)];

export function missingRunLines(runId: string, target: Pick<MissingTarget, 'start'>): string[] {
  return [`Workflow run not found: ${runId}`, ...endedStartLines(target)];
}

/** The refusal of an id with no run. Null is a start that an older binary recorded without one. */
export function missingRunRefusal(runId: string | null, target: Pick<MissingTarget, 'start'>) {
  const lines = runId === null ? endedStartLines(target) : missingRunLines(runId, target);
  return { code: 'unknown_run', message: lines.join('\n') } as const;
}
