/**
 * The run operations: what an operator does to a run, named by its id or by its item
 * (`./run-target`). Each is the implementation of its declaration in
 * `./operator-declarations`, and maps the outcome of the one engine operation that carries
 * its lifecycle rules; none restates them. The operator table (`./operator-operations`)
 * holds them, and every surface reaches them through it.
 */
import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from '@archon/workflows/deps';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { z } from 'zod';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import {
  notPermittedRefusal,
  notPermittedRefusalSchema,
  RunActionForbiddenError,
  type RunActor,
} from './run-authorization';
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
  PauseRefusedError,
  type CancelWorkflowResult,
  type WorkflowOperations,
} from './workflow-operations';

export type RunOperationDeps = RunTargetDeps & {
  operations: Pick<WorkflowOperations, 'cancelWorkflow' | 'pauseWorkflow'>;
};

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

/**
 * Act on each run a target resolved to, in start order, and settle the operation: done when
 * nothing was refused; otherwise a single target's refusal, or with `all` every run is
 * attempted and the operation is refused with `someRefused`, so a result always means
 * everything asked was done.
 */
async function settleEach<Done extends { runId: string }, R extends { message: string }, S>(
  input: RunTarget,
  runs: readonly WorkflowRun[],
  actOne: (run: WorkflowRun) => Promise<{ ok: true; run: Done } | { ok: false; refusal: R }>,
  verb: { done: string; refused: string },
  someRefused: (message: string, done: Done[], refused: { runId: string; refusal: R }[]) => S
): Promise<{ ok: true; done: Done[] } | { ok: false; refusal: R | S }> {
  const done: Done[] = [];
  const refused: { runId: string; refusal: R }[] = [];
  for (const run of runs) {
    const outcome = await actOne(run);
    if (outcome.ok) done.push(outcome.run);
    else refused.push({ runId: run.id, refusal: outcome.refusal });
  }
  if (refused.length === 0) return { ok: true, done };
  if (!('item' in input) || input.all !== true) return { ok: false, refusal: refused[0].refusal };
  const message = [
    `${verb.done} ${String(done.length)} of ${String(runs.length)} runs on item '${input.item}'` +
      (done.length > 0 ? `: ${done.map(run => run.runId).join(', ')}.` : '.'),
    ...refused.map(
      ({ runId, refusal }) => `Run ${runId} was not ${verb.refused}: ${refusal.message}`
    ),
  ].join('\n');
  return { ok: false, refusal: someRefused(message, done, refused) };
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
    if (!target.ok) return runCancelRefusals.refuse(target.refusal);
    const settled = await settleEach(
      input,
      target.runs,
      run => cancelOne(deps, run, actor),
      { done: 'Cancelled', refused: 'cancelled' },
      (message, cancelled, refused) => ({
        code: 'some_refused' as const,
        message,
        cancelled,
        refused,
      })
    );
    return settled.ok
      ? { ok: true, result: { runs: settled.done } }
      : runCancelRefusals.refuse(settled.refusal);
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
): Promise<{ ok: true; run: RunPauseRequested } | { ok: false; refusal: RunPauseRunRefusal }> {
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
const run_pause = operation(operatorDeclarations.run_pause, {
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
    });
    if (!target.ok) return runPauseRefusals.refuse(target.refusal);
    const settled = await settleEach(
      input,
      target.runs,
      run => pauseOne(deps, run, actor, via),
      { done: 'Requested a pause of', refused: 'paused' },
      (message, requested, refused) => ({
        code: 'some_refused' as const,
        message,
        requested,
        refused,
      })
    );
    return settled.ok
      ? { ok: true, result: { runs: settled.done } }
      : runPauseRefusals.refuse(settled.refusal);
  },
});

/** The run operations; each is an entry on the operator table. */
export const runOperationEntries = { run_cancel, run_pause } as const;
