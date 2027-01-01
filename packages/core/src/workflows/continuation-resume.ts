import {
  CONTINUATION_GIVEN_UP_METADATA_KEY,
  type ContinuationGiveUp,
} from '@archon/workflows/schemas/continuation-give-up';
import { continuationRefusal, needsOperator } from '@archon/workflows/schemas/continuation-refusal';
import * as runSource from '@archon/workflows/run-source';
import { RunFilesRetiredError, resolveRecordedRunSource } from '@archon/workflows/workflow-source';
import {
  CONTINUATION_RETRY_MS,
  WorkflowResourceBusyError,
  deadlineWaitCursor,
  executionClaim,
  leasedResumeCursor,
  missingResumeCheckout,
  type IWorkflowStore,
  type ResumeRefusedState,
} from '@archon/workflows/store';
import { operatorDeclarations } from '../operations/operator-declarations';
import type { OwnedRunHooks } from '../services/owned-run-hooks';
import { startRunLiveOwner } from '../services/run-live-owner';
import {
  alreadyContinuing,
  resumeRefusalOf,
  type ResumeRefusal,
} from '../operations/workflow/resume-refusal';
import { failOnGoneSource } from '../operations/workflow/run-actions';
import { resolveRunWorkflow } from './resolve-run-workflow';
import { assertResumeAiReady } from './resume-ai';
import {
  CONTINUATION_PASS_SIZE,
  countSourceFailure,
  eligibleDueContinuations,
  forgetSourceFailures,
} from './continuation-eligibility';
import { createLogger } from '@archon/paths';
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
import type {
  LiveUnknownOutcome,
  ResumeRequestCursor,
  WorkflowResumeCursor,
} from '@archon/workflows/store';
import {
  RESUMABLE_WORKFLOW_STATUSES,
  answeredPauseContinuation,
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
 * `source_unavailable` says), or unavailable on this host (its source, checkout or destination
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
export type ResumeExecutionOptions = Pick<WorkflowResumeOptions, 'deferScratchCleanup'> &
  OwnedRunHooks;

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
 * Why the workflow source a run recorded cannot be read, if it cannot. A source that is gone
 * fails the run (`failOnGoneSource`); any other unreadable or unverifiable source leaves it
 * unchanged, `unavailable` on this host.
 */
async function recordedSourceUnavailable(
  store: IWorkflowStore,
  run: WorkflowRun
): Promise<Exclude<ContinuationAdmission, { kind: 'accepted' }> | undefined> {
  try {
    await resolveRecordedRunSource(run);
    return undefined;
  } catch (error) {
    if (error instanceof RunFilesRetiredError)
      return { kind: 'refused', refusal: { kind: 'run_files_retired', message: error.message } };
    if (error instanceof runSource.WorkflowSourceGoneError) {
      try {
        return await failOnGoneSource(store, run, error);
      } catch (settled) {
        const refusal = resumeRefusalOf(settled);
        if (refusal === undefined) throw settled;
        return { kind: 'refused', refusal, error: settled };
      }
    }
    if (!(error instanceof runSource.WorkflowSourceIntegrityError)) throw error;
    return {
      kind: 'unavailable',
      reason: `its recorded workflow source is unavailable: ${error.message}`,
      sourceError: error,
    };
  }
}

/**
 * Continue a run outside a container: the one path of an operator's resume, on any surface, and
 * of a wake pass. Each surface supplies where the run's messages go (`resolveContext`), and a
 * process that executes only this run its signal handling and PID (`OwnedRunHooks`).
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
  if (isContainerRun(run)) {
    return { kind: 'unavailable', reason: 'container isolation requires manual workflow resume' };
  }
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
  const missing = missingResumeCheckout(run);
  if (missing) return { kind: 'refused', refusal: resumeRefusalOf(missing), error: missing };
  const source = await resolveRunWorkflow(
    host.deps,
    run,
    project.sourceCwd ?? cwd,
    context.platform
  );
  if (!source.ok)
    return { kind: 'unavailable', reason: source.message, sourceError: source.sourceError };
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
  { guardOwnedRun, detachedProcessPid }: OwnedRunHooks,
  onAccepted: (() => Promise<void>) | undefined
): Promise<ContinuationAdmission> {
  const { run, cwd, legacyWorkflow: workflow } = input;
  try {
    await assertResumeAiReady(deps, workflow, run, { cwd, codebaseId: input.options.codebaseId });
    const owner = await startRunLiveOwner(run.id, { detachedProcessPid });
    let claim: string | null | undefined;
    let releaseGuard: (() => void) | undefined;
    let releasing: Promise<void> | undefined;
    const release = (): Promise<void> => {
      if (releasing === undefined) {
        releaseGuard?.();
        releasing = owner.close().catch((error: unknown) => {
          log.error({ err: error, runId: run.id }, 'workflow_continuation_owner_close_failed');
        });
      }
      return releasing;
    };
    let accepted = false;
    try {
      releaseGuard = guardOwnedRun?.({
        runId: run.id,
        liveOwner: owner,
        getExecutionClaim: () => claim,
      });
      const options: WorkflowResumeOptions = {
        ...input.options,
        onExecutionClaimed: claimed => (claim = claimed),
      };
      const admission = await engine.resume({
        ...input,
        cursor: leasedResumeCursor(input.cursor, owner.lease),
        options,
        ...(onAccepted && {
          prepareExecution: async () => {
            await onAccepted();
            return { cwd, options };
          },
        }),
      });
      accepted = true;
      const settled = admission.settled.finally(release);
      // Hosts may attach their settlement handler after other admissions finish.
      void settled.catch(() => undefined);
      return { kind: 'accepted', run, workflow, settled };
    } finally {
      if (!accepted) await release();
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
  /** The run's user lacks a connection its workflow requires; attention shows it and a later wake retries a paused one. */
  | { kind: 'requirement_unmet'; message: string }
  /** Git does not link the run's worktree to its project; attention shows it and a later wake retries a paused one. */
  | { kind: 'checkout_unlinked'; message: string }
  /** The run's AI configuration or login cannot be used; attention shows it and a later wake retries a paused one. */
  | { kind: 'ai_not_ready'; message: string }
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
      return { kind: refusal.kind, message: refusal.message };
    case 'run_files_retired':
      return { kind: 'unavailable', reason: refusal.message };
    // Missing on this host only: no record says which host's disk holds the checkout, so the
    // run may belong to another host's live owner. The pass leaves it as it is and retries.
    case 'checkout_missing':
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
 * Record when a refused continuation may be tried again, and why it was refused when only an
 * operator can clear that. A failed write is reported on the outcome.
 *
 * A full slot adds no delay: the due list leaves the run out until its slot has room
 * (`resumeRunHolder`). The time is still written, because a follow of `workflow run` may be the
 * run's only waker and tells one refused attempt from the next by it.
 */
async function deferRefused(
  store: Pick<ContinuationStore, 'deferWorkflowContinuation'>,
  run: WorkflowRun,
  outcome: ContinuationWakeOutcome,
  now: Date,
  cursor: WorkflowResumeCursor
): Promise<void> {
  const runId = run.id;
  const delay = outcome.kind === 'waiting_for_capacity' ? 0 : CONTINUATION_RETRY_MS;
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
 * unknown outcome is ended, and a failed run refused for what only an operator can clear stands
 * as failed. False when the refusal is one to retry, or settling the run failed and the wake must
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
  if (run.status === 'failed' && admission.kind === 'refused' && needsOperator(admission.refusal))
    return dropRefusedSchedule(store, run);
  // The resume settled the run itself (`failOnGoneSource`); a later wake has nothing to retry.
  if (admission.kind === 'refused' && admission.refusal.kind === 'source_unavailable') return true;
  return false;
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
