import { CONTINUATION_GIVEN_UP_METADATA_KEY } from '@archon/workflows/schemas/continuation-give-up';
import * as runSource from '@archon/workflows/run-source';
import { RunFilesRetiredError, resolveRecordedRunSource } from '@archon/workflows/workflow-source';
import {
  CONTINUATION_RETRY_MS,
  WorkflowNotResumableError,
  RunLimitError,
  WorkflowResourceBusyError,
  resumeCursorMatches,
  deadlineWaitCursor,
  leasedResumeCursor,
  type IWorkflowStore,
  type ResumeRefusal,
} from '@archon/workflows/store';
import { startRunLiveOwner, RunLiveOwnerAlreadyOwnedError } from '../services/run-live-owner';
import { resolveRunWorkflow } from './resolve-run-workflow';
import { createLogger, getArchonWorkspacesPath } from '@archon/paths';
import type {
  IWorkflowEngine,
  WorkflowResumeAdmission,
  WorkflowResumeOptions,
  WorkflowResumeInput,
} from '@archon/workflows/engine-port';
import type { IWorkflowPlatform, WorkflowDeps } from '@archon/workflows/deps';
import type { ResumeRequestCursor, WorkflowResumeCursor } from '@archon/workflows/store';
import {
  RESUMABLE_WORKFLOW_STATUSES,
  answeredPauseContinuation,
  isContainerRun,
  isScheduledWorkflowResume,
  readSourceRelease,
  pendingWorkflowWaitDeadline,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';

const log = createLogger('workflow-continuation-host');

/** Operator guidance for a run whose frozen source cannot be verified, shared by every host. */
export function unverifiableSourceGuidance(
  runId: string,
  error: runSource.WorkflowSourceIntegrityError
): string {
  return `frozen workflow source cannot be verified (${error.path ?? 'path unavailable: invalid recorded source metadata'}). Resume on the owning host with archon workflow resume ${runId}, or abandon with archon workflow abandon ${runId}.`;
}
export type ContinuationAdmission =
  | { kind: 'accepted'; run: WorkflowRun; settled: WorkflowResumeAdmission['settled'] }
  | { kind: 'not-accepted' }
  /** The run's resource is full; it stays paused and keeps its place as a capacity waiter. */
  | {
      kind: 'waiting_for_capacity';
      blocker: WorkflowResourceBusyError['blocker'];
      /** The refusal as an operator reads it (`WorkflowResourceBusyError`). */
      message: string;
    }
  /** The run's resource is full; it stays failed or not-ready paused and holds no place. */
  | {
      kind: 'resource_busy';
      blocker: WorkflowResourceBusyError['blocker'];
      refusal: Exclude<ResumeRefusal, 'waiting'>;
      message: string;
    }
  /** The install's run limit is full; the run keeps its state and a later wake retries it. */
  | { kind: 'run_limit_full'; message: string }
  | { kind: 'unavailable'; reason: string; sourceError?: runSource.WorkflowSourceIntegrityError };
export type ContinuationContext =
  | { kind: 'ready'; platform: IWorkflowPlatform; conversationId: string }
  | { kind: 'unavailable'; reason: string };

/** The project a run belongs to: where its workflow source resolves and what the engine needs. */
export interface ResolvedProject {
  sourceCwd: string;
  options: Pick<WorkflowResumeOptions, 'codebaseId' | 'baseBranch' | 'resolveChildIsolation'>;
}
/** Resolves a run's registered project from host-owned records (codebases, child isolation). */
export type ResolveProject = (
  run: WorkflowRun,
  resumer: { platform: IWorkflowPlatform; userId: string | undefined }
) => Promise<ResolvedProject>;

/** Why the workflow source a run recorded cannot be read, if it cannot. */
async function recordedSourceUnavailable(
  run: WorkflowRun
): Promise<Extract<ContinuationAdmission, { kind: 'unavailable' }> | undefined> {
  try {
    await resolveRecordedRunSource(run);
    return undefined;
  } catch (error) {
    if (error instanceof RunFilesRetiredError)
      return { kind: 'unavailable', reason: error.message };
    if (!(error instanceof runSource.WorkflowSourceIntegrityError)) throw error;
    return {
      kind: 'unavailable',
      reason: `its recorded workflow source is unavailable: ${error.message}`,
      sourceError: error,
    };
  }
}

/**
 * Resume without host records. Registered codebases require `resolveProject` or stay unavailable.
 * Codebase-less runs resolve source from the Archon workspaces directory.
 */
export async function resumeRunContinuation(
  host: { deps: WorkflowDeps; engine: IWorkflowEngine },
  runId: string,
  resolveContext: (run: WorkflowRun) => Promise<ContinuationContext>,
  cursor?: ResumeRequestCursor,
  options: { actorUserId?: string; resolveProject?: ResolveProject } & Pick<
    WorkflowResumeOptions,
    'deferScratchCleanup'
  > = {}
): Promise<ContinuationAdmission> {
  const run = await host.deps.store.getWorkflowRun(runId);
  if (!run) return { kind: 'unavailable', reason: 'run no longer exists' };
  if (!continuable(run, cursor)) return { kind: 'not-accepted' };
  const sourceMissing = await recordedSourceUnavailable(run);
  if (sourceMissing) return sourceMissing;
  if (!run.working_path) return { kind: 'unavailable', reason: 'run has no recorded working path' };
  if (isContainerRun(run)) {
    return { kind: 'unavailable', reason: 'container isolation requires manual workflow resume' };
  }
  const { resolveProject, actorUserId, ...executionOptions } = options;
  if (run.codebase_id && !resolveProject) {
    return {
      kind: 'unavailable',
      reason: `run belongs to codebase ${run.codebase_id}, which only the Archon host that registered it can resolve; resume it there with archon workflow resume ${run.id}`,
    };
  }
  const context = await resolveContext(run);
  if (context.kind === 'unavailable') return context;
  const userId = actorUserId ?? run.user_id ?? undefined;
  const project: ResolvedProject = resolveProject
    ? await resolveProject(run, { platform: context.platform, userId })
    : { sourceCwd: getArchonWorkspacesPath(), options: {} };
  const source = await resolveRunWorkflow(host.deps, run, project.sourceCwd, context.platform);
  if (!source.ok)
    return { kind: 'unavailable', reason: source.message, sourceError: source.sourceError };
  return resumeWithLiveOwner(host.engine, {
    platform: context.platform,
    conversationId: context.conversationId,
    cwd: run.working_path,
    legacyWorkflow: source.workflow,
    userMessage: run.user_message ?? '',
    origin: run.origin ?? undefined,
    run,
    cursor,
    options: { ...project.options, ...executionOptions },
  });
}

/**
 * A failed or paused run continues. A `running` run continues only under the `ownerless`
 * cursor of an operator's resume, which `resumeWorkflow` checked; the store refuses it if
 * its claim moved since.
 */
function continuable(run: WorkflowRun, cursor: ResumeRequestCursor | undefined): boolean {
  if (run.status === 'running') return cursor?.kind === 'ownerless';
  return RESUMABLE_WORKFLOW_STATUSES.includes(run.status);
}

/** The engine's resume input before the live-owner lease is attached to its cursor. */
type UnleasedResumeInput = Omit<WorkflowResumeInput, 'cursor'> & { cursor?: ResumeRequestCursor };

async function resumeWithLiveOwner(
  engine: IWorkflowEngine,
  input: UnleasedResumeInput
): Promise<ContinuationAdmission> {
  try {
    const owner = await startRunLiveOwner(input.run.id);
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closing ??= owner.close().catch((error: unknown) => {
        log.error({ err: error, runId: input.run.id }, 'workflow_continuation_owner_close_failed');
      });
      return closing;
    };
    let accepted = false;
    try {
      const admission = await engine.resume({
        ...input,
        cursor: leasedResumeCursor(input.cursor, owner.lease),
      });
      accepted = true;
      const settled = admission.settled.finally(close);
      // Hosts may attach their settlement handler after other admissions finish.
      void settled.catch(() => undefined);
      return { kind: 'accepted', run: input.run, settled };
    } finally {
      if (!accepted) await close();
    }
  } catch (error) {
    if (
      error instanceof WorkflowNotResumableError ||
      error instanceof RunLiveOwnerAlreadyOwnedError
    )
      return { kind: 'not-accepted' };
    if (error instanceof WorkflowResourceBusyError) {
      const { blocker, refusal, message } = error;
      return refusal === 'waiting'
        ? { kind: 'waiting_for_capacity', blocker, message }
        : { kind: 'resource_busy', blocker, refusal, message };
    }
    if (error instanceof RunLimitError) return { kind: 'run_limit_full', message: error.message };
    throw error;
  }
}

function continuationCursor(run: WorkflowRun): WorkflowResumeCursor | undefined {
  const release = run.status === 'paused' ? readSourceRelease(run.metadata) : undefined;
  if (release) return { kind: 'source', ...release };
  const wait = pendingWorkflowWaitDeadline(run);
  if (wait) return deadlineWaitCursor(wait);
  const answered = answeredPauseContinuation(run);
  if (answered) return { kind: 'answered', ...answered };
  if (run.status === 'failed' && isScheduledWorkflowResume(run.metadata.scheduled_resume)) {
    return {
      kind: 'quota',
      attempt: run.metadata.scheduled_resume.attempt,
      resumeAt: run.metadata.scheduled_resume.resumeAt,
    };
  }
  return undefined;
}

export type ContinuationWakeOutcome = { runId: string; deferError?: unknown } & (
  | ContinuationAdmission
  | { kind: 'failed'; error: unknown }
);

type ContinuationStore = Pick<
  IWorkflowStore,
  'listDueWorkflowContinuations' | 'deferWorkflowContinuation' | 'updateWorkflowRun'
>;
const structuralFailures = new Map<string, { cursor: WorkflowResumeCursor; count: number }>();
const warnedRuns = new Set<string>();
const MAX_SOURCE_FAILURES = 3;

/** How many due continuations one wake pass takes. */
const CONTINUATION_PASS_SIZE = 25;

/**
 * The due continuations a wake pass on this host would take, in the order it takes them,
 * past the occurrences this host gave up on: the first `limit` of them. A pass takes
 * `CONTINUATION_PASS_SIZE`; the attention queue's `no_waker` item reads them all. Both use
 * this one rule, so they cannot disagree.
 */
export async function eligibleDueContinuations(
  store: Pick<IWorkflowStore, 'listDueWorkflowContinuations'>,
  now: Date,
  limit: number
): Promise<WorkflowRun[]> {
  const blockedCount = [...structuralFailures.values()].filter(
    state => state.count >= MAX_SOURCE_FAILURES
  ).length;
  // Blocked rows remain due for other hosts; fetch past them so they cannot starve this host.
  return (await store.listDueWorkflowContinuations(now, limit + blockedCount))
    .filter(run => {
      const state = structuralFailures.get(run.id);
      if (state && !resumeCursorMatches(run, state.cursor)) {
        structuralFailures.delete(run.id);
        return true;
      }
      return (state?.count ?? 0) < MAX_SOURCE_FAILURES;
    })
    .slice(0, limit);
}

export async function wakeDueWorkflowContinuations(
  store: ContinuationStore,
  now: Date,
  resume: (run: WorkflowRun, cursor: WorkflowResumeCursor) => Promise<ContinuationAdmission>
): Promise<ContinuationWakeOutcome[]> {
  const due = await eligibleDueContinuations(store, now, CONTINUATION_PASS_SIZE);
  return Promise.all(
    due.map(async (run): Promise<ContinuationWakeOutcome> => {
      const cursor = continuationCursor(run);
      if (!cursor) {
        log.warn({ runId: run.id }, 'workflow_continuation_due_cursor_missing');
        return {
          runId: run.id,
          kind: 'unavailable',
          reason: 'due continuation has no wake cursor',
        };
      }
      let outcome: ContinuationWakeOutcome;
      try {
        outcome = { runId: run.id, ...(await resume(run, cursor)) };
      } catch (error) {
        if (!(error instanceof runSource.WorkflowSourceIntegrityError))
          log.warn({ err: error, runId: run.id }, 'workflow_continuation_resume_failed');
        outcome = { runId: run.id, kind: 'failed', error };
      }
      if (outcome.kind === 'waiting_for_capacity' || outcome.kind === 'resource_busy')
        log.info(
          { runId: run.id, kind: outcome.kind, blocker: outcome.blocker },
          'workflow_continuation_capacity_refused'
        );
      if (outcome.kind === 'run_limit_full')
        log.info({ runId: run.id, kind: outcome.kind }, 'workflow_continuation_capacity_refused');
      if (await sourceFailureLimitReached(store, outcome, cursor)) return outcome;
      if (outcome.kind === 'accepted') structuralFailures.delete(run.id);
      if (outcome.kind !== 'accepted') {
        try {
          await store.deferWorkflowContinuation(
            run.id,
            new Date(now.getTime() + CONTINUATION_RETRY_MS).toISOString(),
            cursor
          );
        } catch (error) {
          log.error({ err: error, runId: run.id }, 'workflow_continuation_defer_failed');
          outcome.deferError = error;
        }
      }
      return outcome;
    })
  );
}

/** Record on the run that this host gave up on it, so attention shows it after a restart. */
async function recordGiveUp(
  store: Pick<ContinuationStore, 'updateWorkflowRun'>,
  runId: string,
  attempts: number,
  path: string | null,
  cursor: WorkflowResumeCursor
): Promise<void> {
  try {
    await store.updateWorkflowRun(runId, {
      metadata: {
        [CONTINUATION_GIVEN_UP_METADATA_KEY]: {
          at: new Date().toISOString(),
          attempts,
          path,
          cursor,
        },
      },
    });
  } catch (error) {
    // The host still stops resuming it; only the record attention reads is missing.
    log.error({ err: error, runId }, 'workflow_continuation_give_up_record_failed');
  }
}

async function sourceFailureLimitReached(
  store: Pick<ContinuationStore, 'updateWorkflowRun'>,
  outcome: ContinuationWakeOutcome,
  cursor: WorkflowResumeCursor
): Promise<boolean> {
  const runId = outcome.runId;
  const sourceError =
    outcome.kind === 'unavailable'
      ? outcome.sourceError
      : outcome.kind === 'failed' && outcome.error instanceof runSource.WorkflowSourceIntegrityError
        ? outcome.error
        : undefined;
  if (sourceError) {
    const count = (structuralFailures.get(runId)?.count ?? 0) + 1;
    structuralFailures.set(runId, { cursor, count });
    if (count >= MAX_SOURCE_FAILURES) {
      if (!warnedRuns.has(runId)) {
        warnedRuns.add(runId);
        log.warn(
          { err: sourceError, runId, path: sourceError.path, attempts: count },
          `This host stopped automatically resuming run ${runId}: ${unverifiableSourceGuidance(runId, sourceError)}`
        );
        await recordGiveUp(store, runId, count, sourceError.path ?? null, cursor);
      }
      return true;
    }
  }
  return false;
}
