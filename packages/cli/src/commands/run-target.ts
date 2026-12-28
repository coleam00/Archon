/**
 * What the run id given to a by-id read names. `workflow get`, `artifacts`, `logs` and `wait`
 * all read it here, so an id that one of them knows is never missing to another. Where the start
 * of an id with no run stands is core's to say (`startOfRequest`): a start a drain sent back to
 * preparation goes on under a new id, and the old one still answers for it.
 */
import type { CliReaders } from '../utils/command-host';
import { isFullRunId, resolveProjectRun } from '@archon/core/workflows/run-id';
import { startOfRequest, type StartState } from '@archon/core/workflows/start-state';
import type { ResourceStartRequestInspection } from '@archon/workflows/resource-start-store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { chatProjectScope, resolveRunIdArg } from './workflow-shared';
import { TRANSCRIPT_POLL_INTERVAL_MS } from './workflow-transcript';

/** The states a start ends in without a run. */
export type EndedStart = Exclude<StartState, { status: 'pending' | 'queued' | 'admitted' }>;

/**
 * A start sent back from the queue to preparation, `request` as it was queued: that is `withdrawn`
 * and says nothing of where the start stands, which is `start`.
 */
export interface ReturnedStart {
  request: ResourceStartRequestInspection;
  start: Extract<StartState, { status: 'pending' }>;
}

/** A run, a start that still waits, queued or to be prepared again, or no run and how its start ended. */
export type RunTarget =
  | { kind: 'run'; run: WorkflowRun }
  | { kind: 'queued'; request: ResourceStartRequestInspection }
  | ({ kind: 'pending' } & ReturnedStart)
  | { kind: 'missing'; start?: { state: EndedStart; receiptId: string | null } };

export type WaitingTarget = Extract<RunTarget, { kind: 'queued' | 'pending' }>;
export type MissingTarget = Extract<RunTarget, { kind: 'missing' }>;

/** The run `runId` names, or null with, inside a chat project, that project's refusal. */
async function findRun(
  host: CliReaders,
  runId: string,
  cwd: string | undefined,
  scope: string | undefined
): Promise<{ run: WorkflowRun | null; refusal?: string }> {
  const { store } = host.deps;
  if (scope === undefined) {
    const id = await resolveRunIdArg(host, runId, cwd, 'refuse-outside-project');
    return { run: await store.getWorkflowRun(id) };
  }
  const resolution = await resolveProjectRun(store, runId, scope);
  if (resolution.kind === 'ambiguous') throw new Error(resolution.message);
  return resolution.kind === 'found'
    ? { run: resolution.run }
    : { run: null, refusal: resolution.message };
}

/**
 * Read what `runId`, as typed, names. A start's id is its run's id before the run exists, so
 * an id with no run is looked up as a start. Only a full id is: a request is never found by a
 * prefix, and PostgreSQL refuses one that is not a UUID. Under `--chat-project-id` the start
 * of another project is refused in the words of an unknown id, whatever its status. An id whose
 * start was sent back answers for the request or run that start has now.
 */
export async function readRunTarget(
  host: CliReaders,
  runId: string,
  cwd?: string
): Promise<RunTarget> {
  const scope = chatProjectScope();
  const found = await findRun(host, runId, cwd, scope);
  if (found.run) return { kind: 'run', run: found.run };
  // After the run, never before it: this parses the start's stored launch, and a run whose
  // old launch no longer reads must still be found.
  const request = isFullRunId(runId) ? await host.deps.store.getResourceStartRequest(runId) : null;
  if (found.refusal !== undefined && request?.launch.run.codebase_id !== scope)
    throw new Error(found.refusal);
  if (request === null) return { kind: 'missing' };
  if (request.status === 'queued') return { kind: 'queued', request };
  if (request.status === 'admitted') {
    // A drain admitted it between the two reads, so its run exists now.
    const { run } = await findRun(host, runId, cwd, scope);
    return run ? { kind: 'run', run } : { kind: 'missing' };
  }
  const { receiptId, start } = await startOfRequest(host.deps.store.getStartReceipt, request);
  switch (start.status) {
    // Its start has another id now. This ends: a request that was sent back is never a binding's
    // again, so no id comes twice.
    case 'queued':
      return readRunTarget(host, start.requestId, cwd);
    case 'admitted':
      return readRunTarget(host, start.runId, cwd);
    case 'pending':
      return { kind: 'pending', request, start };
    default:
      return { kind: 'missing', start: { state: start, receiptId } };
  }
}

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
    target = await readRunTarget(host, target.request.id);
  }
  return target;
}

/** How a start that has no run ended, as every command that finds one says it. */
export function endedStartText(state: EndedStart): string {
  switch (state.status) {
    case 'withdrawn':
      return 'The start was withdrawn before it ran.';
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

/** The `--json` fields a `not_found` answer gains when a start had the id. */
export function missingStartFields({ start }: Pick<MissingTarget, 'start'>) {
  return start === undefined
    ? {}
    : {
        message: endedStartText(start.state),
        start: { status: start.state.status, receiptId: start.receiptId },
      };
}

/** How the start of an id with no run ended; none when no start had the id. */
export const endedStartLines = ({ start }: Pick<MissingTarget, 'start'>): string[] =>
  start === undefined ? [] : [endedStartText(start.state)];

export function missingRunLines(runId: string, target: Pick<MissingTarget, 'start'>): string[] {
  return [`Workflow run not found: ${runId}`, ...endedStartLines(target)];
}
