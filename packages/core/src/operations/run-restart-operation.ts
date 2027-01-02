/**
 * The restart operation: start a stopped run again from its record, named by its id or by its
 * item (`./run-target`). It is the implementation of its declaration in
 * `./operator-declarations`, joined to the table through `./run-operations`.
 *
 * Core writes the restart as a receipt (`restartStart`); starting it is the surface's, as for a
 * `start retry`: the CLI prepares it before the operation reads it back, and a server's drain
 * prepares it on its host. The restarted run is never touched: the new run is recorded as
 * replacing it, and lifecycle stays the engine's.
 *
 * One restart of a run is open at a time. The store decides that as it accepts the receipt
 * (`acceptStartReceipt`): while an earlier restart waits or its run is live, a second one writes
 * nothing and is answered with the first (`alreadyRequested`).
 */
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { describeRepair, START_AGAIN_WITH } from '@archon/workflows/run-failed-text';
import { readParentRecord } from '@archon/workflows/item-of-run';
import { bindingRefusalSchema } from '@archon/workflows/schemas/binding-refusal';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { startIdSchema } from '@archon/workflows/schemas/start-id';
import {
  reportedRunRepairSchema,
  reportRunRepair,
  startStandingSchema,
  type RunRepair,
} from '@archon/workflows/schemas/start-acceptance';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import type { WorkflowHost } from '../workflows/host-store';
import { restartOfRun, restartStart, type RestartStartDeps } from '../workflows/run-restart';
import type { RecordedHostsStore } from '../workflows/trigger-host';
import { attentionStartSchema } from './attention-operations';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import {
  notPermittedRefusal,
  notPermittedRefusalSchema,
  notPermittedRefusals,
  RunActionForbiddenError,
  type RunActor,
} from './run-authorization';
import type { WorkflowOperations } from './workflow-operations';
import {
  resolveRunTarget,
  runTargetByItemSchema,
  runTargetByRunSchema,
  runTargetRefusals,
  runTargetRefusalSchemas,
  type RunTargetDeps,
  type RunTargetRefusal,
} from './run-target';
import {
  answerStart,
  startStandingOf,
  notBegunRefusalSchemas,
  startRefusedRefusals,
  notBegunRefusals,
} from './start-read-back';
import type { StartRetrierDeps } from './start-retrier';

/** What `runRestart` reads and writes, beside the run target. */
export interface RunRestartDeps extends RunTargetDeps, StartRetrierDeps {
  /** The engine's rule for who may act on a run, asked before the restart is written. */
  operations: Pick<WorkflowOperations, 'assertRunActionAllowed'>;
  runRestart: {
    store: RestartStartDeps['store'] &
      Pick<
        IWorkflowStore,
        | 'acceptStartReceipt'
        | 'getWorkflowRun'
        | 'getStartReceipt'
        | 'recordAnswerOwed'
        | 'listStoppedItemRuns'
        | 'listRunFailures'
        | 'openRestarts'
        | 'readRunRepair'
      > &
      RecordedHostsStore;
    codebases: RestartStartDeps['codebases'];
    /**
     * The host the restart's start is recorded for: the install's trigger host
     * (`installTriggerHost`), which this surface's drains cover. Read only when a start is
     * written, so an operation that writes none opens nothing to find it.
     */
    hostId(): Promise<string>;
    /**
     * How the surface starts the restart it wrote, before the operation reads it back: the CLI
     * prepares it and detaches its run, a server drains its own host.
     */
    started(written: readonly SourceReceiptAcceptance[]): Promise<void>;
  };
}

/** The deps over `host`, starting what a restart writes on host `hostId` with `started`. */
export function runRestartDeps(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  surface: Pick<RunRestartDeps['runRestart'], 'hostId' | 'started'>
): Pick<RunRestartDeps, 'runRestart'> {
  return {
    runRestart: {
      store: host.deps.store,
      codebases: host.records.codebases,
      ...surface,
    },
  };
}

export const runRestartInputSchema = z.union(
  [runTargetByRunSchema, runTargetByItemSchema.omit({ all: true })],
  { error: 'Name one run with run, or one item with project and item.' }
);

/**
 * A run started again: `runId` is the stopped run, `status` where the restart's start stands,
 * `startId` the restart's id, which the run that replaces it gets, `newRunId` that id once the
 * start is queued or admitted, and `start` the restart's receipt.
 * With `alreadyRequested`, an earlier restart of the run was waiting or its run was live, so
 * nothing was written, and the other fields describe that one.
 */
export const runRestartedSchema = z.object({
  runId: z.string(),
  workflowName: z.string(),
  startId: startIdSchema,
  receiptId: z.string(),
  status: startStandingSchema.shape.status,
  newRunId: startStandingSchema.shape.runId,
  start: attentionStartSchema,
  alreadyRequested: z.boolean(),
});
export type RunRestarted = z.infer<typeof runRestartedSchema>;

export const runRestartResultSchema = z.object({
  /** The run started again: one, as a restart names one run. */
  runs: z.array(runRestartedSchema),
});

export const runRestartRefusalSchema = z.discriminatedUnion('code', [
  ...runTargetRefusalSchemas,
  z.object({
    code: z.literal('under_repair'),
    message: z.string(),
    /** Each run or waiting start that does the item's failed work again, with the failed run. */
    repairs: z.array(z.object({ runId: z.string(), repair: reportedRunRepairSchema })),
  }),
  notPermittedRefusalSchema,
  z.object({ code: z.literal('not_terminal'), message: z.string() }),
  z.object({ code: z.literal('sub_run'), message: z.string() }),
  z.object({ code: z.literal('pr_head'), message: z.string() }),
  z.object({ code: z.literal('source_unreadable'), message: z.string() }),
  z.object({ code: z.literal('source_missing'), message: z.string() }),
  z.object({ code: z.literal('project_missing'), message: z.string() }),
  z.object({ code: z.literal('no_start_user'), message: z.string() }),
  z.object({
    code: z.literal('refused'),
    message: z.string(),
    startId: startIdSchema,
    receiptId: z.string(),
    reason: z.string(),
    refusal: bindingRefusalSchema.optional(),
  }),
  ...notBegunRefusalSchemas,
  inputInvalidRefusalSchema,
]);
export type RunRestartRefusal = z.infer<typeof runRestartRefusalSchema>;

export const runRestartRefusals = refusalSet({
  name: 'RunRestartRefusal',
  schema: runRestartRefusalSchema,
  byCode: {
    ...runTargetRefusals,
    under_repair: {
      kind: 'conflict',
      meaning:
        "Another run already does the item's failed work again, or a start waits to, so nothing was started. repairs names each, with the failed run it is for.",
    },
    ...notPermittedRefusals,
    not_terminal: {
      kind: 'conflict',
      meaning: 'The run has not ended. Resume it, or abandon it before restarting it.',
    },
    sub_run: {
      kind: 'conflict',
      meaning:
        'The run is a sub-run, which would run outside its parent if it were restarted alone. Restart the parent, or the top run when the parent is a sub-run too; the message says what starts the work again when the parent cannot be restarted.',
    },
    pr_head: {
      kind: 'conflict',
      meaning: `The run was started on a pull request's head, which a restart cannot fetch. Start it again with ${START_AGAIN_WITH.binding}, or, when no binding started it, with ${START_AGAIN_WITH.operator}.`,
    },
    source_unreadable: {
      kind: 'conflict',
      meaning: `The run's record of its workflow source cannot be read, so where it was meant to start is not known. Start its work again with ${START_AGAIN_WITH.superseding_run} (runStart with supersedes).`,
    },
    source_missing: {
      kind: 'conflict',
      meaning: 'The path the run read its workflow from is no longer a directory.',
    },
    project_missing: {
      kind: 'conflict',
      meaning: "The run's project no longer exists.",
    },
    no_start_user: {
      kind: 'conflict',
      meaning:
        'Neither the caller nor the run names a user to start it as. The message says how to name one.',
    },
    ...startRefusedRefusals,
    ...notBegunRefusals,
  },
});

const { refuse } = runRestartRefusals;

/**
 * Whether attention lists `run` as its item's stop, by the queue's own reads: the run a
 * `stopped` entry names (`listStoppedItemRuns`), or a `run_failed` entry's
 * (`listRunFailures`). Restart by item follows attention: when each entry closes is the
 * queue's rule, not restart's.
 */
async function isListedStop(
  store: RunRestartDeps['runRestart']['store'],
  run: WorkflowRun
): Promise<boolean> {
  if (run.item_id === null) return false;
  const scope = { runs: [run.id], items: [] };
  const stops = await store.listStoppedItemRuns(scope);
  const failures = await store.listRunFailures(scope);
  return (
    stops.some(entry => !('type' in entry) && entry.id === run.id) ||
    failures.some(entry => !('type' in entry) && entry.run.id === run.id)
  );
}

/** The engine's refusal of `actor` restarting `run`, or undefined when they may. */
async function forbiddenFor(
  deps: RunRestartDeps,
  run: WorkflowRun,
  actor: RunActor
): Promise<RunActionForbiddenError | undefined> {
  try {
    await deps.operations.assertRunActionAllowed(run, actor, 'restart');
    return undefined;
  } catch (error) {
    if (error instanceof RunActionForbiddenError) return error;
    throw error;
  }
}

type UnderRepairRefusal = Extract<RunRestartRefusal, { code: 'under_repair' }>;

/**
 * The refusal that names what repairs the failed runs of `runs`, which are in start order, or
 * undefined when nothing does. One repair can cover several failures of the same work: it is
 * named once, for the newest of them.
 */
async function underRepair(
  store: RunRestartDeps['runRestart']['store'],
  runs: readonly { id: string; status: string }[]
): Promise<UnderRepairRefusal | undefined> {
  const found = new Map<string, { runId: string; repair: RunRepair }>();
  for (const { id: runId, status } of runs) {
    if (status !== 'failed') continue;
    const repair = await store.readRunRepair(runId);
    if (repair === null) continue;
    const by =
      repair.by === 'run'
        ? repair.runId
        : ('start' in repair ? repair.start : repair.restart).receiptId;
    found.set(by, { runId, repair });
  }
  if (found.size === 0) return undefined;
  const repairs = [...found.values()];
  return {
    code: 'under_repair',
    message: [
      "Nothing was started: the item's failed work is already being done again, or waits to be.",
      ...repairs.map(({ runId, repair }) => {
        const { says, inspect } = describeRepair(runId, repair);
        return `Failed run ${runId}: ${says} (on the CLI: \`${inspect}\`).`;
      }),
    ].join('\n'),
    repairs: repairs.map(({ runId, repair }) => ({ runId, repair: reportRunRepair(repair) })),
  };
}

type RunRestartInput = z.infer<typeof runRestartInputSchema>;

/**
 * The run `input` names. Attention holds an item's stop back while its restart waits, and the
 * restart's run closes it, so an item with no run listed is looked at once more for the one run
 * whose restart is open: `open` is that restart's receipt, and the answer. Without one such run,
 * whatever else repairs the item's failed runs refuses the restart (`underRepair`). The target is
 * never resolved again for a write, which could start a run the caller did not name.
 */
async function restartTarget(
  deps: RunRestartDeps,
  input: RunRestartInput
): Promise<
  { run: WorkflowRun; open?: string } | { refusal: RunTargetRefusal | UnderRepairRefusal }
> {
  const { store } = deps.runRestart;
  const target = await resolveRunTarget(deps, input, {
    applies: run => isListedStop(store, run),
    statePhrase: 'listed in attention as stopped',
    takesAll: false,
  });
  if (target.ok) return { run: target.runs[0] };
  const { refusal } = target;
  if (refusal.code !== 'no_run') return { refusal };
  const [restart, ...others] = await store.openRestarts(refusal.runs.map(({ id }) => id));
  if (restart === undefined || others.length > 0)
    return { refusal: (await underRepair(store, refusal.runs)) ?? refusal };
  const run = await deps.runTargets.store.getWorkflowRun(restart[0]);
  return run === null ? { refusal } : { run, open: restart[1].receiptId };
}

/** The restart of `run` recorded as receipt `receiptId`, as it stands now. */
async function restartedAs(
  deps: RunRestartDeps,
  run: WorkflowRun,
  receiptId: string,
  alreadyRequested: boolean
) {
  // Every restart is written matched; a refusal is its binding's.
  const read = await answerStart(deps, deps.runRestart.store, receiptId, { outcome: 'matched' });
  if ('notBegun' in read) return refuse(read.notBegun);
  const { startId, start, inspected, refused } = read;
  if (refused !== undefined)
    return refuse({
      code: 'refused',
      // The cause comes last, so nothing is appended to text that may end in its own period.
      message: `The restart of run ${run.id} was refused. Fix the cause, then restart it again with runRestart (on the CLI: \`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'restart', run.id)}\`). The cause: ${refused.reason}`,
      startId,
      receiptId,
      ...refused,
    });
  const { status, runId: newRunId } = startStandingOf(inspected);
  const restarted: RunRestarted = {
    runId: run.id,
    workflowName: run.workflow_name,
    startId,
    receiptId,
    status,
    newRunId,
    start,
    alreadyRequested,
  };
  return { ok: true as const, result: { runs: [restarted] } };
}

const operation = operationOver<RunRestartDeps>();

/**
 * Start a stopped run again from its record, or an item's stopped run, as a new run recorded as
 * replacing it. The start is admitted like any other: checkout, capacity, holds and access.
 */
const runRestart = operation(operatorDeclarations.runRestart, {
  input: runRestartInputSchema,
  result: runRestartResultSchema,
  refusals: {
    set: runRestartRefusals,
    codes: [
      'unknown_run',
      'unknown_project',
      'project_ambiguous',
      'unknown_item',
      'item_unreadable',
      'no_run',
      'under_repair',
      'several_runs',
      'not_permitted',
      'not_terminal',
      'sub_run',
      'pr_head',
      'source_unreadable',
      'source_missing',
      'project_missing',
      'no_start_user',
      'refused',
      'start_unreadable',
      'start_not_prepared',
    ],
  },
  run: async (deps, input, actor) => {
    const { runRestart } = deps;
    const target = await restartTarget(deps, input);
    if ('refusal' in target) return refuse(target.refusal);
    const { run, open } = target;
    const forbidden = await forbiddenFor(deps, run, actor);
    if (forbidden !== undefined) return refuse(notPermittedRefusal(forbidden));
    if (open !== undefined) return restartedAs(deps, run, open, true);
    const described = restartOfRun(run, await readParentRecord(runRestart.store, run));
    if (!described.ok) return refuse(described.refusal);
    const written = await restartStart(runRestart, described.restart, {
      hostId: await runRestart.hostId(),
      runAsUserId: actor.kind === 'user' ? actor.userId : (run.user_id ?? undefined),
    });
    if (!written.ok) return refuse(written.refusal);
    const { acceptance } = written;
    const { receiptId, replay } = await runRestart.store.acceptStartReceipt(acceptance);
    // A replay wrote nothing, so there is nothing of this call's to start.
    if (!replay) await runRestart.started([acceptance]);
    return restartedAs(deps, run, receiptId, replay);
  },
});

/** The restart operation; an entry on the operator table, joined through `runOperationEntries`. */
export const runRestartEntries = { runRestart } as const;
