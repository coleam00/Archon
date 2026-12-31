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
import { chosenAskOption, type StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import {
  ASKS_SETTLED_SOURCE_ACTOR,
  readAsksCheckout,
  type AsksCheckout,
  type AsksSettledTrigger,
  type EndedCheckout,
  type ResourceStartBindingIntent,
  type SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { stageAskOptions } from '@archon/workflows/schemas/ask-option';
import { readAsksResult } from '@archon/workflows/schemas/run-metadata';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { readsRunInput } from '@archon/workflows/schemas/binding-input-source';
import { declaredInputNames } from '@archon/workflows/workflow-inputs';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import type { StartsOnSettle } from '../db/item-asks';
import { type BindingCheck, missingCheckout } from './binding-acceptance';
import { discoverBindingWorkflows, type BindingDefinitionsDeps } from './definition-source';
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
import { undeclaredInputReads, type RunInputs } from './declared-inputs';
import { mayBindEnd } from './trigger-files';
import {
  selectStartedWorkflow,
  startedWorkflowInputProblems,
  type StartedWorkflow,
} from './binding-workflow';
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
export function readsAskingInputs({ asksSettled }: AsksSettledBinding): boolean {
  return Object.values(asksSettled.inputs ?? {}).some(readsRunInput);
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
      const named = files.bindings.filter(
        candidate => candidate.asksSettled.workflowName === ask.workflowName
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
      .filter(({ asksSettled }) => bindsSettlement(asksSettled, rows))
      .map(candidate =>
        bindingReceipt(
          candidate,
          {
            deliveryId: runId,
            sourceActor: { source: ASKS_SETTLED_SOURCE_ACTOR, id: runId, display: settledAs },
            itemKey,
          },
          mappedInputs(candidate.asksSettled.inputs, from),
          candidate.asksSettled.checkout === undefined
            ? undefined
            : recordedCheckout(runId, run, candidate.asksSettled.workflowName),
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
 * The matcher's rule, which the rebuild of a waiting start applies again.
 */
function bindsSettlement(
  { workflowName, settled, option }: AsksSettledTrigger,
  rows: readonly StoredItemAsk[]
): boolean {
  if (rows[0]?.workflowName !== workflowName) return false;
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
  if (!bindsSettlement(file.asksSettled, rows))
    return {
      refused: {
        reason: 'launch_preparation_failed',
        detail: `${file.file} no longer starts on the asks run '${runId}' left on item '${receipt.itemKey}'`,
      },
    };
  const run = await reads.store.getWorkflowRun(runId);
  const runInputs =
    run !== null && readsAskingInputs(file) ? await recordedRunInputs(run, reads) : undefined;
  const mapped = mappedInputs(
    file.asksSettled.inputs,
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
    const candidates = (
      await readAsksSettledBindings(dependencies.triggersDirectory())
    ).bindings.filter(
      candidate =>
        candidate.asksSettled.workflowName === run.workflow_name &&
        candidate.asksSettled.checkout !== undefined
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

/**
 * Every problem with an asks-settled binding, read against the workflows of the project it
 * launches in: the asking workflow exists, declares `returns.asks` and every input the
 * binding reads, and the started workflow exists and accepts its inputs as a start would:
 * `launch.inputs` and the mapped names, none undeclared and no required one missing. With
 * `checkout: "asking-run"`, neither workflow may be pinned in place.
 */
export async function asksSettledBindingCheck(
  file: AsksSettledBinding,
  deps: BindingDefinitionsDeps
): Promise<BindingCheck> {
  const { binding, asksSettled } = file;
  const read = await discoverBindingWorkflows(file, deps);
  if ('refused' in read) return read.refused;
  const { discovered } = read;
  const workflows = discovered.workflows.map(found => found.workflow);
  const started = selectStartedWorkflow(binding.launch, discovered);
  return {
    problems: [
      ...askingWorkflowProblems(asksSettled, workflows),
      ...checkoutProblems(asksSettled, started, workflows),
      ...startedWorkflowInputProblems(started, binding.launch.inputs, {
        mapped: Object.keys(asksSettled.inputs ?? {}),
      }),
    ],
  };
}

/** With `checkout`, both runs need a worktree: one to leave it, one to take it. */
function checkoutProblems(
  asksSettled: AsksSettledTrigger,
  started: StartedWorkflow,
  workflows: readonly ResolvedWorkflow[]
): string[] {
  if (asksSettled.checkout === undefined) return [];
  const problems: string[] = [];
  // A folder project leaves no worktree either; that is known only when a start is
  // prepared, which refuses it then, naming it.
  const asking = workflows.find(workflow => workflow.name === asksSettled.workflowName);
  if (asking?.worktree?.enabled === false)
    problems.push(
      `workflow '${asking.name}' runs in place (worktree.enabled: false), so it leaves no checkout for checkout: asking-run`
    );
  const target = 'workflow' in started ? started.workflow : undefined;
  if (target?.worktree?.enabled === false)
    problems.push(
      `workflow '${target.name}' runs in place (worktree.enabled: false), so it cannot take the asking run's checkout`
    );
  return problems;
}

function askingWorkflowProblems(
  asksSettled: AsksSettledTrigger,
  workflows: readonly ResolvedWorkflow[]
): string[] {
  // Asks are opened under the run's own workflow name, so this matches it exactly.
  const asking = workflows.find(workflow => workflow.name === asksSettled.workflowName);
  if (!asking) return [`workflow '${asksSettled.workflowName}' is not in this project`];
  if (asking.result?.asks === undefined)
    return [`workflow '${asksSettled.workflowName}' declares no returns.asks`];
  return [
    ...undeclaredOptionProblems(asksSettled, asking),
    ...undeclaredInputReads(
      asksSettled.inputs,
      asksSettled.workflowName,
      declaredInputNames(asking)
    ),
  ];
}

/**
 * A binding's `option` that no ask of the asking workflow can offer, when the workflow
 * declares its options: no answer would ever choose it, so the binding never starts.
 * Without declared options, each ask carries the options its run wrote, so there is nothing
 * to check against.
 */
function undeclaredOptionProblems(
  asksSettled: AsksSettledTrigger,
  asking: ResolvedWorkflow
): string[] {
  const option = asksSettled.option;
  const offered = stageAskOptions(asking.result)?.map(({ id }) => id);
  if (option === undefined || offered === undefined || offered.includes(option)) return [];
  return [
    `option '${option}' is not one the asks of workflow '${asking.name}' offer (offered: ${offered.join(', ')}), so no answer starts this binding`,
  ];
}

/**
 * What `trigger check` prints for asks-settled bindings, one check per binding in
 * input order: the binding check, a missing `launch.cwd`, two files
 * that start the same stage for the same settlement, and two files that would both start
 * when one option is chosen (`optionOverlaps`). A binding that starts the workflow
 * whose asks settled is the intended use (the work runs again with the answers), so it is
 * not reported; the loop ends when a run leaves no asks.
 */
export async function asksSettledTriggerCheck(
  bindings: readonly AsksSettledBinding[],
  deps: BindingDefinitionsDeps & Pick<RunEndedStartsDependencies, 'projectKeyOf'>
): Promise<BindingCheck[]> {
  const checks: BindingCheck[] = [];
  const stages: string[][] = [];
  const projects: (string | null)[] = [];
  for (const candidate of bindings) {
    const { binding } = candidate;
    const missing = await missingCheckout(candidate, deps.isKnownUser);
    if (missing !== null) {
      checks.push(missing);
      stages.push([]);
      projects.push(null);
      continue;
    }
    const project = (await bindingProjectKey(candidate, deps)) ?? binding.launch.cwd;
    stages.push(stageKeys(candidate, project));
    projects.push(project);
    checks.push(await asksSettledBindingCheck(candidate, deps));
  }
  for (const [index, others] of sharingFiles(bindings, stages).entries())
    if (others.length > 0)
      checks[index].problems.push(
        `binds the same settlement to the same stage as ${others.join(', ')}: the stage starts once per file on the item`
      );
  for (const [index, overlaps] of optionOverlaps(bindings, projects).entries())
    checks[index].problems.push(...overlaps);
  return checks;
}

/**
 * For each binding, the other files in its project on the same asking workflow that would
 * also start when an option it starts on is chosen, whatever stage each starts: a file
 * naming the same option, or one naming none that takes answers beside one that names it.
 * Two files naming no option are left to `stageKeys`, since several stages may start on
 * one settlement on purpose. A binding whose project is null is not compared.
 */
export function optionOverlaps(
  bindings: readonly AsksSettledBinding[],
  projects: readonly (string | null)[]
): string[][] {
  const takesAnswers = ({ asksSettled }: AsksSettledBinding): boolean =>
    asksSettled.settled !== 'withdrawn';
  return bindings.map((own, index) =>
    bindings.flatMap((other, at) => {
      if (at === index || projects[index] === null || projects[index] !== projects[at]) return [];
      if (own.asksSettled.workflowName !== other.asksSettled.workflowName) return [];
      const mine = own.asksSettled.option;
      const theirs = other.asksSettled.option;
      const option = mine ?? theirs;
      if (option === undefined || (mine !== undefined && theirs !== undefined && mine !== theirs))
        return [];
      if (!takesAnswers(own) || !takesAnswers(other)) return [];
      return [
        `starts when option '${option}' is chosen, as ${other.file} also does: both start on that answer`,
      ];
    })
  );
}

/**
 * The stages a binding names no option for, one per kind of settlement it matches (`any`
 * matches both). A binding with `option` is compared by `optionOverlaps` instead.
 */
function stageKeys({ binding, asksSettled }: AsksSettledBinding, project: string): string[] {
  if (asksSettled.option !== undefined) return [];
  const kinds = asksSettled.settled === 'any' ? ['answered', 'withdrawn'] : [asksSettled.settled];
  return kinds.map(kind =>
    JSON.stringify([project, asksSettled.workflowName, kind, binding.launch.workflowName])
  );
}

/** For each binding, the files of the others that start one of the same stages. */
function sharingFiles(
  bindings: readonly AsksSettledBinding[],
  stages: readonly string[][]
): string[][] {
  return stages.map((own, index) =>
    bindings
      .filter((_, other) => other !== index && stages[other].some(key => own.includes(key)))
      .map(other => other.file)
  );
}
