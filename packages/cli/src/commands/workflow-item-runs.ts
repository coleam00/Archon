/**
 * `--item <key>` on `workflow wait`: the item's project (the working directory's), its runs,
 * and the item form of wait. The item read is the run target's
 * (`@archon/core/operations/run-target`); `workflow cancel` and `workflow abandon` reach the
 * run target through the operator table.
 */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { projectRefForCodebase } from '@archon/core/operations/attention-queue';
import { findCodebaseForCheckoutPath } from '@archon/core/services/codebase-checkout-resolver';
import {
  readTargetItem,
  targetRun,
  type RunTargetRefusal,
  type TargetRun,
} from '@archon/core/operations/run-target';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { waitForItemAttention, type ItemRunWait } from '@archon/core/services/item-attention-watch';
import { workflowOperationErrorMessage } from '@archon/core/operations/workflow-operations';
import { TERMINAL_WORKFLOW_STATUSES } from '@archon/workflows/schemas/workflow-run';
import { writeJsonLine, writeStderr } from '../utils/stdout';
import { WAIT_DEADLINE_EXIT } from '../utils/workflow-exit-code';
import { announceWaitAttached, formatWaitOutcome, waitOutcomePayload } from './workflow-inspect';
import { itemRunLine } from './run-operation-text';
import { getLog, inheritedWorkflowCodebase } from './workflow-shared';

export type RunsCodebase = Awaited<ReturnType<typeof findCodebaseForCheckoutPath>> | undefined;

/**
 * The project `workflow runs` lists: the chat-selected project, none with `--all`, else
 * the registered project of `cwd` (null when `cwd` is in none).
 */
export async function findRunsCodebase(
  host: WorkflowHost,
  cwd: string,
  opts: { all?: boolean }
): Promise<RunsCodebase | Error> {
  try {
    const inherited = await inheritedWorkflowCodebase(host, opts.all);
    if (inherited !== undefined || opts.all) return inherited;
    // `resolveRunIdArg` uses this same lookup on the same cwd, so a listed prefix resolves.
    return await findCodebaseForCheckoutPath(cwd, host.records.codebases);
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, cwd }, 'cli.workflow_runs_codebase_lookup_failed');
    return new Error(`Failed to resolve workflow runs project: ${err.message}`, { cause: err });
  }
}

export type ItemRunsRefusalReason = 'no_project' | 'not_found' | 'unreadable' | 'no_run';

/** Why `--item` names no run to wait on. `runs` lists the item's runs. */
export class ItemRunsRefusal extends Error {
  constructor(
    readonly reason: ItemRunsRefusalReason,
    message: string,
    readonly runs: readonly TargetRun[] = []
  ) {
    super(message);
    this.name = 'ItemRunsRefusal';
  }
}

export interface ItemRuns {
  /** Re-reads the item's runs; refuses when the item or one of its runs no longer reads. */
  read: () => Promise<WorkflowRun[]>;
  /** The item's own runs, in start order. */
  runs: WorkflowRun[];
}

/** The run target's refusal, in the item form's own output. */
const ITEM_REFUSAL_REASON = {
  unknown_item: 'not_found',
  item_unreadable: 'unreadable',
} as const satisfies Partial<Record<RunTargetRefusal['code'], ItemRunsRefusalReason>>;

function itemRefusal(
  refusal: Extract<RunTargetRefusal, { code: keyof typeof ITEM_REFUSAL_REASON }>
): ItemRunsRefusal {
  return new ItemRunsRefusal(ITEM_REFUSAL_REASON[refusal.code], refusal.message);
}

/**
 * The item `key` names in the project `workflow runs --item` reads, with every one of its
 * runs, as the run target reads them (`readTargetItem`).
 */
export async function resolveItemRuns(
  host: WorkflowHost,
  cwd: string,
  key: string
): Promise<ItemRuns> {
  const codebase = await findRunsCodebase(host, cwd, {});
  if (codebase instanceof Error) throw codebase;
  if (!codebase) {
    throw new ItemRunsRefusal(
      'no_project',
      "--item names an item in one registered project; run it from that project's checkout."
    );
  }
  const project = projectRefForCodebase(codebase);
  const read = async (): Promise<WorkflowRun[]> => {
    const found = await readTargetItem(host.deps.store, project, key);
    if (!found.ok) throw itemRefusal(found.refusal);
    return found.runs;
  };
  return { read, runs: await read() };
}

/** Report a refusal (or a failed item read) and return the exit status. */
export async function writeItemRefusal(
  error: unknown,
  key: string,
  json: boolean | undefined
): Promise<number> {
  const refusal = error instanceof ItemRunsRefusal ? error : undefined;
  const message = workflowOperationErrorMessage(error);
  if (json) {
    await writeJsonLine({
      ok: false,
      action: 'wait',
      item: key,
      ...(refusal ? { reason: refusal.reason } : {}),
      error: message,
      ...(refusal && refusal.runs.length > 0 ? { runs: refusal.runs } : {}),
    });
    return 1;
  }
  const lines = [`Error: ${message}`, ...(refusal?.runs ?? []).map(itemRunLine)];
  await writeStderr(`${lines.join('\n')}\n`);
  return 1;
}

/**
 * `workflow wait --item <key>`: block until a run on the item needs attention, ends, loses
 * its owner, or reaches the deadline. Runs already ended at call time are history; a run
 * that starts on the item during the wait is watched too. Every run that settled is
 * reported by id, so nothing is chosen between. Exit codes as `workflowWaitCommand`.
 */
export async function workflowWaitItemCommand(
  host: WorkflowHost,
  key: string,
  cwd: string,
  { json, timeoutSeconds }: { json?: boolean; timeoutSeconds?: number } = {}
): Promise<number> {
  let results: ItemRunWait[];
  try {
    const item = await resolveItemRuns(host, cwd, key);
    if (item.runs.every(run => TERMINAL_WORKFLOW_STATUSES.includes(run.status)))
      throw new ItemRunsRefusal(
        'no_run',
        `No live run on item '${key}'.`,
        item.runs.map(targetRun)
      );
    results = await waitForItemAttention(host.deps.store, item.runs, item.read, {
      doorbell: host.doorbell,
      ...(timeoutSeconds === undefined ? {} : { deadlineMs: timeoutSeconds * 1000 }),
      onAttached: (runId, observedStatus, ownerLiveness) =>
        announceWaitAttached(runId, observedStatus, json, ownerLiveness),
    });
  } catch (error) {
    if (!(error instanceof ItemRunsRefusal))
      getLog().error({ err: error, item: key }, 'cli.workflow_wait_item_failed');
    return writeItemRefusal(error, key, json);
  }

  const exitCode = waitItemExitCode(results);
  if (json) {
    await writeJsonLine({
      ok: exitCode !== 1,
      action: 'wait',
      item: key,
      results: results.map(({ runId, result }) => waitOutcomePayload(runId, runId, result)),
    });
  } else {
    for (const { runId, result } of results) console.log(formatWaitOutcome(runId, result));
  }
  return exitCode;
}

/** 0 when a run needs attention or lost its owner, 3 when the deadline came first, else 1. */
function waitItemExitCode(results: readonly ItemRunWait[]): number {
  if (results.some(({ result }) => result.kind === 'attention' || result.kind === 'owner_lost'))
    return 0;
  return results.some(({ result }) => result.kind === 'deadline') ? WAIT_DEADLINE_EXIT : 1;
}
