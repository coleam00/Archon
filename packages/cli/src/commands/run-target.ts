/**
 * What the run id given to a by-id read names. `workflow get`, `artifacts`, `logs` and `wait`
 * all read it here, so an id that one of them knows is never missing to another.
 */
import type { CliReaders } from '../utils/command-host';
import { isFullRunId, resolveProjectRun } from '@archon/core/workflows/run-id';
import type { ResourceStartRequestInspection } from '@archon/workflows/resource-start-store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { chatProjectScope, resolveRunIdArg } from './workflow-shared';
import { TRANSCRIPT_POLL_INTERVAL_MS } from './workflow-transcript';

/** A run, a start still queued, or no run and how its start ended. */
export type RunTarget =
  | { kind: 'run'; run: WorkflowRun }
  | { kind: 'queued'; request: ResourceStartRequestInspection }
  | {
      kind: 'missing';
      start?: Exclude<ResourceStartRequestInspection['status'], 'queued' | 'admitted'>;
    };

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
 * of another project is refused in the words of an unknown id, whatever its status.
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
  if (request.status !== 'admitted') return { kind: 'missing', start: request.status };
  // A drain admitted it between the two reads, so its run exists now.
  const { run } = await findRun(host, runId, cwd, scope);
  return run ? { kind: 'run', run } : { kind: 'missing' };
}

/**
 * Re-read a queued start until it is no longer queued, or `deadlineAt` passes, which returns
 * it still queued. It only reads: a drain of the start's host admits it.
 */
export async function awaitAdmission(
  host: CliReaders,
  request: ResourceStartRequestInspection
): Promise<Exclude<RunTarget, { kind: 'queued' }>>;
export async function awaitAdmission(
  host: CliReaders,
  request: ResourceStartRequestInspection,
  deadlineAt: number | undefined
): Promise<RunTarget>;
export async function awaitAdmission(
  host: CliReaders,
  request: ResourceStartRequestInspection,
  deadlineAt = Number.POSITIVE_INFINITY
): Promise<RunTarget> {
  let target: RunTarget = { kind: 'queued', request };
  while (target.kind === 'queued') {
    const left = deadlineAt - Date.now();
    if (left <= 0) break;
    await Bun.sleep(Math.min(TRANSCRIPT_POLL_INTERVAL_MS, left));
    target = await readRunTarget(host, request.id);
  }
  return target;
}

/** How the start of an id with no run ended, or undefined when no start had the id. */
export function missingStartMessage({ start }: Pick<MissingTarget, 'start'>): string | undefined {
  return start === undefined ? undefined : `Its start was ${start}, so no run exists.`;
}

export function missingRunLines(runId: string, target: Pick<MissingTarget, 'start'>): string[] {
  const message = missingStartMessage(target);
  return [`Workflow run not found: ${runId}`, ...(message === undefined ? [] : [message])];
}
