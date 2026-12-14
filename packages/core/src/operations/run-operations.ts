/**
 * The run operations: what an operator does to a run, named by its id or by its item
 * (`./run-target`). Each is the implementation of its declaration in
 * `./operator-declarations`, and maps the outcome of the one engine operation that carries
 * its lifecycle rules; none restates them. Resume also continues the run it admitted through
 * the surface's `continueRun`. The operator table (`./operator-operations`) holds them, and
 * every surface reaches them through it.
 */
import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from '@archon/workflows/deps';
import {
  isResumableRunStatus,
  workflowRunStatusSchema,
} from '@archon/workflows/schemas/run-status';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { z } from 'zod';
import { inputInvalidRefusalSchema, operationOver, refusalSet, type Refusal } from './operation';
import { operatorDeclarations } from './operator-declarations';
import {
  notPermittedRefusal,
  notPermittedRefusalSchema,
  RunActionForbiddenError,
  type RunActor,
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
  type RunTarget,
  type RunTargetDeps,
} from './run-target';
import {
  CancelRefusedError,
  isCancellableRun,
  resumeRefusalOf,
  type CancelWorkflowResult,
  type WorkflowOperations,
} from './workflow-operations';

export type RunOperationDeps = RunTargetDeps & {
  operations: Pick<WorkflowOperations, 'cancelWorkflow' | 'resumeWorkflow'>;
  /**
   * Continue `run`, which `resumeWorkflow` just admitted for `actor`, in this surface's
   * executor. It resolves once the run's execution claim is won (`ok`) or refused, never at
   * the run's end, and throws only an unexpected failure. The engine's claim decides which of
   * two resumers wins; a refusal it throws may also be thrown here, and is mapped as one.
   *
   * Each surface fills it with the executor it has: the CLI with a detached owner process, a
   * server with its own host and chat adapter. The operation owns admission and refusals; this
   * only continues what it admitted. Restarting a stopped run is meant to reuse it.
   */
  continueRun(run: WorkflowRun, actor: RunActor): Promise<RunContinuation>;
};

/** What one run of a target came to: done as `Done`, or refused. */
type RunOutcome<Done, R> = { ok: true; run: Done } | { ok: false; refusal: R };

/**
 * Act on each run a target resolved to, in start order, every one attempted. One refusal
 * refuses a target by run id or by item without `all`; with `all`, any refusal is
 * `some_refused`, whose message says which runs were done (`verb`) and why the others were not,
 * so a result always means everything asked was done.
 */
async function actOnEachRun<Done extends { runId: string }, R extends Refusal>(
  input: RunTarget,
  runs: readonly WorkflowRun[],
  verb: string,
  act: (run: WorkflowRun) => Promise<RunOutcome<Done, R>>
): Promise<
  | { ok: true; runs: Done[] }
  | { ok: false; refusal: R }
  | { ok: false; some: { message: string; done: Done[]; refused: { runId: string; refusal: R }[] } }
> {
  const done: Done[] = [];
  const refused: { runId: string; refusal: R }[] = [];
  for (const run of runs) {
    const outcome = await act(run);
    if (outcome.ok) done.push(outcome.run);
    else refused.push({ runId: run.id, refusal: outcome.refusal });
  }
  if (refused.length === 0) return { ok: true, runs: done };
  if (!('all' in input && input.all === true)) return { ok: false, refusal: refused[0].refusal };
  const message = [
    `${verb[0].toUpperCase()}${verb.slice(1)} ${String(done.length)} of ${String(runs.length)} runs on item '${input.item}'` +
      (done.length > 0 ? `: ${done.map(run => run.runId).join(', ')}.` : '.'),
    ...refused.map(({ runId, refusal }) => `Run ${runId} was not ${verb}: ${refusal.message}`),
  ].join('\n');
  return { ok: false, some: { message, done, refused } };
}

/**
 * Why one run was not cancelled. `not_running`, `starting`, `no_owner_answered` and
 * `not_stopped` are `cancelWorkflow`'s own reasons (`CancelRefusal`), with its message.
 */
const runCancelRunRefusalSchema = z.discriminatedUnion('code', [
  notPermittedRefusalSchema,
  z.object({ code: z.literal('not_running'), message: z.string() }),
  z.object({ code: z.literal('starting'), message: z.string() }),
  z.object({ code: z.literal('no_owner_answered'), message: z.string() }),
  z.object({ code: z.literal('not_stopped'), message: z.string() }),
]);
type RunCancelRunRefusal = z.infer<typeof runCancelRunRefusalSchema>;

/**
 * A run cancel stopped. `stop` is how: `pending`, recorded `cancelled` before its workflow
 * started, so no process was stopped; `cooperative`, its executor stops at its next status
 * check; `stopped`, its live owner process `pid` was stopped before the run was recorded
 * `cancelled`.
 */
export const runCancelledSchema = z.object({
  runId: z.string(),
  workflowName: z.string(),
  stop: z.enum(['pending', 'cooperative', 'stopped']),
  pid: z.number().optional(),
  cleanupWarnings: z.array(z.string()),
  /** Sub-runs the stop could not cancel; they may still be running. */
  cascadeFailures: z.number().optional(),
  /** The paused parent run that was blocked on this sub-run; it stays paused. */
  blockedParentRunId: z.string().optional(),
});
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
  if (result.kind !== 'stopped') return { ...base, stop: result.kind };
  return {
    ...base,
    stop: 'stopped',
    pid: result.pid,
    ...(result.cascadeFailures > 0 ? { cascadeFailures: result.cascadeFailures } : {}),
    ...(result.blockedParentRunId ? { blockedParentRunId: result.blockedParentRunId } : {}),
  };
}

/** Cancel one run through `cancelWorkflow`, which owns every lifecycle and permission rule. */
async function cancelOne(
  deps: RunOperationDeps,
  run: WorkflowRun,
  actor: RunActor
): Promise<{ ok: true; run: RunCancelled } | { ok: false; refusal: RunCancelRunRefusal }> {
  try {
    const result = await deps.operations.cancelWorkflow(run.id, actor);
    if (result.kind === 'cooperative' && !result.cancelled)
      return {
        ok: false,
        refusal: {
          code: 'not_running',
          message: `Run ${run.id} finished before cancel; nothing to cancel.`,
        },
      };
    return { ok: true, run: cancelled(run, result) };
  } catch (error) {
    if (error instanceof RunActionForbiddenError)
      return { ok: false, refusal: notPermittedRefusal(error) };
    if (!(error instanceof CancelRefusedError)) throw error;
    // Cancel never records `cancelled` for a run it cannot prove stopped; abandon is the
    // operator's explicit call that its process is gone.
    const next =
      error.reason === 'no_owner_answered'
        ? `\nOnly once you have confirmed its process is gone, abandon it: ${spellWorkflowCommand(CLI_WORKFLOW_SURFACE, `abandon ${run.id}`)}`
        : '';
    return { ok: false, refusal: { code: error.reason, message: `${error.message}${next}` } };
  }
}

export const runCancelResultSchema = z.object({
  /** Each run cancelled, in start order. */
  runs: z.array(runCancelledSchema),
});

/**
 * Cancel a pending or running run, or an item's: its one pending or running run, or with
 * `all` each of them, in start order. With `all`, every run is attempted, and any refusal
 * refuses the operation as `some_refused`, so a result always means everything asked was done.
 */
const run_cancel = operation(operatorDeclarations.run_cancel, {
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
    });
    if (!target.ok) return refuse(target.refusal);
    const outcome = await actOnEachRun(input, target.runs, 'cancelled', run =>
      cancelOne(deps, run, actor)
    );
    if (outcome.ok) return { ok: true, result: { runs: outcome.runs } };
    if ('refusal' in outcome) return refuse(outcome.refusal);
    const { message, done, refused } = outcome.some;
    return refuse({ code: 'some_refused', message, cancelled: done, refused });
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

/**
 * Resume a run, or an item's: its one failed or paused run, or with `all` each of them, in
 * start order. A `running` run whose owner is gone is resumed by its id: by item, a running
 * run is most often one a live owner executes. The result means each run is continuing, not
 * finished.
 */
const run_resume = operation(operatorDeclarations.run_resume, {
  input: runTargetSchema,
  result: z.object({
    /** Each run resumed, in start order. */
    runs: z.array(runResumedSchema),
  }),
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
      'not_continuable_here',
      'some_refused',
    ],
  },
  run: async (deps, input, actor) => {
    const target = await resolveRunTarget(deps, input, {
      applies: run => isResumableRunStatus(run.status),
      statePhrase: 'failed or paused',
    });
    if (!target.ok) return runResumeRefusals.refuse(target.refusal);
    const outcome = await actOnEachRun(input, target.runs, 'resumed', run =>
      resumeOne(deps, run, actor)
    );
    if (outcome.ok) return { ok: true, result: { runs: outcome.runs } };
    if ('refusal' in outcome) return runResumeRefusals.refuse(outcome.refusal);
    const { message, done, refused } = outcome.some;
    return runResumeRefusals.refuse({ code: 'some_refused', message, resumed: done, refused });
  },
});

/** The run operations; each is an entry on the operator table. */
export const runOperationEntries = { run_cancel, run_resume } as const;
