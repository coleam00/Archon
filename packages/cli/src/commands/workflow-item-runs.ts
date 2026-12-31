/**
 * `--item <key>` on `workflow wait`: the item's project (the working directory's), its runs and
 * the starts that have no run yet, and the item form of wait. The item read is the run target's
 * (`@archon/core/operations/run-target`); `workflow cancel` and `workflow abandon` reach the
 * run target through the operator table.
 */
import type { CliReaders } from '../utils/command-host';
import { projectRefForCodebase } from '@archon/core/operations/attention-queue';
import { findCodebaseForCheckoutPath } from '@archon/core/services/codebase-checkout-resolver';
import {
  readTargetItem,
  targetRun,
  type RunTargetRefusal,
  type TargetRun,
} from '@archon/core/operations/run-target';
import {
  waitForItemAttention,
  type ItemStartWait,
  type ItemWait,
  type ItemWork,
} from '@archon/core/services/item-attention-watch';
import { workflowOperationErrorMessage } from '@archon/core/operations/workflow-operations';
import { writeJsonLine, writeStderr } from '../utils/stdout';
import { COMMAND_EXITS, type CommandExit, type PlainExit } from '../utils/exit-codes';
import {
  announceWaitAttached,
  announceWaitStart,
  formatWaitOutcome,
  waitOutcomePayload,
  type WaitOutcome,
} from './workflow-inspect';
import { startLabel } from './queued-start-text';
import { readRunTarget } from './run-target';
import { itemRunLine } from './run-operation-text';
import { getLog, inheritedWorkflowCodebase } from './workflow-shared';

export type RunsCodebase = Awaited<ReturnType<typeof findCodebaseForCheckoutPath>> | undefined;

/**
 * The project `workflow runs` lists: the chat-selected project, none with `--all`, else
 * the registered project of `cwd` (null when `cwd` is in none).
 */
export async function findRunsCodebase(
  host: CliReaders,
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
 * The read of the item `key` names in the project `workflow runs --item` reads: its starts with
 * no run yet, and every one of its runs as the run target reads them (`readTargetItem`). Starts
 * come first, so one admitted between the two reads is in both, never in neither. The read
 * refuses when the item or one of its runs does not read.
 */
async function resolveItemWork(
  host: CliReaders,
  cwd: string,
  key: string
): Promise<() => Promise<ItemWork>> {
  const codebase = await findRunsCodebase(host, cwd, {});
  if (codebase instanceof Error) throw codebase;
  if (!codebase) {
    throw new ItemRunsRefusal(
      'no_project',
      "--item names an item in one registered project; run it from that project's checkout."
    );
  }
  const { store } = host.deps;
  const project = projectRefForCodebase(codebase);
  const readItem = async () => {
    const found = await readTargetItem(store, project, key);
    if (!found.ok) throw itemRefusal(found.refusal);
    return found;
  };
  const { item } = await readItem();
  return async () => {
    const starts = await store.listItemStarts(item.id);
    return { starts, runs: (await readItem()).runs };
  };
}

/** Report a refusal (or a failed item read) and return the exit status. */
export async function writeItemRefusal(
  error: unknown,
  key: string,
  json: boolean | undefined
): Promise<PlainExit> {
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

/** Say on stderr that the wait follows a start, unless it stopped waiting meanwhile. */
async function announceItemStart(
  host: CliReaders,
  { runId, workflow, state }: ItemStartWait,
  json: boolean | undefined
): Promise<void> {
  if (runId === null) {
    if (state.status !== 'pending') return;
    const start = { workflow, hostId: null, codebaseId: null, startId: null, start: state };
    return announceWaitStart(host.deps.store, { kind: 'pending', ...start }, json);
  }
  const target = await readRunTarget(host, runId);
  if (target.kind === 'queued' || target.kind === 'pending')
    await announceWaitStart(host.deps.store, target, json);
}

/** What `workflow wait <run-id>` ends with for a start where this one stood. */
function startOutcome({ runId, receiptId, state }: ItemStartWait): WaitOutcome {
  return state.status === 'queued' || state.status === 'pending'
    ? { kind: 'deadline', runId, observedStatus: state.status }
    : { kind: 'not_found', runId, start: { state, receiptId } };
}

/** One result: its outcome, and how `--json` and text print it. */
function itemWaitResult(wait: ItemWait): { outcome: WaitOutcome; payload: object; text: string } {
  if ('result' in wait) {
    const { runId, result } = wait;
    return {
      outcome: result,
      payload: waitOutcomePayload(runId, runId, result),
      text: formatWaitOutcome(runId, result),
    };
  }
  const { runId, receiptId, bindingId, workflow } = wait.start;
  const outcome = startOutcome(wait.start);
  const payload = waitOutcomePayload(runId, runId, outcome);
  if (runId !== null || receiptId === null)
    return { outcome, payload, text: formatWaitOutcome(runId, outcome) };
  return {
    outcome,
    // An older binary recorded it without an id, so its receipt and binding name it.
    payload: { ...payload, receiptId, bindingId },
    text: formatWaitOutcome(runId, outcome, startLabel(workflow, { startId: null, receiptId })),
  };
}

/**
 * `workflow wait --item <key>`: block until a run on the item needs attention, ends, loses
 * its owner, or reaches the deadline. A start on the item that has no run yet is waited for
 * too, then its run. Runs already ended at call time are history; a run that starts on the
 * item during the wait is watched too. Every run that settled is reported by id, so nothing is
 * chosen between. An item with nothing live and nothing waiting is refused. Exit codes as
 * `workflowWaitCommand`.
 */
export async function workflowWaitItemCommand(
  host: CliReaders,
  key: string,
  cwd: string,
  { json, timeoutSeconds }: { json?: boolean; timeoutSeconds?: number } = {}
): Promise<CommandExit<'workflow wait'>> {
  let waits: ItemWait[];
  try {
    const read = await resolveItemWork(host, cwd, key);
    const initial = await read();
    waits = await waitForItemAttention(host.deps.store, initial, read, {
      ...(timeoutSeconds === undefined ? {} : { deadlineMs: timeoutSeconds * 1000 }),
      onAttached: (runId, observedStatus, ownerLiveness) =>
        announceWaitAttached(runId, observedStatus, json, ownerLiveness),
      onStartWaiting: start => announceItemStart(host, start, json),
    });
    if (waits.length === 0)
      throw new ItemRunsRefusal(
        'no_run',
        `No live run on item '${key}', and no start waiting.`,
        initial.runs.map(targetRun)
      );
  } catch (error) {
    if (!(error instanceof ItemRunsRefusal))
      getLog().error({ err: error, item: key }, 'cli.workflow_wait_item_failed');
    return writeItemRefusal(error, key, json);
  }

  const results = waits.map(itemWaitResult);
  const exitCode = waitItemExitCode(results.map(({ outcome }) => outcome.kind));
  if (json) {
    await writeJsonLine({
      ok: exitCode !== 1,
      action: 'wait',
      item: key,
      results: results.map(({ payload }) => payload),
    });
  } else {
    for (const { text } of results) console.log(text);
  }
  return exitCode;
}

/** 0 when a run needs attention, lost its owner or waits for one gone quiet elsewhere, 3 when the deadline came first, else 1. */
function waitItemExitCode(outcomes: readonly WaitOutcome['kind'][]): CommandExit<'workflow wait'> {
  const answers: readonly WaitOutcome['kind'][] = ['attention', 'owner_lost', 'owner_elsewhere'];
  if (outcomes.some(outcome => answers.includes(outcome))) return 0;
  return outcomes.includes('deadline') ? COMMAND_EXITS['workflow wait'].deadline.code : 1;
}
