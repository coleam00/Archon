/**
 * `--item <key>` on `workflow wait`: the item's project (the working directory's), its runs and
 * the starts that have no run yet, and the item form of wait. The item read is the run target's
 * (`@archon/core/operations/run-target`); `workflow cancel` and `workflow abandon` reach the
 * run target through the operator table.
 */
import type { CliReaders } from '../utils/command-host';
import { projectRefForCodebase } from '@archon/core/operations/attention-queue';
import { findCodebaseForCheckoutPath } from '@archon/core/services/codebase-checkout-resolver';
import { readTargetItem, targetRun, type TargetRun } from '@archon/core/operations/run-target';
import type { Refusal } from '@archon/core/operations/operation';
import {
  waitForItemAttention,
  type ItemStartWait,
  type ItemWait,
  type ItemWork,
} from '@archon/core/services/item-attention-watch';
import { workflowOperationErrorMessage } from '@archon/core/operations/workflow-operations';
import { writeJsonLine, writeStderr } from '../utils/stdout';
import { COMMAND_EXITS, type CommandExit } from '../utils/exit-codes';
import { CommandRefused, type RefusalCode, refused } from '../utils/print-refusal';
import {
  announceWaitAttached,
  announceWaitStart,
  waitOutcomePayload,
  waitOutcomeText,
  type WaitOutcome,
} from './workflow-inspect';
import { startLabel } from './queued-start-text';
import { readRunTarget } from './run-target';
import { itemRunLine } from './run-operation-text';
import { getLog, inheritedWorkflowCodebase } from './workflow-shared';

type RunsCodebase = Awaited<ReturnType<typeof findCodebaseForCheckoutPath>> | undefined;

/**
 * The project whose items `--item` names: the chat-selected project, else the registered project
 * of `cwd` (null when `cwd` is in none).
 */
export async function findRunsCodebase(
  host: CliReaders,
  cwd: string
): Promise<RunsCodebase | Error> {
  try {
    const inherited = await inheritedWorkflowCodebase(host);
    if (inherited !== undefined) return inherited;
    // `resolveRunIdArg` uses this same lookup on the same cwd, so a listed prefix resolves.
    return await findCodebaseForCheckoutPath(cwd, host.records.codebases);
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, cwd }, 'cli.workflow_runs_codebase_lookup_failed');
    return new Error(`Failed to resolve workflow runs project: ${err.message}`, { cause: err });
  }
}

/** A refusal of `workflow wait --item <key>`. */
const refuseItemWait = <R extends Refusal & { code: RefusalCode<'workflow wait'> }>(
  key: string,
  refusal: R,
  text?: string
): CommandRefused =>
  refused('workflow wait', refusal, {
    beside: { action: 'wait', item: key },
    ...(text === undefined ? {} : { text }),
  });

/** The refusal of an item with nothing to wait for, whose text lists the item's `runs`. */
function noRunToWaitFor(key: string, runs: readonly TargetRun[]): CommandRefused {
  const message = `No live run on item '${key}', and no start waiting.`;
  return refuseItemWait(
    key,
    { code: 'no_run', message, runs },
    [`Error: ${message}`, ...runs.map(itemRunLine)].join('\n')
  );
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
  const codebase = await findRunsCodebase(host, cwd);
  if (codebase instanceof Error) throw codebase;
  if (!codebase) {
    throw refuseItemWait(key, {
      code: 'no_project',
      message:
        "--item names an item in one registered project; run it from that project's checkout.",
    });
  }
  const { store } = host.deps;
  const project = projectRefForCodebase(codebase);
  const readItem = async () => {
    const found = await readTargetItem(store, project, key);
    if (!found.ok) throw refuseItemWait(key, found.refusal);
    return found;
  };
  const { item } = await readItem();
  return async () => {
    const starts = await store.listItemStarts(item.id);
    return { starts, runs: (await readItem()).runs };
  };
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
function itemWaitResult(
  host: CliReaders,
  wait: ItemWait
): { outcome: WaitOutcome; payload: object; text: () => Promise<string> } {
  if ('result' in wait) {
    const { runId, result } = wait;
    return {
      outcome: result,
      payload: waitOutcomePayload(runId, runId, result),
      text: () => waitOutcomeText(host, runId, result),
    };
  }
  const { runId, receiptId, bindingId, workflow } = wait.start;
  const outcome = startOutcome(wait.start);
  const payload = waitOutcomePayload(runId, runId, outcome);
  if (runId !== null || receiptId === null)
    return { outcome, payload, text: () => waitOutcomeText(host, runId, outcome) };
  const name = startLabel(workflow, { startId: null, receiptId });
  return {
    outcome,
    // An older binary recorded it without an id, so its receipt and binding name it.
    payload: { ...payload, receiptId, bindingId },
    text: () => waitOutcomeText(host, runId, outcome, name),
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
  let initial: ItemWork;
  try {
    const read = await resolveItemWork(host, cwd, key);
    initial = await read();
    waits = await waitForItemAttention(host.deps.store, initial, read, {
      ...(timeoutSeconds === undefined ? {} : { deadlineMs: timeoutSeconds * 1000 }),
      onAttached: (runId, observedStatus, ownerLiveness) =>
        announceWaitAttached(runId, observedStatus, json, ownerLiveness),
      onStartWaiting: start => announceItemStart(host, start, json),
    });
  } catch (error) {
    if (error instanceof CommandRefused) throw error;
    getLog().error({ err: error, item: key }, 'cli.workflow_wait_item_failed');
    const message = workflowOperationErrorMessage(error);
    if (json) await writeJsonLine({ ok: false, action: 'wait', item: key, error: message });
    else await writeStderr(`Error: ${message}\n`);
    return 1;
  }
  const runs = initial.runs.map(targetRun);
  if (waits.length === 0) throw noRunToWaitFor(key, runs);

  const results = waits.map(wait => itemWaitResult(host, wait));
  if (results.every(({ outcome }) => outcome.kind === 'not_found'))
    throw refused(
      'workflow wait',
      { code: 'no_run', message: `No run came of a start on item '${key}'.`, runs },
      {
        beside: { action: 'wait', item: key, results: results.map(({ payload }) => payload) },
        text: (await Promise.all(results.map(({ text }) => text()))).join('\n'),
        to: 'stdout',
      }
    );
  if (json) {
    await writeJsonLine({
      ok: true,
      action: 'wait',
      item: key,
      results: results.map(({ payload }) => payload),
    });
  } else {
    for (const { text } of results) console.log(await text());
  }
  // 0 when a run needs attention, lost its owner or waits for one gone quiet elsewhere.
  const answers: readonly WaitOutcome['kind'][] = ['attention', 'owner_lost', 'owner_elsewhere'];
  return results.some(({ outcome }) => answers.includes(outcome.kind))
    ? 0
    : COMMAND_EXITS['workflow wait'].deadline.code;
}
