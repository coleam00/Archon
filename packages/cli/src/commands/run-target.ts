/**
 * What the run id given to a by-id read names. `workflow get`, `artifacts`, `logs` and `wait`
 * all read it here, so an id that one of them knows is never missing to another. Which start an id
 * with no run names, and where it stands, is core's to say (`startNamed`).
 */
import type { CliReaders } from '../utils/command-host';
import { resolveProjectRun } from '@archon/core/workflows/run-id';
import { replacedStartText } from '@archon/workflows/start-commands';
import { type NamedStart, startNamed, type StartState } from '@archon/core/workflows/start-state';
import type { ResourceStartRequestInspection } from '@archon/workflows/resource-start-store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { chatProjectScope, resolveRunIdArg, RunIdRefusedError } from './workflow-shared';
import { TRANSCRIPT_POLL_INTERVAL_MS } from './workflow-transcript';

/** The states a start ends in without a run. */
export type EndedStart = Exclude<StartState, { status: 'pending' | 'queued' | 'admitted' }>;

/** A start that waits to be prepared; `startId` is null for one an older binary recorded. */
export type UnpreparedStart = Pick<NamedStart, 'workflow' | 'hostId' | 'codebaseId'> & {
  startId: string | null;
  start: Extract<StartState, { status: 'pending' }>;
};

/** A run, a start that still waits, queued or to be prepared, or no run and how its start ended. */
export type RunTarget =
  | { kind: 'run'; run: WorkflowRun }
  | { kind: 'queued'; request: ResourceStartRequestInspection }
  | ({ kind: 'pending'; startId: string } & UnpreparedStart)
  | { kind: 'missing'; start?: { state: EndedStart; receiptId: string | null } };

/** A start that waits, one no id names included. */
export type WaitingStart =
  | { kind: 'queued'; request: ResourceStartRequestInspection }
  | ({ kind: 'pending' } & UnpreparedStart);

export type WaitingTarget = Extract<RunTarget, { kind: 'queued' | 'pending' }>;
export type MissingTarget = Extract<RunTarget, { kind: 'missing' }>;

/** The run `runId` names, or null with, inside a chat project, that project's refusal. */
async function findRun(
  host: CliReaders,
  runId: string,
  cwd: string | undefined,
  scope: string | undefined
): Promise<{ run: WorkflowRun | null; refusal?: RunIdRefusedError }> {
  const { store } = host.deps;
  if (scope === undefined) {
    const id = await resolveRunIdArg(host, runId, cwd, 'refuse-outside-project');
    return { run: await store.getWorkflowRun(id) };
  }
  const resolution = await resolveProjectRun(store, runId, scope);
  if (resolution.kind === 'ambiguous') throw new RunIdRefusedError(resolution);
  return resolution.kind === 'found'
    ? { run: resolution.run }
    : { run: null, refusal: new RunIdRefusedError(resolution) };
}

/**
 * Read what `runId`, as typed, names: a run, or else a start. Under `--chat-project-id` the
 * start of another project is refused in the words of an unknown id, whatever its status.
 */
export async function readRunTarget(
  host: CliReaders,
  runId: string,
  cwd?: string
): Promise<RunTarget> {
  const scope = chatProjectScope();
  const found = await findRun(host, runId, cwd, scope);
  if (found.run) return { kind: 'run', run: found.run };
  const named = await startNamed(host.deps.store, runId);
  if (found.refusal !== undefined && named?.codebaseId !== scope) throw found.refusal;
  if (named === null) return { kind: 'missing' };
  const { request, receiptId, start } = named;
  switch (start.status) {
    case 'queued':
      // Null only when it left the queue between the reads, which the next read tells.
      return request === null ? readRunTarget(host, runId, cwd) : { kind: 'queued', request };
    case 'admitted': {
      // Admitted between the two reads, or run by an older binary under an id of its own.
      const { run } = await findRun(host, start.runId, cwd, scope);
      return run ? { kind: 'run', run } : { kind: 'missing' };
    }
    case 'pending':
      return { kind: 'pending', ...named, start };
    default:
      return { kind: 'missing', start: { state: start, receiptId } };
  }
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

/** How a start that has no run ended, as every command that finds one says it. */
export function endedStartText(state: EndedStart): string {
  switch (state.status) {
    case 'withdrawn':
      return 'The start was withdrawn before it ran.';
    case 'replaced':
      return `The start ${replacedStartText(state.by)}.`;
    case 'skipped':
      return 'The start was skipped, so it will not run.';
    case 'refused':
      return `The start was refused: ${state.refused.reason}`;
    case 'unmatched':
      return `The start matched nothing to run: ${state.reason ?? 'no reason was recorded'}`;
    case 'unreadable':
      return `The start does not read: ${state.error}`;
  }
}

/** The `start` a `--json` answer about an id with no run gains when a start had the id. */
export const missingStartField = ({ start }: Pick<MissingTarget, 'start'>) =>
  start === undefined ? {} : { start: { status: start.state.status, receiptId: start.receiptId } };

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
