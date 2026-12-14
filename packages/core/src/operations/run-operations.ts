/**
 * The run operations: what an operator does to a run, named by its id or by its item
 * (`./run-target`). Each is the implementation of its declaration in
 * `./operator-declarations`, and maps the outcome of the one engine operation that carries
 * its lifecycle rules; none restates them. The operator table (`./operator-operations`)
 * holds them, and every surface reaches them through it.
 */
import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from '@archon/workflows/deps';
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
  type RunTargetDeps,
} from './run-target';
import {
  CancelRefusedError,
  isCancellableRun,
  type CancelWorkflowResult,
  type WorkflowOperations,
} from './workflow-operations';

export type RunOperationDeps = RunTargetDeps & {
  operations: Pick<WorkflowOperations, 'cancelWorkflow'>;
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
    const runs: RunCancelled[] = [];
    const refused: { runId: string; refusal: RunCancelRunRefusal }[] = [];
    for (const run of target.runs) {
      const outcome = await cancelOne(deps, run, actor);
      if (outcome.ok) runs.push(outcome.run);
      else refused.push({ runId: run.id, refusal: outcome.refusal });
    }
    if (refused.length === 0) return { ok: true, result: { runs } };
    if (!('all' in input && input.all === true)) return refuse(refused[0].refusal);
    return refuse({
      code: 'some_refused',
      message: [
        `Cancelled ${String(runs.length)} of ${String(target.runs.length)} runs on item '${input.item}'` +
          (runs.length > 0 ? `: ${runs.map(run => run.runId).join(', ')}.` : '.'),
        ...refused.map(
          ({ runId, refusal }) => `Run ${runId} was not cancelled: ${refusal.message}`
        ),
      ].join('\n'),
      cancelled: runs,
      refused,
    });
  },
});

/** The run operations; each is an entry on the operator table. */
export const runOperationEntries = { run_cancel } as const;
