/**
 * The run operations: what an operator does to a run, named by its id or by its item
 * (`./run-target`). Each is the implementation of its declaration in
 * `./operator-declarations`, and maps the outcome of the one engine operation that carries
 * its lifecycle rules; none restates them. Resume also continues the run it admitted through
 * the surface's `continueRun`, restart (`./run-restart-operation`) and start
 * (`./run-start-operation`) write a start the surface starts, and end-turn (`./end-turn`)
 * records a request the run's owner reads. The operator table (`./operator-operations`) holds
 * them, and every surface reaches them through it.
 */
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import {
  isResumableRunStatus,
  workflowRunStatusSchema,
} from '@archon/workflows/schemas/run-status';
import {
  readOpenRestarts,
  reportedOpenRestartSchema,
  type ReportedOpenRestart,
} from '@archon/workflows/schemas/start-acceptance';
import { isLiveRunStatus, type WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { toError } from '../utils/error';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { runEndTurnEntries } from './end-turn';
import { runReleaseContainerEntries } from './run-release-container-operation';
import { runRestartEntries } from './run-restart-operation';
import { runStartEntries } from './run-start-operation';
import { operatorDeclarations } from './operator-declarations';
import {
  notPermittedRefusal,
  notPermittedRefusalSchema,
  RunActionForbiddenError,
  UserLookupFailedError,
  type RunActor,
  type UserLookupBatchOutcome,
} from './run-authorization';
import {
  resumeStateRefusal,
  runResumeStateRefusalSchema,
  type RunContinuation,
} from './run-resume-refusal';
import {
  resolveRunTarget,
  runTargetRefusalKinds,
  runTargetRefusalSchemas,
  runTargetSchema,
  type RunTargetDeps,
} from './run-target';
import {
  abandonOwnerFacts,
  abandonOwnerSchema,
  AbandonRefusedError,
  PauseRefusedError,
  CancelRefusedError,
  isCancellableRun,
  restartCommandFor,
  resumeRefusalOf,
  type CancelWorkflowResult,
  type WorkflowOperations,
} from './workflow-operations';

/** What `runCancel` reads: the target, and the one engine operation that cancels. */
export type RunCancelDeps = RunTargetDeps & {
  operations: Pick<WorkflowOperations, 'cancelWorkflow'>;
};

export type RunOperationDeps = RunTargetDeps & {
  /** What abandon reads to name a restart it leaves alone. */
  runTargets: { store: Pick<IWorkflowStore, 'openRestarts'> };
  operations: Pick<
    WorkflowOperations,
    'cancelWorkflow' | 'abandonWorkflow' | 'pauseWorkflow' | 'resumeWorkflow'
  >;
  /**
   * Continue `run`, which `resumeWorkflow` just admitted for `actor`, in this surface's
   * executor. It resolves once the run's execution claim is won (`ok`) or refused, never at
   * the run's end, and throws only an unexpected failure. The engine's claim decides which of
   * two resumers wins; a refusal it throws may also be thrown here, and is mapped as one.
   *
   * Each surface fills it with the executor it has: the CLI with a detached owner process, a
   * server with its own host and chat adapter. The operation owns admission and refusals; this
   * only continues what it admitted.
   */
  continueRun(run: WorkflowRun, actor: RunActor): Promise<RunContinuation>;
};

type RunOutcome<Done, Refused> = { ok: true; run: Done } | { ok: false; refusal: Refused };

/** What a run operation did to each run of its target, and why it refused the rest. */
interface Acted<Done, Refused> {
  done: Done[];
  refused: { runId: string; refusal: Refused }[];
}

type InterruptedBatchRefusal = Extract<UserLookupBatchOutcome, { outcome: 'refused' }>['refusal'];

function interruptedBatchMessage(outcomes: readonly UserLookupBatchOutcome[]): string {
  const message = ['Archon could not verify the caller for every run.'];
  const applied = outcomes.flatMap(o => (o.outcome === 'applied' ? [o.runId] : []));
  if (applied.length > 0) message.push(`The operation already applied to: ${applied.join(', ')}.`);
  for (const o of outcomes)
    if (o.outcome === 'refused')
      message.push(`Run ${o.runId} was refused (${o.refusal.code}): ${o.refusal.message}`);
  message.push('Check the database with `archon doctor` and review outcomes before retrying.');
  return message.join(' ');
}

/** Act on each run in start order; a failed lookup stops the batch with one outcome per run. */
async function actOnEach<Done extends { runId: string }, Refused extends InterruptedBatchRefusal>(
  runs: readonly WorkflowRun[],
  act: (run: WorkflowRun) => Promise<RunOutcome<Done, Refused>>
): Promise<Acted<Done, Refused>> {
  const acted: Acted<Done, Refused> = { done: [], refused: [] };
  const outcomes: UserLookupBatchOutcome[] = [];
  for (const [index, run] of runs.entries()) {
    let outcome: RunOutcome<Done, Refused>;
    try {
      outcome = await act(run);
    } catch (error) {
      if (!(error instanceof UserLookupFailedError) || outcomes.length === 0) throw error;
      const interrupted: UserLookupBatchOutcome[] = [
        ...outcomes,
        ...runs.slice(index).map(({ id }) => ({ runId: id, outcome: 'not_attempted' as const })),
      ];
      throw new UserLookupFailedError(
        toError(error.cause),
        interruptedBatchMessage(interrupted),
        interrupted
      );
    }
    if (outcome.ok) acted.done.push(outcome.run);
    else acted.refused.push({ runId: run.id, refusal: outcome.refusal });
    outcomes.push(
      outcome.ok
        ? { runId: run.id, outcome: 'applied', result: outcome.run }
        : { runId: run.id, outcome: 'refused', refusal: outcome.refusal }
    );
  }
  return acted;
}

/** The message of a `some_refused` refusal: what was done, then why each other run was not. */
function someRefusedMessage(
  verbed: string,
  item: string,
  total: number,
  { done, refused }: Acted<{ runId: string }, { message: string }>
): string {
  return [
    `${verbed[0].toUpperCase()}${verbed.slice(1)} ${String(done.length)} of ${String(total)} runs on item '${item}'` +
      (done.length > 0 ? `: ${done.map(run => run.runId).join(', ')}.` : '.'),
    ...refused.map(({ runId, refusal }) => `Run ${runId} was not ${verbed}: ${refusal.message}`),
  ].join('\n');
}

/**
 * The engine's statement that abandon is the operator's next step, once the run's process is
 * confirmed gone. Each surface offers abandon exactly when it is set, spelled its own way.
 */
const abandonNextSchema = z.literal('abandon').optional();

/**
 * Why one run was not cancelled. `not_running`, `starting`, `no_owner_answered` and
 * `not_stopped` are `cancelWorkflow`'s own reasons (`CancelRefusal`), with its message. The
 * two a live owner decides name the run, which a surface needs to spell abandon when `next`
 * says so.
 */
const runCancelRunRefusalSchema = z.discriminatedUnion('code', [
  notPermittedRefusalSchema,
  z.object({ code: z.literal('not_running'), message: z.string() }),
  z.object({ code: z.literal('starting'), message: z.string() }),
  z.object({
    code: z.literal('no_owner_answered'),
    message: z.string(),
    runId: z.string(),
    next: abandonNextSchema,
  }),
  z.object({
    code: z.literal('not_stopped'),
    message: z.string(),
    runId: z.string(),
    next: abandonNextSchema,
  }),
]);
type RunCancelRunRefusal = z.infer<typeof runCancelRunRefusalSchema>;

/**
 * A run cancel stopped. `stop` is how: `pending`, recorded `cancelled` before its workflow
 * started, so no process was stopped; `stopping`, its executor stops at its next status check
 * and records `cancelled` itself, the run keeping its status with its stop request until then;
 * `stopped`, its live owner process `pid` was stopped before the run was recorded `cancelled`.
 */
const runCancelledFields = {
  runId: z.string(),
  workflowName: z.string(),
  cleanupWarnings: z.array(z.string()),
};
export const runCancelledSchema = z.discriminatedUnion('stop', [
  z.object({ ...runCancelledFields, stop: z.literal('pending') }),
  z.object({
    ...runCancelledFields,
    stop: z.literal('stopping'),
    /** Sub-runs the cancel could not stop or cancel; they may keep running. */
    cascadeFailures: z.number().optional(),
  }),
  z.object({
    ...runCancelledFields,
    stop: z.literal('stopped'),
    pid: z.number(),
    /** Sub-runs the stop could not cancel; they may still be running. */
    cascadeFailures: z.number().optional(),
    /** The paused parent run that was blocked on this sub-run; it stays paused. */
    blockedParentRunId: z.string().optional(),
  }),
]);
export type RunCancelled = z.infer<typeof runCancelledSchema>;

export const runCancelRefusalSchema = z.discriminatedUnion('code', [
  ...runTargetRefusalSchemas,
  ...runCancelRunRefusalSchema.options,
  /** With `all`, some runs were cancelled and some refused; `cancelled` and `refused` say which. */
  z.object({
    code: z.literal('some_refused'),
    message: z.string(),
    cancelled: z.array(runCancelledSchema),
    refused: z.array(z.object({ runId: z.string(), refusal: runCancelRunRefusalSchema })),
  }),
  inputInvalidRefusalSchema,
]);
export type RunCancelRefusal = z.infer<typeof runCancelRefusalSchema>;

export const runCancelRefusals = refusalSet({
  name: 'RunCancelRefusal',
  schema: runCancelRefusalSchema,
  kinds: {
    ...runTargetRefusalKinds,
    not_permitted: 'forbidden',
    not_running: 'conflict',
    starting: 'conflict',
    no_owner_answered: 'conflict',
    not_stopped: 'conflict',
    some_refused: 'conflict',
    input_invalid: 'invalid',
  },
  described: {
    unknown: 'No run, project or item matches the target',
    forbidden: 'The caller may not cancel the run',
    conflict:
      'A run is not pending or running, is starting, has no owner that answered or could be stopped, or the item names no one run to cancel',
    invalid: 'The target is not one run or one item of one project',
  },
});

const operation = operationOver<RunOperationDeps>();
const { refuse } = runCancelRefusals;

function cancelled(run: WorkflowRun, result: CancelWorkflowResult): RunCancelled {
  const base = {
    runId: run.id,
    workflowName: run.workflow_name,
    cleanupWarnings: result.cleanupWarnings ?? [],
  };
  if (result.kind === 'pending') return { ...base, stop: 'pending' };
  const cascadeFailures =
    result.cascadeFailures > 0 ? { cascadeFailures: result.cascadeFailures } : {};
  if (result.kind === 'stopping') return { ...base, stop: 'stopping', ...cascadeFailures };
  return {
    ...base,
    stop: 'stopped',
    pid: result.pid,
    ...cascadeFailures,
    ...(result.blockedParentRunId ? { blockedParentRunId: result.blockedParentRunId } : {}),
  };
}

/** Cancel one run through `cancelWorkflow`, which owns every lifecycle and permission rule. */
async function cancelOne(
  deps: RunCancelDeps,
  run: WorkflowRun,
  actor: RunActor
): Promise<RunOutcome<RunCancelled, RunCancelRunRefusal>> {
  try {
    const result = await deps.operations.cancelWorkflow(run.id, actor);
    return { ok: true, run: cancelled(run, result) };
  } catch (error) {
    if (error instanceof RunActionForbiddenError)
      return { ok: false, refusal: notPermittedRefusal(error) };
    if (!(error instanceof CancelRefusedError)) throw error;
    const { reason: code, message, next } = error;
    if (code === 'not_running' || code === 'starting')
      return { ok: false, refusal: { code, message } };
    return { ok: false, refusal: { code, message, runId: run.id, ...(next ? { next } : {}) } };
  }
}

export const runCancelResultSchema = z.object({
  /** Each run cancelled, in start order. */
  runs: z.array(runCancelledSchema),
});

/**
 * Cancel a run that has not ended, or an item's: its one pending or running run, or with
 * `all` each of them, in start order. With `all`, every run is attempted, and any refusal
 * refuses the operation as `some_refused`, so a result always means everything asked was done.
 */
const runCancel = operationOver<RunCancelDeps>()(operatorDeclarations.runCancel, {
  input: runTargetSchema,
  result: runCancelResultSchema,
  refusals: {
    set: runCancelRefusals,
    codes: [
      'unknown_run',
      'unknown_project',
      'project_ambiguous',
      'unknown_item',
      'item_unreadable',
      'no_run',
      'several_runs',
      'not_permitted',
      'not_running',
      'starting',
      'no_owner_answered',
      'not_stopped',
      'some_refused',
    ],
  },
  run: async (deps, input, actor) => {
    const target = await resolveRunTarget(deps, input, {
      applies: isCancellableRun,
      statePhrase: 'pending or running',
      takesAll: true,
    });
    if (!target.ok) return refuse(target.refusal);
    const acted = await actOnEach(target.runs, run => cancelOne(deps, run, actor));
    if (acted.refused.length === 0) return { ok: true, result: { runs: acted.done } };
    if (!('all' in input && input.all === true)) return refuse(acted.refused[0].refusal);
    return refuse({
      code: 'some_refused',
      message: someRefusedMessage('cancelled', input.item, target.runs.length, acted),
      cancelled: acted.done,
      refused: acted.refused,
    });
  },
});

/**
 * Why one run was not abandoned. `not_running` and `not_stopped` are `abandonWorkflow`'s
 * own reasons (`AbandonRefusal`), with its message, under the codes cancel uses for the
 * same states.
 */
const runAbandonRunRefusalSchema = z.discriminatedUnion('code', [
  notPermittedRefusalSchema,
  z.object({ code: z.literal('not_running'), message: z.string() }),
  z.object({ code: z.literal('not_stopped'), message: z.string() }),
]);
type RunAbandonRunRefusal = z.infer<typeof runAbandonRunRefusalSchema>;

/**
 * A run abandon recorded `cancelled`, or whose worktree release it retried. `owner` is what
 * abandon found at the run's live-owner endpoint first: an owner it stopped, or the recorded
 * owner facts when none answered, since nothing proves that owner is gone.
 */
export const runAbandonedSchema = z.object({
  runId: z.string(),
  workflowName: z.string(),
  /** False for the cleanup-only retry of a run that was already cancelled. */
  cancelled: z.boolean(),
  owner: abandonOwnerSchema,
  /** Each worktree removed, with the branch that keeps its committed work. */
  releasedWorktrees: z.array(
    z.object({ path: z.string(), branch: z.string(), branchDeleted: z.boolean() })
  ),
  cleanupWarnings: z.array(z.string()),
  /** Sub-runs abandon could not cancel; they may still be running. */
  cascadeFailures: z.number().optional(),
  /** The paused parent run that was blocked on this sub-run; it stays paused. */
  blockedParentRunId: z.string().optional(),
  /** The run's restart that waits or runs now; abandon left it alone. */
  openRestart: reportedOpenRestartSchema.optional(),
  /**
   * The command that starts the run again from its record, without its completed nodes. Absent
   * while `openRestart` is set: restarting would only answer with that one.
   */
  restartCommand: z.string().optional(),
});
export type RunAbandoned = z.infer<typeof runAbandonedSchema>;

export const runAbandonRefusalSchema = z.discriminatedUnion('code', [
  ...runTargetRefusalSchemas,
  ...runAbandonRunRefusalSchema.options,
  /** With `all`, some runs were abandoned and some refused; `abandoned` and `refused` say which. */
  z.object({
    code: z.literal('some_refused'),
    message: z.string(),
    abandoned: z.array(runAbandonedSchema),
    refused: z.array(z.object({ runId: z.string(), refusal: runAbandonRunRefusalSchema })),
  }),
  inputInvalidRefusalSchema,
]);
export type RunAbandonRefusal = z.infer<typeof runAbandonRefusalSchema>;

export const runAbandonRefusals = refusalSet({
  name: 'RunAbandonRefusal',
  schema: runAbandonRefusalSchema,
  kinds: {
    ...runTargetRefusalKinds,
    not_permitted: 'forbidden',
    not_running: 'conflict',
    not_stopped: 'conflict',
    some_refused: 'conflict',
    input_invalid: 'invalid',
  },
  described: {
    unknown: 'No run, project or item matches the target',
    forbidden: 'The caller may not abandon the run',
    conflict:
      'A run is completed or already cancelled, has a live owner abandon could not stop, or the item names no one run to abandon',
    invalid: 'The target is not one run or one item of one project',
  },
});

function abandoned(
  run: WorkflowRun,
  result: Awaited<ReturnType<WorkflowOperations['abandonWorkflow']>>,
  openRestart: ReportedOpenRestart | undefined
): RunAbandoned {
  const restartCommand = openRestart === undefined ? restartCommandFor(run) : undefined;
  return {
    runId: run.id,
    workflowName: run.workflow_name,
    cancelled: result.cancelled,
    owner: abandonOwnerFacts(result.owner),
    releasedWorktrees: result.releasedWorktrees ?? [],
    cleanupWarnings: result.cleanupWarnings ?? [],
    ...(result.cascadeFailures > 0 ? { cascadeFailures: result.cascadeFailures } : {}),
    ...(result.blockedParentRunId ? { blockedParentRunId: result.blockedParentRunId } : {}),
    ...(openRestart ? { openRestart } : {}),
    ...(restartCommand ? { restartCommand } : {}),
  };
}

/** Abandon one run through `abandonWorkflow`, which owns every lifecycle and permission rule. */
async function abandonOne(
  deps: RunOperationDeps,
  run: WorkflowRun,
  actor: RunActor,
  openRestart: ReportedOpenRestart | undefined
): Promise<RunOutcome<RunAbandoned, RunAbandonRunRefusal>> {
  try {
    const result = await deps.operations.abandonWorkflow(run.id, actor);
    return { ok: true, run: abandoned(run, result, openRestart) };
  } catch (error) {
    if (error instanceof RunActionForbiddenError)
      return { ok: false, refusal: notPermittedRefusal(error) };
    if (!(error instanceof AbandonRefusedError)) throw error;
    return { ok: false, refusal: { code: error.reason, message: error.message } };
  }
}

export const runAbandonResultSchema = z.object({
  /** Each run abandoned, in start order. */
  runs: z.array(runAbandonedSchema),
});

/**
 * Abandon a run: stop its live owner, record it `cancelled`, and release its worktrees. By
 * id it takes a pending, running, paused or failed run, or retries the worktree release of a
 * cancelled one whose worktree is not yet released; by item, the item's one pending, running or paused run, or with `all` each of
 * them, in start order. A failed run or a cleanup retry is abandoned by id: counting them
 * would make almost every item with history ambiguous. With `all`, every run is attempted,
 * and any refusal refuses the operation as `some_refused`.
 */
const runAbandon = operation(operatorDeclarations.runAbandon, {
  input: runTargetSchema,
  result: runAbandonResultSchema,
  refusals: {
    set: runAbandonRefusals,
    codes: [
      'unknown_run',
      'unknown_project',
      'project_ambiguous',
      'unknown_item',
      'item_unreadable',
      'no_run',
      'several_runs',
      'not_permitted',
      'not_running',
      'not_stopped',
      'some_refused',
    ],
  },
  run: async (deps, input, actor) => {
    const target = await resolveRunTarget(deps, input, {
      applies: run => isLiveRunStatus(run.status),
      statePhrase: 'pending, running or paused',
      takesAll: true,
    });
    if (!target.ok) return runAbandonRefusals.refuse(target.refusal);
    // Read before anything is abandoned, so a failed read leaves every run as it was. A queued
    // restart can start in between; its withdraw is then refused with that reason.
    const runIds = target.runs.map(({ id }) => id);
    const restarts = await readOpenRestarts(deps.runTargets.store, runIds);
    const acted = await actOnEach(target.runs, run =>
      abandonOne(deps, run, actor, restarts.get(run.id))
    );
    if (acted.refused.length === 0) return { ok: true, result: { runs: acted.done } };
    if (!('all' in input && input.all === true))
      return runAbandonRefusals.refuse(acted.refused[0].refusal);
    return runAbandonRefusals.refuse({
      code: 'some_refused',
      message: someRefusedMessage('abandoned', input.item, target.runs.length, acted),
      abandoned: acted.done,
      refused: acted.refused,
    });
  },
});

/**
 * Why one run was not paused: `not_permitted`, or `pauseWorkflow`'s own reason
 * (`PauseRefusal`), with its message.
 */
const runPauseRunRefusalSchema = z.discriminatedUnion('code', [
  notPermittedRefusalSchema,
  z.object({ code: z.literal('not_running'), message: z.string() }),
  z.object({ code: z.literal('sub_run'), message: z.string() }),
  z.object({ code: z.literal('no_owner_answered'), message: z.string() }),
  z.object({ code: z.literal('owner_unreachable'), message: z.string() }),
]);
type RunPauseRunRefusal = z.infer<typeof runPauseRunRefusalSchema>;

/**
 * A run whose pause is requested. `alreadyRequested`: an earlier request was pending, so
 * nothing was written and `requestedAt` is that request's.
 */
export const runPauseRequestedSchema = z.object({
  runId: z.string(),
  workflowName: z.string(),
  requestedAt: z.string(),
  alreadyRequested: z.boolean(),
});
export type RunPauseRequested = z.infer<typeof runPauseRequestedSchema>;

export const runPauseRefusalSchema = z.discriminatedUnion('code', [
  ...runTargetRefusalSchemas,
  ...runPauseRunRefusalSchema.options,
  /** With `all`, some runs' pauses were requested and some refused; `requested` and `refused` say which. */
  z.object({
    code: z.literal('some_refused'),
    message: z.string(),
    requested: z.array(runPauseRequestedSchema),
    refused: z.array(z.object({ runId: z.string(), refusal: runPauseRunRefusalSchema })),
  }),
  inputInvalidRefusalSchema,
]);
export type RunPauseRefusal = z.infer<typeof runPauseRefusalSchema>;

export const runPauseRefusals = refusalSet({
  name: 'RunPauseRefusal',
  schema: runPauseRefusalSchema,
  kinds: {
    ...runTargetRefusalKinds,
    not_permitted: 'forbidden',
    not_running: 'conflict',
    sub_run: 'conflict',
    no_owner_answered: 'conflict',
    owner_unreachable: 'conflict',
    some_refused: 'conflict',
    input_invalid: 'invalid',
  },
  described: {
    unknown: 'No run, project or item matches the target',
    forbidden: 'The caller may not pause the run',
    conflict:
      'A run is not running, is a sub-run, has no owner that answered or can be asked from here, or the item names no one run to pause',
    invalid: 'The target is not one run or one item of one project',
  },
});

/** Request a pause of one run through `pauseWorkflow`, which owns every lifecycle and permission rule. */
async function pauseOne(
  deps: RunOperationDeps,
  run: WorkflowRun,
  actor: RunActor,
  via: RecordSurface
): Promise<RunOutcome<RunPauseRequested, RunPauseRunRefusal>> {
  try {
    const { requested, alreadyRequested } = await deps.operations.pauseWorkflow(run.id, actor, via);
    return {
      ok: true,
      run: {
        runId: run.id,
        workflowName: run.workflow_name,
        requestedAt: requested.at,
        alreadyRequested,
      },
    };
  } catch (error) {
    if (error instanceof RunActionForbiddenError)
      return { ok: false, refusal: notPermittedRefusal(error) };
    if (!(error instanceof PauseRefusedError)) throw error;
    return { ok: false, refusal: { code: error.reason, message: error.message } };
  }
}

export const runPauseResultSchema = z.object({
  /** Each run whose pause is requested, in start order. */
  runs: z.array(runPauseRequestedSchema),
});

/**
 * Ask the executor that owns a running run to pause it at its next node boundary, or an
 * item's: its one running run, or with `all` each of them, in start order. Only the request
 * is recorded; the executor moves the run to `paused` itself.
 */
const runPause = operation(operatorDeclarations.runPause, {
  input: runTargetSchema,
  result: runPauseResultSchema,
  refusals: {
    set: runPauseRefusals,
    codes: [
      'unknown_run',
      'unknown_project',
      'project_ambiguous',
      'unknown_item',
      'item_unreadable',
      'no_run',
      'several_runs',
      'not_permitted',
      'not_running',
      'sub_run',
      'no_owner_answered',
      'owner_unreachable',
      'some_refused',
    ],
  },
  run: async (deps, input, actor, via) => {
    const target = await resolveRunTarget(deps, input, {
      applies: run => run.status === 'running',
      statePhrase: 'running',
      takesAll: true,
    });
    if (!target.ok) return runPauseRefusals.refuse(target.refusal);
    const acted = await actOnEach(target.runs, run => pauseOne(deps, run, actor, via));
    if (acted.refused.length === 0) return { ok: true, result: { runs: acted.done } };
    if (!('all' in input && input.all === true))
      return runPauseRefusals.refuse(acted.refused[0].refusal);
    return runPauseRefusals.refuse({
      code: 'some_refused',
      message: someRefusedMessage('asked to pause', input.item, target.runs.length, acted),
      requested: acted.done,
      refused: acted.refused,
    });
  },
});

/** Why one run was not resumed: the caller may not, or the run's state refuses it. */
const runResumeRunRefusalSchema = z.discriminatedUnion('code', [
  notPermittedRefusalSchema,
  ...runResumeStateRefusalSchema.options,
]);
type RunResumeRunRefusal = z.infer<typeof runResumeRunRefusalSchema>;

/** A run resume continued: it is executing again, from the status it had (`from`). */
export const runResumedSchema = z.object({
  runId: z.string(),
  workflowName: z.string(),
  from: workflowRunStatusSchema,
});
export type RunResumed = z.infer<typeof runResumedSchema>;

export const runResumeRefusalSchema = z.discriminatedUnion('code', [
  ...runTargetRefusalSchemas,
  ...runResumeRunRefusalSchema.options,
  /** With `all`, some runs were resumed and some refused; `resumed` and `refused` say which. */
  z.object({
    code: z.literal('some_refused'),
    message: z.string(),
    resumed: z.array(runResumedSchema),
    refused: z.array(z.object({ runId: z.string(), refusal: runResumeRunRefusalSchema })),
  }),
  inputInvalidRefusalSchema,
]);
export type RunResumeRefusal = z.infer<typeof runResumeRefusalSchema>;

export const runResumeRefusals = refusalSet({
  name: 'RunResumeRefusal',
  schema: runResumeRefusalSchema,
  kinds: {
    ...runTargetRefusalKinds,
    not_permitted: 'forbidden',
    not_resumable: 'conflict',
    awaiting_answer: 'conflict',
    live_owner: 'conflict',
    owner_unreachable: 'conflict',
    already_continuing: 'conflict',
    resource_busy: 'conflict',
    item_held: 'conflict',
    checkout_held: 'conflict',
    run_limit_full: 'conflict',
    held: 'conflict',
    run_files_retired: 'conflict',
    checkout_released: 'conflict',
    checkout_missing: 'conflict',
    outcome_unknown: 'conflict',
    source_unavailable: 'conflict',
    not_continuable_here: 'conflict',
    some_refused: 'conflict',
    input_invalid: 'invalid',
  },
  described: {
    unknown: 'No run, project or item matches the target',
    forbidden: 'The caller may not resume the run',
    conflict:
      "The run's state refuses the resume, and `final` says whether resuming again can work without something else changing the run first; or the item names no one run to resume",
    invalid: 'The target is not one run or one item of one project',
  },
});

/**
 * Resume one run: `resumeWorkflow` admits it (status, owner, answer, checkout, permission),
 * then the surface continues it. A refusal either throws is the engine's, mapped once.
 */
async function resumeOne(
  deps: RunOperationDeps,
  run: WorkflowRun,
  actor: RunActor
): Promise<RunOutcome<RunResumed, RunResumeRunRefusal>> {
  try {
    const checked = await deps.operations.resumeWorkflow(run.id, actor);
    const continued = await deps.continueRun(checked, actor);
    if (!continued.ok) return continued;
    return {
      ok: true,
      run: { runId: run.id, workflowName: run.workflow_name, from: checked.status },
    };
  } catch (error) {
    if (error instanceof RunActionForbiddenError)
      return { ok: false, refusal: notPermittedRefusal(error) };
    const refusal = resumeRefusalOf(error);
    if (refusal === undefined) throw error;
    return { ok: false, refusal: resumeStateRefusal(refusal) };
  }
}

export const runResumeResultSchema = z.object({
  /** Each run resumed, in start order. */
  runs: z.array(runResumedSchema),
});

/**
 * Resume a run, or an item's: its one failed or paused run, or with `all` each of them, in
 * start order. A `running` run whose owner is gone is resumed by its id: by item, a running
 * run is most often one a live owner executes. The result means each run is continuing, not
 * finished. With `all`, every run is attempted, and any refusal refuses the operation as
 * `some_refused`.
 */
const runResume = operation(operatorDeclarations.runResume, {
  input: runTargetSchema,
  result: runResumeResultSchema,
  refusals: {
    set: runResumeRefusals,
    codes: [
      'unknown_run',
      'unknown_project',
      'project_ambiguous',
      'unknown_item',
      'item_unreadable',
      'no_run',
      'several_runs',
      'not_permitted',
      'not_resumable',
      'awaiting_answer',
      'live_owner',
      'owner_unreachable',
      'already_continuing',
      'resource_busy',
      'item_held',
      'checkout_held',
      'run_limit_full',
      'held',
      'run_files_retired',
      'checkout_released',
      'checkout_missing',
      'outcome_unknown',
      'source_unavailable',
      'not_continuable_here',
      'some_refused',
    ],
  },
  run: async (deps, input, actor) => {
    const target = await resolveRunTarget(deps, input, {
      applies: run => isResumableRunStatus(run.status),
      statePhrase: 'failed or paused',
      takesAll: true,
    });
    if (!target.ok) return runResumeRefusals.refuse(target.refusal);
    const acted = await actOnEach(target.runs, run => resumeOne(deps, run, actor));
    if (acted.refused.length === 0) return { ok: true, result: { runs: acted.done } };
    if (!('all' in input && input.all === true))
      return runResumeRefusals.refuse(acted.refused[0].refusal);
    return runResumeRefusals.refuse({
      code: 'some_refused',
      message: someRefusedMessage('resumed', input.item, target.runs.length, acted),
      resumed: acted.done,
      refused: acted.refused,
    });
  },
});

/** The run operations; each is an entry on the operator table. */
export const runOperationEntries = {
  runCancel,
  runAbandon,
  runPause,
  runResume,
  ...runRestartEntries,
  ...runStartEntries,
  ...runEndTurnEntries,
  ...runReleaseContainerEntries,
} as const;
