/**
 * The restart operation: start a stopped run again from its record, named by its id or by its
 * item (`./run-target`). It is the implementation of its declaration in
 * `./operator-declarations`, joined to the table through `./run-operations`.
 *
 * Core writes the restart as a receipt (`restartStart`); starting it is the surface's, as for a
 * `trigger retry`: the CLI prepares it before the operation reads it back, and a server's drain
 * prepares it on its host. The restarted run is never touched: the new run is recorded as
 * replacing it, and lifecycle stays the engine's.
 *
 * One restart of a run is open at a time. The store decides that as it accepts the receipt
 * (`acceptStartReceipt`): while an earlier restart waits or its run is live, a second one writes
 * nothing and is answered with the first (`alreadyRequested`).
 */
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { bindingRefusalSchema } from '@archon/workflows/schemas/binding-refusal';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { startStandingSchema } from '@archon/workflows/schemas/start-acceptance';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import type { WorkflowHost } from '../workflows/host-store';
import { restartOfRun, restartStart, type RestartStartDeps } from '../workflows/run-restart';
import { attentionStartSchema } from './attention-operations';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import {
  notPermittedRefusal,
  notPermittedRefusalSchema,
  RunActionForbiddenError,
  type RunActor,
} from './run-authorization';
import type { WorkflowOperations } from './workflow-operations';
import {
  resolveRunTarget,
  runTargetByItemSchema,
  runTargetByRunSchema,
  runTargetRefusalKinds,
  runTargetRefusalSchemas,
  type RunTargetDeps,
  type RunTargetRefusal,
} from './run-target';
import { answerStart, startStandingOf, startUnreadableRefusalSchema } from './start-read-back';

/** What `runRestart` reads and writes, beside the run target. */
export interface RunRestartDeps extends RunTargetDeps {
  /** The engine's rule for who may act on a run, asked before the restart is written. */
  operations: Pick<WorkflowOperations, 'assertRunActionAllowed'>;
  runRestart: {
    store: RestartStartDeps['store'] &
      Pick<
        IWorkflowStore,
        | 'acceptStartReceipt'
        | 'getStartReceipt'
        | 'recordAnswerOwed'
        | 'listStoppedItemRuns'
        | 'listRunFailures'
        | 'openRestarts'
      >;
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
 * `newRunId` the id of the run that replaces it, and `start` the restart's receipt. A queued
 * start has the id, but no run has it until the start is admitted; a pending one has none.
 * With `alreadyRequested`, an earlier restart of the run was waiting or its run was live, so
 * nothing was written, and the other fields describe that one.
 */
export const runRestartedSchema = z.object({
  runId: z.string(),
  workflowName: z.string(),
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
  notPermittedRefusalSchema,
  /** The run has not ended: resume it, or abandon it first. */
  z.object({ code: z.literal('not_terminal'), message: z.string() }),
  /** A `workflow:` sub-run: its parent is the run to restart. */
  z.object({ code: z.literal('sub_run'), message: z.string() }),
  /** Started on a pull request's head: start it again from its binding. */
  z.object({ code: z.literal('pr_head'), message: z.string() }),
  /** Its recorded workflow source cannot be read, so where it started is unknown. */
  z.object({ code: z.literal('source_unreadable'), message: z.string() }),
  /** The directory its definitions were read from is no longer a directory. */
  z.object({ code: z.literal('source_missing'), message: z.string() }),
  /** Its project no longer exists. */
  z.object({ code: z.literal('project_missing'), message: z.string() }),
  /** Neither the caller nor the run names a user the restart could run as. */
  z.object({ code: z.literal('no_start_user'), message: z.string() }),
  /**
   * The restart was written and its preparation or admission refused it, with why. Restart
   * the run again once the cause is fixed; `receiptId` is the refused restart's.
   */
  z.object({
    code: z.literal('refused'),
    message: z.string(),
    receiptId: z.string(),
    reason: z.string(),
    refusal: bindingRefusalSchema.optional(),
  }),
  startUnreadableRefusalSchema,
  inputInvalidRefusalSchema,
]);
export type RunRestartRefusal = z.infer<typeof runRestartRefusalSchema>;

export const runRestartRefusals = refusalSet({
  name: 'RunRestartRefusal',
  schema: runRestartRefusalSchema,
  kinds: {
    ...runTargetRefusalKinds,
    not_permitted: 'forbidden',
    not_terminal: 'conflict',
    sub_run: 'conflict',
    pr_head: 'conflict',
    source_unreadable: 'conflict',
    source_missing: 'conflict',
    project_missing: 'conflict',
    no_start_user: 'conflict',
    refused: 'conflict',
    start_unreadable: 'conflict',
    input_invalid: 'invalid',
  },
  described: {
    unknown: 'No run, project or item matches the target',
    forbidden: 'The caller may not restart the run',
    conflict:
      'The run has not ended, its record cannot describe a restart, its start was refused or does not read, or the item names no one stopped run',
    invalid: 'The target is not one run or one item of one project',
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
  const listed = [
    ...(await store.listStoppedItemRuns({ runs: [], items: [run.item_id] })),
    ...(await store.listRunFailures([run.id])),
  ];
  return listed.some(entry => !('type' in entry) && entry.id === run.id);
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

type RunRestartInput = z.infer<typeof runRestartInputSchema>;

/**
 * The run `input` names. Attention holds an item's stop back while its restart waits, and the
 * restart's run closes it, so an item with no run listed is looked at once more for the one run
 * whose restart is open: `open` is that restart's receipt, and the answer. The target is never
 * resolved again for a write, which could start a run the caller did not name.
 */
async function restartTarget(
  deps: RunRestartDeps,
  input: RunRestartInput
): Promise<{ run: WorkflowRun; open?: string } | { refusal: RunTargetRefusal }> {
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
  if (restart === undefined || others.length > 0) return { refusal };
  const run = await deps.runTargets.store.getWorkflowRun(restart[0]);
  return run === null ? { refusal } : { run, open: restart[1].receiptId };
}

/** The restart of `run` recorded as receipt `receiptId`, as it stands now. */
async function restartedAs(
  store: RunRestartDeps['runRestart']['store'],
  run: WorkflowRun,
  receiptId: string,
  alreadyRequested: boolean
) {
  // Every restart is written matched; a refusal is its binding's.
  const read = await answerStart(store, receiptId, { outcome: 'matched' });
  if ('unreadable' in read) return refuse(read.unreadable);
  const { start, inspected, refused } = read;
  if (refused !== undefined)
    return refuse({
      code: 'refused',
      // The cause comes last, so nothing is appended to text that may end in its own period.
      message: `The restart of run ${run.id} was refused. Fix the cause, then restart it again with runRestart (on the CLI: \`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'restart', run.id)}\`). The cause: ${refused.reason}`,
      receiptId,
      ...refused,
    });
  const { status, runId: newRunId } = startStandingOf(inspected);
  const restarted: RunRestarted = {
    runId: run.id,
    workflowName: run.workflow_name,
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
    ],
  },
  run: async (deps, input, actor) => {
    const { runRestart } = deps;
    const target = await restartTarget(deps, input);
    if ('refusal' in target) return refuse(target.refusal);
    const { run, open } = target;
    const forbidden = await forbiddenFor(deps, run, actor);
    if (forbidden !== undefined) return refuse(notPermittedRefusal(forbidden));
    if (open !== undefined) return restartedAs(runRestart.store, run, open, true);
    const described = restartOfRun(run);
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
    return restartedAs(runRestart.store, run, receiptId, replay);
  },
});

/** The restart operation; an entry on the operator table, joined through `runOperationEntries`. */
export const runRestartEntries = { runRestart } as const;
