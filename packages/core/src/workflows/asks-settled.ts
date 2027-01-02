/**
 * Asks-settled bindings: a trigger file in `ARCHON_HOME/triggers/` with `on.asksSettled`
 * starts its binding on the same item when the asks a run of the named workflow left there
 * are settled, every one answered or withdrawn. The receipts built here are written by the
 * write that settles the set, so a start exists exactly when the settlement does, and then
 * go through the one start path a run-ended binding's do: preparation, admission, capacity
 * and the item.
 *
 * The files are the ones run-ended bindings live in, read the same way (`readOnBindings`),
 * fresh at every close of an ask, so removing a file turns it off. A file that does not read
 * starts nothing and refuses no close; `trigger check` and attention report it.
 *
 * A binding with `option` starts only when every answered ask of the set chose that option
 * (`choseOption`), so the options of one ask can each lead to a different stage, or to none.
 *
 * A binding with `checkout: "asking-run"` starts its stage in the checkout the asking run
 * left. That checkout is read when the asking run completes (`createAsksCheckout`) and
 * recorded on its row, and the completion keeps the run's worktree. When the asks settle,
 * the start is refused if that worktree is gone; otherwise preparation treats it as a
 * run-ended hand-off, which refuses a branch that moved off the recorded commit.
 */
import { existsSync } from 'node:fs';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import { runPackKey } from '@archon/workflows/run-pack';
import { chosenAskOption, type StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import {
  ASKS_SETTLED_SOURCE_ACTOR,
  readAsksCheckout,
  type AsksCheckout,
  type EndedCheckout,
  type ResourceStartBindingIntent,
  type SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import { readAsksResult } from '@archon/workflows/schemas/run-metadata';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { readsRunInput } from '@archon/workflows/schemas/binding-input-source';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import type { StartsOnSettle } from '../db/item-asks';
import {
  bindingProjectKey,
  bindingReceipt,
  mappedInputs,
  readAsksSettledBindings,
  rebuiltStart,
  type AsksSettledBinding,
  type MappedSources,
  type RebuiltStart,
  type RunEndedStartsDependencies,
} from './run-ended';
import { recordedRunInputs, type RebuildReads } from './rebuild-reads';
import type { RunInputs } from './declared-inputs';
import { followsWorkflow, mayBindEnd } from './trigger-files';
import type { ItemAnswerRows } from '@archon/workflows/item-answers';
import { itemAnswers, readItemAnswerRows, settledAnswer } from './item-answers';

export interface AsksSettledStartsDependencies
  extends Omit<RunEndedStartsDependencies, 'endedCheckout' | 'readItemAnswers'> {
  getItemAsk: (id: string) => Promise<StoredItemAsk | null>;
  /**
   * The asking run's inputs with the names its workflow declares (`recordedRunInputs`). Read
   * once per close, and only when a binding on its asks reads one of them.
   */
  runInputsOf: (runId: string) => Promise<RunInputs>;
}

/** Whether an asks-settled binding reads one of the asking run's own inputs. */
export function readsAskingInputs({ trigger }: AsksSettledBinding): boolean {
  return Object.values(trigger.inputs ?? {}).some(readsRunInput);
}

/** The row of the run that left the asks, as the settling transaction reads it; null when deleted. */
export interface AskingRunRow {
  metadata: Record<string, unknown>;
}

/**
 * Builds the receipts a settled set causes, inside the transaction that settles it: the
 * set's rows as they read after this close, the run that left them, and every ask and ruling
 * on the item, this close included. Synchronous, so nothing slow runs while the set is locked.
 * Throws when a binding could not be read, which rolls the close back.
 */
export type AsksSettledReceipts = (
  rows: readonly StoredItemAsk[],
  run: AskingRunRow | null,
  item: ItemAnswerRows
) => SourceReceiptAcceptance[];

/**
 * Before a close: what its settlement would hand on. Every close reads its bindings, not only
 * the one that looks last from outside, because a concurrent close can make this one the
 * last and only the transaction can tell. A project that does not resolve
 * refuses only a close that settles its set, naming why; any other close goes ahead. The
 * asking run's declared inputs are read here too, since the transaction reads no definition;
 * when they cannot be read, only the starts that read one of its inputs are refused.
 * A file that does not read starts nothing; one that may bind the asking workflow's set is
 * returned in `unread`, for the settling write to record on the asking run's stop.
 * Undefined when there is nothing to hand on.
 */
export function createAsksSettledStarts(
  dependencies: AsksSettledStartsDependencies
): (askId: string) => Promise<StartsOnSettle | undefined> {
  return async askId => {
    let receipts: AsksSettledReceipts | undefined;
    let read: string[];
    let unread: TriggerFileReport[];
    try {
      const ask = await dependencies.getItemAsk(askId);
      if (!ask) return undefined;
      const files = await readAsksSettledBindings(dependencies.triggersDirectory());
      read = files.bindings.map(binding => binding.file);
      unread = files.unread
        .filter(file => mayBindEnd(file, ask.workflowName))
        .map(({ file, reason, fix }) => ({ file, reason, fix }));
      // The ask names no pack; the settling transaction decides it on the run's row.
      const named = files.bindings.filter(candidate =>
        followsWorkflow(candidate, { workflowName: ask.workflowName, pack: undefined })
      );
      if (named.length > 0) {
        const item = await dependencies.getItem(ask.itemId);
        if (!item) throw new Error(`Ask '${askId}' names item '${ask.itemId}', which is missing`);
        const candidates = await inItemProject(named, item.projectKey, dependencies);
        if (candidates.length > 0)
          receipts = settledReceipts(
            candidates,
            item.key,
            dependencies.now?.() ?? new Date(),
            candidates.some(readsAskingInputs)
              ? await askingInputs(ask.runId, dependencies.runInputsOf)
              : undefined
          );
      }
    } catch (error) {
      return () => {
        throw error;
      };
    }
    if (receipts === undefined && read.length === 0 && unread.length === 0) return undefined;
    return (rows, run, item) => ({ receipts: receipts?.(rows, run, item) ?? [], read, unread });
  };
}

/** The asking run's inputs, or why they cannot be read: thrown, that would refuse the close. */
async function askingInputs(
  runId: string,
  runInputsOf: AsksSettledStartsDependencies['runInputsOf']
): Promise<RunInputs> {
  try {
    return await runInputsOf(runId);
  } catch (error) {
    return {
      unreadable: `the definitions run '${runId}' ran with cannot be read: ${(error as Error).message}`,
    };
  }
}

/** The bindings of `candidates` that launch in `projectKey`; one in another project is not about its item. */
export async function inItemProject(
  candidates: readonly AsksSettledBinding[],
  projectKey: string,
  dependencies: Pick<RunEndedStartsDependencies, 'projectKeyOf'>
): Promise<AsksSettledBinding[]> {
  const found: AsksSettledBinding[] = [];
  for (const candidate of candidates)
    if ((await bindingProjectKey(candidate, dependencies)) === projectKey) found.push(candidate);
  return found;
}

/**
 * The receipts `candidates` write for a settled set on the item `itemKey` names: the
 * evaluation behind a settlement, and behind a retry of an incomplete hand-off
 * (`retry-handoff.ts`) over the files that did not read when the run completed. `runInputs`
 * are the asking run's, given when a candidate reads one (`readsAskingInputs`).
 */
export function settledReceipts(
  candidates: readonly AsksSettledBinding[],
  itemKey: string,
  now: Date,
  runInputs: RunInputs | undefined
): AsksSettledReceipts {
  return (rows, run, item) => {
    const runId = rows[0]?.runId;
    if (runId === undefined) return [];
    const settledAs = settlement(rows);
    const from = settledSources(runId, rows, run, item, runInputs);
    return candidates
      .filter(candidate => bindsSettlement(candidate, rows, run))
      .map(candidate =>
        bindingReceipt(
          candidate,
          {
            deliveryId: runId,
            sourceActor: { source: ASKS_SETTLED_SOURCE_ACTOR, id: runId, display: settledAs },
            itemKey,
          },
          mappedInputs(candidate.trigger.inputs, from),
          candidate.trigger.checkout === undefined
            ? undefined
            : recordedCheckout(runId, run, candidate.trigger.workflowName),
          now
        )
      );
  };
}

/** How a settled set settled: answered when any ask of it was answered. */
function settlement(rows: readonly StoredItemAsk[]): 'answered' | 'withdrawn' {
  return rows.some(row => row.closed?.as === 'answered') ? 'answered' : 'withdrawn';
}

/**
 * Whether an asks-settled binding starts on this settled set: a run of its workflow left
 * it, and it settled as `settled` says, or with `option`, every answer chose that option.
 * The pack of a deleted run is not known, so only the name decides and no answer is lost.
 * The matcher's rule, which the rebuild of a waiting start applies again.
 */
function bindsSettlement(
  file: AsksSettledBinding,
  rows: readonly StoredItemAsk[],
  run: AskingRunRow | null
): boolean {
  const workflowName = rows[0]?.workflowName;
  if (workflowName === undefined) return false;
  const pack = run === null ? undefined : runPackKey(run);
  if (!followsWorkflow(file, { workflowName, pack })) return false;
  const { settled, option } = file.trigger;
  return option === undefined
    ? settled === 'any' || settled === settlement(rows)
    : choseOption(rows, option);
}

/** What an asks-settled binding maps from: the set, the item's answers, and the asking run while it exists. */
function settledSources(
  runId: string,
  rows: readonly StoredItemAsk[],
  run: AskingRunRow | null,
  item: ItemAnswerRows,
  runInputs: RunInputs | undefined
): MappedSources {
  const answers = rows.map(settledAnswer);
  const itemAnswersRead = itemAnswers(item);
  return run === null
    ? {
        gone: `run '${runId}', which left the asks, no longer exists`,
        answers,
        itemAnswers: itemAnswersRead,
      }
    : {
        ...(runInputs === undefined ? {} : { runInputs }),
        result: readAsksResult(run.metadata),
        answers,
        itemAnswers: itemAnswersRead,
      };
}

/**
 * A waiting asks-settled start rebuilt from `file` and the set its receipt records: the
 * asks the run left on the started item, which outlive the run, read in the file's
 * project. Refused when that item is not there or the file no longer starts on the set.
 */
export async function rebuildAsksSettledStart(
  file: AsksSettledBinding,
  receipt: Pick<StartReceiptInspection, 'sourceActor' | 'itemKey'>,
  stored: ResourceStartBindingIntent,
  reads: RebuildReads
): Promise<RebuiltStart> {
  const runId = receipt.sourceActor?.id ?? '';
  const project = await bindingProjectKey(file, reads);
  const found =
    project === null || receipt.itemKey === null
      ? null
      : await reads.store.getItemRuns(project, receipt.itemKey);
  const { rows, item } = found
    ? await readSettledSet(reads.store, found.item.id, runId)
    : { rows: [], item: { events: [], asks: [], rulings: [] } };
  const run = await reads.store.getWorkflowRun(runId);
  if (!bindsSettlement(file, rows, run))
    return {
      refused: {
        reason: 'launch_preparation_failed',
        detail: `${file.file} no longer starts on the asks run '${runId}' left on item '${receipt.itemKey}'`,
      },
    };
  const runInputs =
    run !== null && readsAskingInputs(file) ? await recordedRunInputs(run, reads) : undefined;
  const mapped = mappedInputs(
    file.trigger.inputs,
    settledSources(runId, rows, run, item, runInputs)
  );
  return rebuiltStart(file, receipt, mapped, stored, reads.now);
}

/**
 * The asks run `runId` left on item `itemId`, and the item's rows its answers are built
 * from (`readItemAnswerRows`). Throws when an ask of the set does not read: this binary
 * cannot read the set, so whatever reads it waits for one that can.
 */
export async function readSettledSet(
  store: RebuildReads['store'],
  itemId: string,
  runId: string
): Promise<{ rows: StoredItemAsk[]; item: ItemAnswerRows }> {
  const item = await readItemAnswerRows(store, itemId);
  const rows: StoredItemAsk[] = [];
  for (const row of item.asks) {
    if (row.runId !== runId) continue;
    if (isAttentionDegraded(row)) throw new Error(`An ask run '${runId}' left cannot be read`);
    rows.push(row);
  }
  return { rows, item };
}

/**
 * Whether a settled set chose `option`: at least one ask was answered, and every answered
 * ask chose that declared option id. Withdrawn asks are not counted; a mixed set, or an
 * answer that chose no offered option, did not choose it.
 */
function choseOption(rows: readonly StoredItemAsk[], option: string): boolean {
  const chosen = rows.flatMap(({ ask, closed }) =>
    closed?.as === 'answered' ? [chosenAskOption(ask, closed.answer)?.id] : []
  );
  return chosen.length > 0 && chosen.every(id => id === option);
}

/**
 * The checkout the run that left the asks or the met wait (`left`) recorded when it
 * completed, or why a start cannot take one.
 */
export function recordedCheckout(
  runId: string,
  run: AskingRunRow | null,
  workflowName: string,
  left: 'asks' | 'wait' = 'asks'
): EndedCheckout {
  const again = `run '${workflowName}' again on the item`;
  if (run === null)
    return { refused: `run '${runId}', which left the ${left}, no longer exists; ${again}` };
  const recorded = readAsksCheckout({ id: runId, metadata: run.metadata });
  if (recorded === undefined)
    return {
      refused:
        left === 'asks'
          ? `run '${runId}' recorded no checkout when it ended (the binding's checkout was added after it ended, or an older Archon ran it); ${again}`
          : `run '${runId}' recorded no checkout when it ended (its pack declares no wake binding with checkout: waiting-run for '${workflowName}', the binding was added after it ended, or an older Archon ran it); ${again}`,
    };
  if (!('handoff' in recorded)) return recorded;
  // Branch recreation would hand on a checkout the run no longer has, so a removed
  // worktree refuses here, where the reason lands on the receipt. Execution checks an
  // asks-settled start again (`assertAskingWorktree`), for a start that runs later.
  const gone = askingWorktreeGone(runId, recorded);
  return gone === undefined ? { handoff: recorded.handoff } : { refused: `${gone}; ${again}` };
}

/** Why a recorded asks hand-off's worktree can no longer be handed over, or undefined. */
export function askingWorktreeGone(
  runId: string,
  recorded: Extract<AsksCheckout, { handoff: unknown }>
): string | undefined {
  return existsSync(recorded.worktree)
    ? undefined
    : `the worktree at '${recorded.worktree}' that holds the checkout run '${runId}' left is gone, so it cannot be handed over`;
}

/**
 * At the completion of a run on an item that leaves asks or waits: the checkout it left,
 * recorded for the start that follows. For asks, only when an asks-settled binding with
 * `checkout` matches it (its workflow, in the item's project), else undefined. For waits
 * (`waits`), whenever the caller says a wake binding its pack declares takes the checkout:
 * that binding is source plugin config, which this path does not read. Read once however
 * many bindings match.
 */
export function createAsksCheckout(
  dependencies: Omit<RunEndedStartsDependencies, 'now' | 'readItemAnswers'> & {
    getRun: (id: string) => Promise<WorkflowRun | null>;
  }
): (run: WorkflowRun, left: { waits: boolean }) => Promise<AsksCheckout | undefined> {
  return async (run, { waits }) => {
    if (!run.item_id) return undefined;
    const recorded = (): Promise<AsksCheckout> =>
      askingCheckoutNow(run, dependencies.endedCheckout, dependencies.getRun);
    if (waits) return recorded();
    const ran = { workflowName: run.workflow_name, pack: runPackKey(run) };
    const candidates = (
      await readAsksSettledBindings(dependencies.triggersDirectory())
    ).bindings.filter(
      candidate => followsWorkflow(candidate, ran) && candidate.trigger.checkout !== undefined
    );
    if (candidates.length === 0) return undefined;
    const item = await dependencies.getItem(run.item_id);
    if (!item) throw new Error(`Run '${run.id}' names item '${run.item_id}', which is missing`);
    for (const candidate of candidates)
      if ((await bindingProjectKey(candidate, dependencies)) === item.projectKey) return recorded();
    return undefined;
  };
}

/**
 * The checkout `run` leaves now, with the worktree that holds it, as its completion records
 * it on `asks_checkout`; a retry of a start it refused reads it again (`retry-start.ts`).
 */
export async function askingCheckoutNow(
  run: WorkflowRun,
  endedCheckout: (run: WorkflowRun) => Promise<EndedCheckout>,
  getRun: (id: string) => Promise<WorkflowRun | null>
): Promise<AsksCheckout> {
  return withWorktree(run, await endedCheckout(run), getRun);
}

/**
 * The hand-off with the worktree that holds it, so settling and execution can tell whether
 * that checkout is still there: the run's own, or for a run that worked on a copy, the one
 * its source run left. A source whose worktree is unknown or already gone is refused now.
 */
async function withWorktree(
  run: WorkflowRun,
  checkout: EndedCheckout,
  getRun: (id: string) => Promise<WorkflowRun | null>
): Promise<AsksCheckout> {
  if (!('handoff' in checkout)) return checkout;
  const { handoff } = checkout;
  const holder = handoff.runId === run.id ? run : await getRun(handoff.runId);
  const worktree = holder?.working_path;
  if (!worktree)
    return {
      refused: `run '${handoff.runId}', whose checkout run '${run.id}' worked on, has no recorded worktree`,
    };
  const recorded = { handoff, worktree };
  const gone = askingWorktreeGone(run.id, recorded);
  return gone === undefined ? recorded : { refused: gone };
}
