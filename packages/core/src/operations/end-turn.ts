/**
 * The end-turn operation: record the operator's request to end a running run's stalled turns,
 * named by its id or by its item (`./run-target`), without cancelling the run. It is the
 * implementation of its declaration in `./operator-declarations`, joined to the table through
 * `./run-operations`.
 *
 * It records a request and ends nothing itself: the run's live owner ends a stall only while
 * the same stall is still observed (`isEndTurnRequested`), so lifecycle stays the engine's.
 */
import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from '@archon/workflows/deps';
import {
  endTurnRequestSchema,
  planEndTurn,
  type EndTurnPlan,
  type StallIdentity,
} from '@archon/workflows/end-turn-request';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import {
  notPermittedRefusal,
  notPermittedRefusalSchema,
  RunActionForbiddenError,
} from './run-authorization';
import {
  resolveRunTarget,
  runTargetByItemSchema,
  runTargetByRunSchema,
  runTargetRefusalKinds,
  runTargetRefusalSchemas,
  type RunTargetDeps,
} from './run-target';
import type { WorkflowOperations } from './workflow-operations';

/** The plan's own refusal reasons, plus a confirmation that no longer matches the run. */
export type EndTurnRefusalReason =
  | 'stalls_changed'
  | Extract<EndTurnPlan, { kind: 'refused' }>['reason'];

export type RequestEndTurnResult =
  | { kind: 'recorded'; nodes: string[] }
  | { kind: 'refused'; reason: EndTurnRefusalReason };

/**
 * Record the operator's request to end every stalled turn on `run`. The write is
 * conditional on the run still running, and it records a request rather than ending
 * anything: a live owner acts only while the same stall is still observed.
 */
export async function requestEndTurn(
  store: Pick<IWorkflowStore, 'updateWorkflowRunMetadataIfRunning'>,
  run: WorkflowRun,
  observed?: readonly StallIdentity[]
): Promise<RequestEndTurnResult> {
  const plan = planEndTurn(run);
  if (plan.kind === 'refused') return { kind: 'refused', reason: plan.reason };
  // A confirmed request names the stalls the operator saw, so a stall that appeared
  // after that view is not ended without them seeing it.
  if (observed !== undefined && !sameStalls(observed, plan.calls))
    return { kind: 'refused', reason: 'stalls_changed' };
  if (!(await store.updateWorkflowRunMetadataIfRunning(run.id, plan.metadata)))
    return { kind: 'refused', reason: 'not_running' };
  return {
    kind: 'recorded',
    nodes: [...new Set(plan.calls.map(call => call.nodeId))],
  };
}

function sameStalls(
  observed: readonly StallIdentity[],
  current: readonly StallIdentity[]
): boolean {
  const key = (s: StallIdentity): string => `${s.streamId}\u0000${s.toolCallId}\u0000${s.raisedAt}`;
  const seen = new Set(observed.map(key));
  const now = new Set(current.map(key));
  return seen.size === now.size && [...seen].every(k => now.has(k));
}

/** What `runEndTurn` reads and writes, beside the run target. */
export interface RunEndTurnDeps extends RunTargetDeps {
  /** The engine's rule for who may act on a run, asked before the request is written. */
  operations: Pick<WorkflowOperations, 'assertRunActionAllowed'>;
  endTurns: { store: Pick<IWorkflowStore, 'updateWorkflowRunMetadataIfRunning'> };
}

/**
 * The stalls the operator saw, to confirm against: a request that names them is refused
 * (`stalls_changed`) when the run's stalls are no longer exactly these.
 */
const stalls = endTurnRequestSchema.shape.stalls
  .optional()
  .describe(
    'The stalls the request confirms, as attention lists them; refused when they changed since'
  );

export const runEndTurnInputSchema = z.union(
  [
    runTargetByRunSchema.extend({ stalls }),
    runTargetByItemSchema.omit({ all: true }).extend({ stalls }),
  ],
  { error: 'Name one run with run, or one item with project and item.' }
);

export const runEndTurnResultSchema = z.object({
  /** The run the request was recorded on, with the nodes whose stalled turns it ends: one. */
  runs: z.array(
    z.object({ runId: z.string(), workflowName: z.string(), nodes: z.array(z.string()) })
  ),
});
export type RunEndTurnRequested = z.infer<typeof runEndTurnResultSchema>['runs'][number];

export const runEndTurnRefusalSchema = z.discriminatedUnion('code', [
  ...runTargetRefusalSchemas,
  notPermittedRefusalSchema,
  /** The run is not running, or stopped before the request was written. */
  z.object({ code: z.literal('not_running'), message: z.string() }),
  /** The run has no stalled tool or background work to end. */
  z.object({ code: z.literal('nothing_stalled'), message: z.string() }),
  /** The run's record of its stalls cannot be read. */
  z.object({ code: z.literal('unreadable_attention'), message: z.string() }),
  /** The request confirmed stalls the run no longer has exactly. */
  z.object({ code: z.literal('stalls_changed'), message: z.string() }),
  inputInvalidRefusalSchema,
]);
export type RunEndTurnRefusal = z.infer<typeof runEndTurnRefusalSchema>;

export const runEndTurnRefusals = refusalSet({
  name: 'RunEndTurnRefusal',
  schema: runEndTurnRefusalSchema,
  kinds: {
    ...runTargetRefusalKinds,
    not_permitted: 'forbidden',
    not_running: 'conflict',
    nothing_stalled: 'conflict',
    unreadable_attention: 'conflict',
    stalls_changed: 'conflict',
    input_invalid: 'invalid',
  },
  described: {
    unknown: 'No run, project or item matches the target',
    forbidden: "The caller may not end the run's stalled turns",
    conflict:
      'The run is not running, has nothing stalled, its stalls cannot be read or changed since they were confirmed, or the item names no one such run',
    invalid: 'The target is not one run or one item of one project',
  },
});

const { refuse } = runEndTurnRefusals;

const get = (runId: string): string =>
  `(on the CLI: \`${spellWorkflowCommand(CLI_WORKFLOW_SURFACE, `get ${runId}`)}\`)`;

/** What each refused request says, naming the run. */
const REFUSED: { readonly [R in EndTurnRefusalReason]: (runId: string) => string } = {
  not_running: runId =>
    `Run ${runId} is not running, so it has no turn to end; no request was recorded.`,
  nothing_stalled: runId =>
    `Run ${runId} has no stalled tool or background work to end. Inspect it ${get(runId)}.`,
  unreadable_attention: runId =>
    `The stalls run ${runId} records cannot be read, so no request was recorded. Inspect it ${get(runId)}.`,
  stalls_changed: runId =>
    `The stalls on run ${runId} changed since this request was prepared. Review them ${get(runId)}, then confirm again.`,
};

const operation = operationOver<RunEndTurnDeps>();

/**
 * Record a request to end a running run's stalled turns, or an item's running run's, which
 * discards their unfinished work and keeps the run running. A request that names `stalls`
 * holds only while they are still the run's stalls.
 */
const runEndTurn = operation(operatorDeclarations.runEndTurn, {
  input: runEndTurnInputSchema,
  result: runEndTurnResultSchema,
  refusals: {
    set: runEndTurnRefusals,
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
      'nothing_stalled',
      'unreadable_attention',
      'stalls_changed',
    ],
  },
  run: async (deps, input, actor) => {
    const target = await resolveRunTarget(deps, input, {
      applies: run => planEndTurn(run).kind === 'request',
      statePhrase: 'running with a stalled turn',
      takesAll: false,
    });
    if (!target.ok) return refuse(target.refusal);
    const [run] = target.runs;
    try {
      await deps.operations.assertRunActionAllowed(run, actor, 'end_turn');
    } catch (error) {
      if (error instanceof RunActionForbiddenError) return refuse(notPermittedRefusal(error));
      throw error;
    }
    const requested = await requestEndTurn(deps.endTurns.store, run, input.stalls);
    if (requested.kind === 'refused')
      return refuse({ code: requested.reason, message: REFUSED[requested.reason](run.id) });
    return {
      ok: true,
      result: {
        runs: [{ runId: run.id, workflowName: run.workflow_name, nodes: requested.nodes }],
      },
    };
  },
});

/** The end-turn operation; an entry on the operator table, joined through `runOperationEntries`. */
export const runEndTurnEntries = { runEndTurn } as const;
