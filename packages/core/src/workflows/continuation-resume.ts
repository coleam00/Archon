import { tellOperator } from '@archon/paths/operator-warning';
import {
  CONTINUATION_GIVEN_UP_METADATA_KEY,
  type ContinuationGiveUp,
} from '@archon/workflows/schemas/continuation-give-up';
import {
  continuationRefusal,
  needsOperator,
  type ContinuationRefusalReason,
} from '@archon/workflows/schemas/continuation-refusal';
import * as runSource from '@archon/workflows/run-source';
import { resolveRunSourceCapture } from '@archon/workflows/workflow-source';
import {
  CONTINUATION_RETRY_MS,
  WorkflowResourceBusyError,
  deadlineWaitCursor,
  executionClaim,
  leasedResumeCursor,
  missingResumeCheckout,
  type IWorkflowStore,
  type LiveUnknownOutcome,
  type ResumeRefusedState,
  type ResumeRequestCursor,
  type WorkflowResumeCursor,
} from '@archon/workflows/store';
import { operatorDeclarations } from '../operations/operator-declarations';
import type { OwnedRunHooks } from '../services/owned-run-hooks';
import { startRunLiveOwner } from '../services/run-live-owner';
import {
  alreadyContinuing,
  resumeRefusalOf,
  type ResumeRefusal,
} from '../operations/workflow/resume-refusal';
import { assertSourceHere } from '../operations/workflow/run-actions';
import { resolveRunWorkflow } from './resolve-run-workflow';
import { assertResumeAiReady, needsAiRepair } from './resume-ai';
import { containerRunOptions, releaseContainerOnSignal, type RunContainer } from './run-container';
import {
  CONTINUATION_PASS_SIZE,
  countSourceFailure,
  eligibleDueContinuations,
  forgetSourceFailures,
} from './continuation-eligibility';
import { createLogger } from '@archon/paths';
import { releaseRunContainer } from '@archon/workflows/container-gate';
import { assertRunCredentials } from '@archon/workflows/run-preflight';
import type {
  IWorkflowEngine,
  WorkflowResumeAdmission,
  WorkflowResumeOptions,
  WorkflowResumeInput,
} from '@archon/workflows/engine-port';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import {
  CLI_WORKFLOW_SURFACE,
  type IWorkflowPlatform,
  type WorkflowDeps,
  spellRunCommand,
} from '@archon/workflows/deps';
import {
  OUTCOME_UNKNOWN_STOP_METADATA,
  unknownOutcomeStopMessage,
} from '@archon/workflows/unknown-outcome';
import {
  RESUMABLE_WORKFLOW_STATUSES,
  answeredPauseContinuation,
  assertRunFilesNotRetired,
  continuableSourceRelease,
  isContainerRun,
  isScheduledWorkflowResume,
  overduePause,
  pendingWorkflowWaitDeadline,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';

const log = createLogger('workflow-continuation-host');

/** Operator guidance for a run whose frozen source cannot be verified, shared by every host. */
export function unverifiableSourceGuidance(
  runId: string,
  error: runSource.WorkflowSourceIntegrityError
): string {
  return `frozen workflow source cannot be verified (${error.path ?? 'path unavailable: invalid recorded source metadata'}). Resume on the owning host with ${operatorDeclarations.runResume.name} (on the CLI: \`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}\`), or abandon with ${operatorDeclarations.runAbandon.name} (on the CLI: \`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}\`).`;
}
/**
 * A continuation's admission: accepted, refused (with the run unchanged, except as
 * `source_unavailable` says), or unavailable on this host (its source, project or destination
 * cannot be resolved here).
 */
export type ContinuationAdmission =
  | {
      kind: 'accepted';
      run: WorkflowRun;
      workflow: ResolvedWorkflow;
      settled: WorkflowResumeAdmission['settled'];
    }
  /** `error` is what was thrown, when the refusal came from one, for diagnostics. */
  | { kind: 'refused'; refusal: ResumeRefusal; error?: unknown }
  | { kind: 'unavailable'; reason: string; sourceError?: runSource.WorkflowSourceIntegrityError };

/** What a run whose workflow cannot be resolved gets: a refusal when this version rejects it. */
function withoutWorkflow(
  found: Extract<Awaited<ReturnType<typeof resolveRunWorkflow>>, { ok: false }>
): ContinuationAdmission {
  const { message: reason, sourceError, loadError: error } = found;
  return error
    ? { kind: 'refused', refusal: resumeRefusalOf(error), error }
    : { kind: 'unavailable', reason, sourceError };
}

export type ContinuationContext =
  | {
      kind: 'ready';
      platform: IWorkflowPlatform;
      conversationId: string;
      /** Runs once the resume is accepted, before the run executes; a refused one never calls it. */
      onAccepted?: () => Promise<void>;
    }
  | { kind: 'unavailable'; reason: string };

/** What a host passes through to the execution of a resumed run. */
export interface ResumeExecutionOptions
  extends Pick<WorkflowResumeOptions, 'deferScratchCleanup'>,
    Pick<WorkflowResumeInput, 'rerun'>,
    OwnedRunHooks {
  /**
   * Restart the container of `run`, which the engine has admitted, for a surface that can
   * (`restartRunContainer`). A surface that omits it refuses every container run.
   */
  restartContainer?: (
    run: WorkflowRun,
    cwd: string
  ) => Promise<{ cwd: string; container: RunContainer }>;
}

/**
 * The project a run belongs to: where its workflow source resolves and what the engine needs,
 * or why the run cannot continue in it here.
 */
export type ResolvedProject =
  | {
      kind: 'ready';
      /**
       * Where a run that recorded no workflow source finds its workflow. Undefined for a run with
       * no project: its own working path, which may be the only checkout that holds it.
       */
      sourceCwd: string | undefined;
      options: Pick<WorkflowResumeOptions, 'codebaseId' | 'baseBranch' | 'resolveChildIsolation'>;
    }
  | Exclude<ContinuationAdmission, { kind: 'accepted' }>;
/** Resolves a run's registered project from host-owned records (codebases, isolation). */
export type ResolveProject = (
  run: WorkflowRun,
  resumer: { platform: IWorkflowPlatform; userId: string | undefined }
) => Promise<ResolvedProject>;

const resolveWithoutRecords: ResolveProject = async run =>
  run.codebase_id
    ? {
        kind: 'unavailable',
        reason: `run belongs to codebase ${run.codebase_id}, which only the Archon host that registered it can resolve`,
      }
    : { kind: 'ready', sourceCwd: undefined, options: {} };

/**
 * Why the workflow source a run recorded cannot be read here, if it cannot. A source that is gone
 * fails the run and another home's run is refused (`assertSourceHere`); any other unreadable or
 * unverifiable source leaves it unchanged, `unavailable` on this host.
 */
async function recordedSourceUnavailable(
  store: IWorkflowStore,
  run: WorkflowRun
): Promise<Exclude<ContinuationAdmission, { kind: 'accepted' }> | undefined> {
  try {
    // Retention is named before missing files: it is what removed them.
    assertRunFilesNotRetired(run);
    await assertSourceHere(store, run);
    await resolveRunSourceCapture(run.metadata);
    return undefined;
  } catch (error) {
    const refusal = resumeRefusalOf(error);
    if (refusal !== undefined) return { kind: 'refused', refusal, error };
    if (!(error instanceof runSource.WorkflowSourceIntegrityError)) throw error;
    return {
      kind: 'unavailable',
      reason: `its recorded workflow source is unavailable: ${error.message}`,
      sourceError: error,
    };
  }
}

/**
 * Continue a run: the one path of an operator's resume, on any surface, and of a wake pass. Each
 * surface supplies where the run's messages go (`resolveContext`); one that can restart a
 * container, how (`restartContainer`); and a process that executes only this run, its signal
 * handling and PID (`OwnedRunHooks`).
 *
 * Without `resolveProject`, a run of a registered project stays unavailable.
 */
export async function resumeRunContinuation(
  host: { deps: WorkflowDeps; engine: IWorkflowEngine },
  runId: string,
  resolveContext: (run: WorkflowRun) => Promise<ContinuationContext>,
  cursor?: ResumeRequestCursor,
  options: { actorUserId?: string; resolveProject?: ResolveProject } & ResumeExecutionOptions = {}
): Promise<ContinuationAdmission> {
  const run = await host.deps.store.getWorkflowRun(runId);
  if (!run) return { kind: 'unavailable', reason: 'run no longer exists' };
  if (!continuable(run, cursor)) return { kind: 'refused', refusal: notContinuable(run) };
  // Read before anything this host checks: a missing directory or source would otherwise hide
  // that the checkout is gone everywhere, or count toward a source give-up while a removal
  // that can still fail holds it.
  const released = await host.deps.store.readCheckoutRefusal(run.id);
  if (released) return { kind: 'refused', refusal: resumeRefusalOf(released), error: released };
  const sourceMissing = await recordedSourceUnavailable(host.deps.store, run);
  if (sourceMissing) return sourceMissing;
  if (!run.working_path) return { kind: 'unavailable', reason: 'run has no recorded working path' };
  if (isContainerRun(run) && !options.restartContainer)
    return {
      kind: 'unavailable',
      reason: `it runs in a container, which only \`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}\` on the host that runs it can restart`,
    };
  const {
    resolveProject = resolveWithoutRecords,
    actorUserId,
    deferScratchCleanup,
    ...hooks
  } = options;
  const context = await resolveContext(run);
  if (context.kind === 'unavailable') return context;
  const userId = actorUserId ?? run.user_id ?? undefined;
  const project = await resolveProject(run, { platform: context.platform, userId });
  if (project.kind !== 'ready') return project;
  const cwd = run.working_path;
  // Before the workflow or a provider is looked up in it, which would report another cause.
  const missing = await missingResumeCheckout(host.deps.store, run);
  if (missing) return { kind: 'refused', refusal: resumeRefusalOf(missing), error: missing };
  const source = await resolveRunWorkflow(
    host.deps,
    run,
    project.sourceCwd ?? cwd,
    context.platform
  );
  if (!source.ok) return withoutWorkflow(source);
  return resumeWithLiveOwner(
    host,
    {
      platform: context.platform,
      conversationId: context.conversationId,
      cwd,
      legacyWorkflow: source.workflow,
      userMessage: run.user_message ?? '',
      origin: run.origin ?? undefined,
      run,
      cursor,
      rerun: options.rerun,
      options: { ...project.options, deferScratchCleanup, source: source.source },
    },
    hooks,
    context.onAccepted
  );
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
type UnleasedResumeInput = Omit<
  WorkflowResumeInput,
  'cursor' | 'legacyWorkflow' | 'options' | 'prepareExecution'
> & {
  cursor?: ResumeRequestCursor;
  legacyWorkflow: ResolvedWorkflow;
  options: WorkflowResumeOptions;
};

async function resumeWithLiveOwner(
  { deps, engine }: { deps: WorkflowDeps; engine: IWorkflowEngine },
  input: UnleasedResumeInput,
  {
    guardOwnedRun,
    detachedProcessPid,
    restartContainer,
  }: Omit<ResumeExecutionOptions, 'deferScratchCleanup'>,
  onAccepted: (() => Promise<void>) | undefined
): Promise<ContinuationAdmission> {
  const { run, cwd, legacyWorkflow: workflow } = input;
  try {
    const { codebaseId } = input.options;
    const preparedAi = await assertResumeAiReady(deps, workflow, run, { cwd, codebaseId });
    const owner = await startRunLiveOwner(run.id, { detachedProcessPid });
    let claim: string | null | undefined;
    let interrupted: Error | undefined;
    const throwIfInterrupted = (): void => {
      if (interrupted) throw interrupted;
    };
    let releaseGuard: (() => void) | undefined;
    const release = async (): Promise<void> => {
      releaseGuard?.();
      await owner.close().catch((error: unknown) => {
        log.error({ err: error, runId: run.id }, 'workflow_continuation_owner_close_failed');
        tellOperator(`Run ${run.id}'s owner did not close cleanly: ${(error as Error).message}`);
      });
    };
    let container: RunContainer | undefined;
    try {
      releaseGuard = guardOwnedRun?.({
        runId: run.id,
        liveOwner: owner,
        getExecutionClaim: () => claim,
        interruptPreparation: reason => (interrupted ??= reason),
        teardown: () => releaseContainerOnSignal(deps, run.id, container, owner),
      });
      const options: WorkflowResumeOptions = {
        ...input.options,
        onExecutionClaimed: claimed => (claim = claimed),
      };
      const admission = await engine.resume({
        ...input,
        cursor: leasedResumeCursor(input.cursor, owner.lease),
        options,
        // A throw here fails the admitted run, which can then be resumed again.
        prepareExecution: async admitted => {
          throwIfInterrupted();
          const prepared = { cwd, options };
          if (isContainerRun(admitted) && restartContainer) {
            const lane = await restartContainer(admitted, cwd);
            container = lane.container;
            throwIfInterrupted();
            const { execContext } = container;
            await assertRunCredentials(deps, preparedAi, { cwd: lane.cwd, execContext });
            prepared.cwd = lane.cwd;
            prepared.options = { ...options, ...containerRunOptions(container, workflow) };
          }
          await onAccepted?.();
          throwIfInterrupted();
          // From here a signal settles the run under this claim. Await nothing between the check
          // and this line: a signal there would do neither.
          claim = executionClaim(admitted.metadata);
          return prepared;
        },
      });
      const settled = admission.settled.finally(release);
      // Hosts may attach their settlement handler after other admissions finish.
      void settled.catch(() => undefined);
      return { kind: 'accepted', run, workflow, settled };
    } catch (error) {
      // Under the lock, so the next resume cannot start the container before this stops it.
      if (container) await releaseRunContainer(deps, run.id, container, 'failed');
      await release();
      throw error;
    }
  } catch (error) {
    const refusal = resumeRefusalOf(error);
    if (refusal === undefined) throw error;
    return { kind: 'refused', refusal, error };
  }
}

/** Why `continuable` refused `run`: another process is executing it, or its status ended. */
function notContinuable(run: WorkflowRun): ResumeRefusal {
  return run.status === 'running'
    ? alreadyContinuing(run.id)
    : {
        kind: 'not_resumable',
        message: `Run ${run.id} cannot continue from status '${run.status}'.`,
        // As when the store's claim finds it: what ended the run may have come first here too.
        lostClaim: { runId: run.id, status: run.status },
      };
}

function continuationCursor(run: WorkflowRun): WorkflowResumeCursor | undefined {
  const release = continuableSourceRelease(run);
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

/**
 * What a wake pass reports for one run. `archon workflow wake --json` prints these kinds, so
 * a refusal is projected onto them rather than reported as `refused`.
 */
export type WakeAdmission =
  | Exclude<ContinuationAdmission, { kind: 'refused' }>
  | { kind: 'not-accepted' }
  /** The run's resource is full; it stays paused and keeps its place as a capacity waiter. */
  | {
      kind: 'waiting_for_capacity';
      blocker: WorkflowResourceBusyError['blocker'];
      message: string;
    }
  /** The run's resource is full; it stays failed or not-ready paused and holds no place. */
  | {
      kind: 'resource_busy';
      blocker: WorkflowResourceBusyError['blocker'];
      refusal: Exclude<ResumeRefusedState, 'waiting'>;
      message: string;
    }
  /** The install's run limit is full; the run keeps its state and a later wake retries it. */
  | { kind: 'run_limit_full'; message: string }
  /** Attention shows a paused run refused for one of these, and a later wake retries it. */
  | { kind: ContinuationRefusalReason; message: string }
  /** The run is another Archon home's, which continues it; nothing was written. */
  | { kind: 'other_home'; message: string; host?: string }
  | { kind: 'failed'; error: unknown };

/** The wake pass's projection of an admission. */
export function wakeAdmission(admission: ContinuationAdmission): WakeAdmission {
  if (admission.kind !== 'refused') return admission;
  const { refusal } = admission;
  switch (refusal.kind) {
    case 'resource_busy':
      return refusal.state === 'waiting'
        ? { kind: 'waiting_for_capacity', blocker: refusal.blocker, message: refusal.message }
        : {
            kind: 'resource_busy',
            blocker: refusal.blocker,
            refusal: refusal.state,
            message: refusal.message,
          };
    case 'run_limit_full':
      return { kind: 'run_limit_full', message: refusal.message };
    case 'requirement_unmet':
    case 'checkout_unlinked':
    case 'ai_not_ready':
    case 'checkout_missing':
    case 'workflow_not_loadable':
    case 'source_home_unknown':
      return { kind: refusal.kind, message: refusal.message };
    case 'other_home':
      return refusal;
    case 'run_files_retired':
      return { kind: 'unavailable', reason: refusal.message };
    // Reported failed. A wake pass retries it while a removal holds the checkout, and records
    // a give-up once the checkout is gone (`recordCheckoutGone`).
    case 'checkout_released':
    // Reported failed, and retried by a later pass.
    case 'checkout_unverified':
    // Reported failed: the pass fails the run (`stopOnUnknownOutcome`).
    case 'outcome_unknown':
    // Reported failed: the resume already failed the run, or dropped its schedule.
    case 'source_unavailable':
    case 'rerun_refused': // Never met: a wake names no steps to do again.
      return { kind: 'failed', error: new Error(refusal.message, { cause: admission.error }) };
    // Clears when the holder ends, or the hold is withdrawn, so a later pass retries it as it does
    // a busy resource.
    case 'item_held':
    case 'checkout_held':
    case 'held':
    case 'not_resumable':
    case 'awaiting_answer':
    case 'live_owner':
    case 'owner_unreachable':
    case 'already_continuing':
      return { kind: 'not-accepted' };
    default: {
      const unhandled: never = refusal;
      throw new Error(`wakeAdmission: unhandled refusal ${JSON.stringify(unhandled)}`);
    }
  }
}

export type ContinuationWakeOutcome = { runId: string; deferError?: unknown } & WakeAdmission;

type ContinuationStore = Pick<
  IWorkflowStore,
  | 'canBeShared'
  | 'listDueWorkflowContinuations'
  | 'deferWorkflowContinuation'
  | 'expireAttentionWait'
  | 'updateWorkflowRun'
  | 'failWorkflowRun'
>;
const warnedRuns = new Set<string>();

export async function wakeDueWorkflowContinuations(
  store: ContinuationStore,
  now: Date,
  resume: (run: WorkflowRun, cursor: WorkflowResumeCursor) => Promise<ContinuationAdmission>
): Promise<ContinuationWakeOutcome[]> {
  const due = await eligibleDueContinuations(store, now, CONTINUATION_PASS_SIZE);
  return Promise.all(
    due.map(async (run): Promise<ContinuationWakeOutcome> => {
      let cursor: WorkflowResumeCursor | undefined;
      try {
        cursor = await dueCursor(store, run, now);
      } catch (error) {
        // Not deferred: the question is still open and overdue, so the next pass tries again.
        log.error({ err: error, runId: run.id }, 'workflow_continuation_expiry_failed');
        return { runId: run.id, kind: 'failed', error };
      }
      if (!cursor) {
        log.warn({ runId: run.id }, 'workflow_continuation_due_cursor_missing');
        return {
          runId: run.id,
          kind: 'unavailable',
          reason: 'due continuation has no wake cursor',
        };
      }
      return wakeContinuation(store, run, cursor, now, resume);
    })
  );
}

/**
 * The cursor `run` continues from. A question past its deadline is expired first: whether that
 * write or an operator's answer landed, it is answered then, and the run continues from it.
 */
async function dueCursor(
  store: Pick<ContinuationStore, 'expireAttentionWait'>,
  run: WorkflowRun,
  now: Date
): Promise<WorkflowResumeCursor | undefined> {
  const overdue = overduePause(run, now);
  if (!overdue) return continuationCursor(run);
  await store.expireAttentionWait(run.id, overdue.pauseId, now);
  return { kind: 'answered', ...overdue };
}

/** Resume `run` at `cursor`, and settle or defer a resume that was not accepted. */
export async function wakeContinuation(
  store: ContinuationStore,
  run: WorkflowRun,
  cursor: WorkflowResumeCursor,
  now: Date,
  resume: (run: WorkflowRun, cursor: WorkflowResumeCursor) => Promise<ContinuationAdmission>
): Promise<ContinuationWakeOutcome> {
  let outcome: ContinuationWakeOutcome;
  let admission: ContinuationAdmission | undefined;
  try {
    admission = await resume(run, cursor);
    outcome = { runId: run.id, ...wakeAdmission(admission) };
    if (outcome.kind === 'failed')
      log.warn({ err: outcome.error, runId: run.id }, 'workflow_continuation_resume_failed');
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
  if (admission !== undefined && (await endsWithoutRetry(store, run, cursor, admission)))
    return outcome;
  if (await sourceFailureLimitReached(store, outcome, cursor)) return outcome;
  if (outcome.kind === 'accepted') forgetSourceFailures(run.id);
  if (outcome.kind !== 'accepted') await deferRefused(store, run, outcome, now, cursor);
  return outcome;
}

/**
 * Record when a refused continuation may be tried again, and why it was refused when that is
 * something an operator is shown (`needsOperator`). A failed write is reported on the outcome.
 *
 * A full slot adds no delay: the due list leaves the run out until its slot has room
 * (`resumeRunHolder`). The time is still written, because a follow of `workflow run` may be the
 * run's only waker and tells one refused attempt from the next by it. Nor does a paused run whose
 * files another machine may have: this host skips it from now on (`eligibleDueContinuations`),
 * and the machine that has them must not wait.
 */
async function deferRefused(
  store: Pick<ContinuationStore, 'deferWorkflowContinuation'>,
  run: WorkflowRun,
  outcome: ContinuationWakeOutcome,
  now: Date,
  cursor: WorkflowResumeCursor
): Promise<void> {
  const runId = run.id;
  const noDelay =
    outcome.kind === 'waiting_for_capacity' ||
    (outcome.kind === 'source_home_unknown' && run.status === 'paused');
  const delay = noDelay ? 0 : CONTINUATION_RETRY_MS;
  try {
    const retryAt = new Date(now.getTime() + delay).toISOString();
    const refused = needsOperator(outcome) ? continuationRefusal(run.metadata, outcome) : undefined;
    await store.deferWorkflowContinuation(runId, retryAt, cursor, refused);
  } catch (error) {
    log.error({ err: error, runId }, 'workflow_continuation_defer_failed');
    outcome.deferError = error;
  }
}

/**
 * Settle a refusal instead of deferring it: a gone checkout is given up on, a run holding an
 * unknown outcome is ended, and a failed run refused for what an operator must clear stands as
 * failed. False when the refusal is one to retry, or settling the run failed and the wake must
 * defer it as before.
 */
async function endsWithoutRetry(
  store: ContinuationStore,
  run: WorkflowRun,
  cursor: WorkflowResumeCursor,
  admission: ContinuationAdmission
): Promise<boolean> {
  if (checkoutGone(admission)) {
    await recordCheckoutGone(store, run, cursor);
    return true;
  }
  if (admission.kind === 'refused' && admission.refusal.kind === 'outcome_unknown')
    return stopOnUnknownOutcome(store, run, admission.refusal.outcomes);
  if (run.status === 'failed' && admission.kind === 'refused' && onlyOperatorClears(admission))
    return dropRefusedSchedule(store, run);
  // The resume settled the run itself (`failOnGoneSource`), or the run is another home's: this
  // host has nothing to retry.
  return (
    admission.kind === 'refused' &&
    (admission.refusal.kind === 'source_unavailable' || admission.refusal.kind === 'other_home')
  );
}

/**
 * Whether only an operator can clear what refused `admission`. A missing directory can come back
 * without one, another machine can have the run's files, and an AI configuration check can fail
 * for a cause outside the configuration.
 */
function onlyOperatorClears({
  refusal,
  error,
}: Extract<ContinuationAdmission, { kind: 'refused' }>): boolean {
  if (refusal.kind === 'ai_not_ready') return needsAiRepair(error);
  return (
    needsOperator(refusal) &&
    refusal.kind !== 'checkout_missing' &&
    refusal.kind !== 'source_home_unknown'
  );
}

/**
 * The store refused `admission` because no record of the run's checkout is active. A removal
 * still in progress may fail and leave the checkout in place, so that refusal is retried.
 */
function checkoutGone(admission: ContinuationAdmission): boolean {
  return (
    admission.kind === 'refused' &&
    admission.refusal.kind === 'checkout_released' &&
    admission.refusal.gone
  );
}

/**
 * End the wait of a run whose pass stopped between storing an unknown-outcome failure and
 * failing the run (a crash, a kill, a full disk). No automatic claim continues it, so a wake
 * would otherwise defer it forever. A paused run is failed with stop reason `outcome_unknown`,
 * as its pass would have, and only while it still carries that pass's claim, so a run someone
 * claimed since is left alone. A failed run with a scheduled resume has its schedule dropped
 * and gets stop reason `outcome_unknown` (`OUTCOME_UNKNOWN_STOP_METADATA`), since its pass
 * recorded another. Attention lists the run either way. False when the write failed, so the
 * pass defers the run and the next wake tries again.
 */
async function stopOnUnknownOutcome(
  store: Pick<ContinuationStore, 'failWorkflowRun' | 'updateWorkflowRun'>,
  run: WorkflowRun,
  outcomes: readonly LiveUnknownOutcome[]
): Promise<boolean> {
  log.warn({ runId: run.id, outcomes }, 'workflow_continuation_outcome_unknown');
  try {
    if (run.status === 'failed') {
      await store.updateWorkflowRun(run.id, {
        metadata: { scheduled_resume: null, ...OUTCOME_UNKNOWN_STOP_METADATA },
      });
      return true;
    }
    await store.failWorkflowRun(
      run.id,
      unknownOutcomeStopMessage(CLI_WORKFLOW_SURFACE, run.workflow_name, run.id, outcomes),
      {
        exitReason: 'outcome_unknown',
        expectedExecutionClaim: executionClaim(run.metadata),
        pausedUnderClaim: true,
      }
    );
    return true;
  } catch (error) {
    log.error({ err: error, runId: run.id }, 'workflow_continuation_outcome_unknown_stop_failed');
    tellOperator(
      `That run ${run.id} ended with an unknown outcome could not be recorded, and the next wake tries again: ${(error as Error).message}`
    );
    return false;
  }
}

/**
 * Drop the scheduled resume of a failed run that only an operator can unblock, so attention,
 * which hides a failed run while it has a schedule, lists it as failed. A resume then says why it
 * cannot continue. Only an older version schedules a failed run; a paused one records the refusal
 * instead (`deferRefused`). False when the write failed, so the pass defers the run.
 */
async function dropRefusedSchedule(
  store: Pick<ContinuationStore, 'updateWorkflowRun'>,
  run: WorkflowRun
): Promise<boolean> {
  try {
    await store.updateWorkflowRun(run.id, { metadata: { scheduled_resume: null } });
    return true;
  } catch (error) {
    log.error({ err: error, runId: run.id }, 'workflow_continuation_schedule_drop_failed');
    tellOperator(
      `Run ${run.id}'s scheduled resume could not be dropped, and the next wake tries again: ${(error as Error).message}`
    );
    return false;
  }
}

/**
 * Record that no wake resumes `run` again: its checkout is gone. Every wake pass skips a run
 * with this record, and attention shows it, until a resume clears it or the run ends. A
 * failed run's scheduled resume is dropped in the same write, so it stands as a failed run
 * nothing moves on, which the item's stop lists.
 */
async function recordCheckoutGone(
  store: Pick<ContinuationStore, 'updateWorkflowRun'>,
  run: WorkflowRun,
  cursor: WorkflowResumeCursor
): Promise<void> {
  log.warn({ runId: run.id, path: run.working_path }, 'workflow_continuation_checkout_gone');
  await recordGiveUp(
    store,
    run.id,
    { reason: 'checkout_gone', attempts: 1, path: run.working_path, cursor },
    run.status === 'failed' ? { scheduled_resume: null } : {}
  );
}

/** Record on the run that this host gave up on it, so attention shows it after a restart. */
async function recordGiveUp(
  store: Pick<ContinuationStore, 'updateWorkflowRun'>,
  runId: string,
  giveUp: Omit<ContinuationGiveUp, 'at'>,
  metadata: WorkflowRun['metadata'] = {}
): Promise<void> {
  try {
    await store.updateWorkflowRun(runId, {
      metadata: {
        ...metadata,
        [CONTINUATION_GIVEN_UP_METADATA_KEY]: { at: new Date().toISOString(), ...giveUp },
      },
    });
  } catch (error) {
    // The host still stops resuming it; only the record attention reads is missing.
    log.error({ err: error, runId }, 'workflow_continuation_give_up_record_failed');
    tellOperator(
      `That run ${runId} is no longer resumed by itself could not be recorded: ${(error as Error).message}`
    );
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
    const { count, gaveUp } = countSourceFailure(runId, cursor);
    if (gaveUp) {
      if (!warnedRuns.has(runId)) {
        warnedRuns.add(runId);
        log.warn(
          { err: sourceError, runId, path: sourceError.path, attempts: count },
          `This host stopped automatically resuming run ${runId}: ${unverifiableSourceGuidance(runId, sourceError)}`
        );
        await recordGiveUp(store, runId, {
          attempts: count,
          path: sourceError.path ?? null,
          cursor,
        });
      }
      return true;
    }
  }
  return false;
}
