/**
 * `--item <key>` on `workflow wait` and `abandon`: the item's project (the working
 * directory's), its runs, and the item forms of the two verbs. Which runs a verb applies to,
 * and the refusals when the item does not name exactly those, are the run target's
 * (`@archon/core/operations/run-target`); `workflow cancel` reaches it through the operator
 * table. The engine never chooses between runs; an ambiguous item is refused with its runs
 * listed.
 */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { projectRefForCodebase } from '@archon/core/operations/attention-queue';
import { findCodebaseForCheckoutPath } from '@archon/core/services/codebase-checkout-resolver';
import {
  readTargetItem,
  selectTargetRuns,
  targetRun,
  type RunTargetRefusal,
  type TargetRun,
} from '@archon/core/operations/run-target';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { waitForItemAttention, type ItemRunWait } from '@archon/core/services/item-attention-watch';
import { workflowOperationErrorMessage } from '@archon/core/operations/workflow-operations';
import {
  isLiveRunStatus,
  TERMINAL_WORKFLOW_STATUSES,
} from '@archon/workflows/schemas/workflow-run';
import { writeJsonLine, writeStderr } from '../utils/stdout';
import { announceWaitAttached, formatWaitOutcome, waitOutcomePayload } from './workflow-inspect';
import {
  abandonOneRun,
  formatAbandonResult,
  printAbandonResult,
  type AbandonResult,
} from './workflow-run-stop';
import { itemRunLine } from './run-operation-text';
import { getLog, inheritedWorkflowCodebase, jsonWriteError } from './workflow-shared';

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

export type ItemVerb = 'wait' | 'abandon';

export type ItemRunsRefusalReason =
  | 'no_project'
  | 'not_found'
  | 'unreadable'
  | 'no_run'
  | 'several_runs';

/** Why `--item` names no run to act on. `runs` lists the runs the operator chooses from. */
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
  no_run: 'no_run',
  several_runs: 'several_runs',
} as const satisfies Partial<Record<RunTargetRefusal['code'], ItemRunsRefusalReason>>;

function itemRefusal(
  refusal: Extract<RunTargetRefusal, { code: keyof typeof ITEM_REFUSAL_REASON }>
): ItemRunsRefusal {
  return new ItemRunsRefusal(
    ITEM_REFUSAL_REASON[refusal.code],
    refusal.message,
    'runs' in refusal ? refusal.runs : []
  );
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
  verb: ItemVerb,
  key: string,
  json: boolean | undefined
): Promise<number> {
  const refusal = error instanceof ItemRunsRefusal ? error : undefined;
  const message = workflowOperationErrorMessage(error);
  if (json) {
    await writeJsonLine({
      ok: false,
      action: verb,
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

/** How the item form of abandon acts on one run, reusing the run-id form's parts. */
interface ItemRunAction<Result> {
  verb: 'abandon';
  statePhrase: string;
  applies: (run: WorkflowRun) => boolean;
  act: (host: WorkflowHost, runId: string) => Promise<Result>;
  payload: (runId: string, result: Result) => object;
  print: (runId: string, result: Result) => void;
}

const ABANDON_ITEM_RUN: ItemRunAction<AbandonResult> = {
  verb: 'abandon',
  statePhrase: 'live',
  // The item's live work. A failed run or a cancelled run's cleanup retry is abandoned by
  // id: counting them would make almost every item with history ambiguous.
  applies: run => isLiveRunStatus(run.status),
  act: abandonOneRun,
  payload: formatAbandonResult,
  print: printAbandonResult,
};

export interface ItemControlOptions {
  json?: boolean;
  /** Act on every run the verb applies to instead of refusing when several do. */
  allRuns?: boolean;
}

/** `workflow abandon --item <key>`: abandon the item's live run, or each with `allRuns`. */
export function workflowAbandonItemCommand(
  host: WorkflowHost,
  key: string,
  cwd: string,
  opts: ItemControlOptions = {}
): Promise<number> {
  return runItemControl(host, key, cwd, opts, ABANDON_ITEM_RUN);
}

/**
 * Act on the selected runs one at a time, in start order, exactly as the run-id form acts
 * on one, so a live owner is handled the same way. One run's failure does not stop the
 * rest; every run is reported, and the exit status is 1 when any failed.
 */
async function runItemControl<Result>(
  host: WorkflowHost,
  key: string,
  cwd: string,
  opts: ItemControlOptions,
  action: ItemRunAction<Result>
): Promise<number> {
  let selected: WorkflowRun[];
  try {
    const { runs } = await resolveItemRuns(host, cwd, key);
    const selection = selectTargetRuns(runs, action.applies, {
      key,
      statePhrase: action.statePhrase,
      all: opts.allRuns,
    });
    if (!selection.ok) throw itemRefusal(selection.refusal);
    selected = selection.runs;
  } catch (error) {
    return writeItemRefusal(error, action.verb, key, opts.json);
  }

  const results: object[] = [];
  let failed = false;
  for (const run of selected) {
    try {
      const result = await action.act(host, run.id);
      if (opts.json) results.push(action.payload(run.id, result));
      else action.print(run.id, result);
    } catch (error) {
      failed = true;
      if (opts.json) results.push(jsonWriteError(run.id, action.verb, error));
      else await writeStderr(`Error: ${workflowOperationErrorMessage(error)}\n`);
    }
  }
  if (opts.json) await writeJsonLine({ ok: !failed, action: action.verb, item: key, results });
  return failed ? 1 : 0;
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
    return writeItemRefusal(error, 'wait', key, json);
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
  return results.some(({ result }) => result.kind === 'deadline') ? 3 : 1;
}
