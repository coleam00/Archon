/**
 * Which run or start an id names (`readNamedRun`, `startNamed`) and where a start stands
 * (`startStateOf`): the one place that decides each, for the follow of `archon workflow run`, the
 * by-id reads, the run verbs (`resolveRunTarget`), `archon start` and what `trigger fire` answers
 * (`currentStart`).
 *
 * Its receipt's binding says where it stands, not its request: an operator's withdrawal leaves a
 * request `withdrawn`, and so does a drain that sends a queued start back to preparation
 * (`returnQueuedStartToPreparation`), whose start goes on.
 */
import { bindingRefusalText, refusalFixLines } from '@archon/workflows/attention-text';
import { replacedStartText } from '@archon/workflows/start-commands';
import type {
  ResourceStartRequestInspection,
  StartBindingInspection,
  StartReceiptInspection,
} from '@archon/workflows/resource-start-store';
import { type BindingRefusal, withoutSourceText } from '@archon/workflows/schemas/binding-refusal';
import type { ItemStart } from '@archon/workflows/schemas/item-role';
import type { PreparationRetry } from '@archon/workflows/schemas/preparation-retry';
import {
  OWED_START_BINDING_STATUSES,
  readResourceStartOrigin,
  RESTART_BINDING_ID,
  type ResourceStartRunMetadata,
} from '@archon/workflows/schemas/resource-start';
import { CONTINUATION_MODES, readContinuationMode } from '@archon/workflows/schemas/run-metadata';
import { readCancelledByNode } from '@archon/workflows/schemas/run-terminal-reason';
import { pendingScheduledResume } from '@archon/workflows/schemas/run-wait';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { isPreparationStageFailure } from './preparation-refusal';
import { isFullRunId } from './run-id';

/** Why a written start was refused: its recorded refusal, in words and as data. */
export interface RefusedStart {
  reason: string;
  refusal?: BindingRefusal;
}

export type StartState =
  /**
   * A drain of its host still has to prepare it; `preparing` when a process does so now.
   * `problem` is the fault that stopped its last try, null when none did. `retry` is set when that
   * try is repeated by itself: no drain prepares the start before its time.
   */
  | ({
      status: 'pending';
      preparing: boolean;
      problem: string | null;
      retry: PreparationRetry | null;
    } & ResourceStartRunMetadata)
  | { status: 'queued'; requestId: string }
  | { status: 'admitted'; runId: string }
  | { status: 'withdrawn' }
  | { status: 'skipped' }
  | { status: 'refused'; refused: RefusedStart }
  /** It was refused, and later work ended it: run or start `by`. */
  | { status: 'replaced'; by: string }
  | { status: 'unmatched'; reason: string | null }
  /** Its record is damaged or gone, so nothing runs it and where it stood is not known. */
  | { status: 'unreadable'; error: string };

/**
 * Why `rejected`, or the hand-off of `receipt` when no binding was, was refused. A source's
 * rejection of its event reads by its fault: its own words may quote the event
 * (`withoutSourceText`).
 */
export function refusedStart(
  receipt: Pick<StartReceiptInspection, 'reason'>,
  rejected: Pick<StartBindingInspection, 'refusal' | 'error'> | undefined
): RefusedStart {
  const { refusal: recorded, error = null } = rejected ?? {};
  const refusal = recorded && withoutSourceText(recorded);
  // What failed, for a hand-off an older binary refused: its typed refusal did not record it. A
  // refusal that does (`problem`, or its `binding`'s reason) says it already, and one in
  // preparation stores only its stage here.
  const said = refusal?.problem ?? refusal?.binding ?? refusal?.fault;
  const detail =
    error === null || said !== undefined || isPreparationStageFailure(error) ? undefined : error;
  if (refusal === undefined)
    return { reason: detail ?? receipt.reason ?? 'no reason was recorded' };
  const text = bindingRefusalText(refusal);
  const reason = [
    detail === undefined ? text : `${text} (${detail})`,
    ...refusalFixLines(refusal),
  ].join('; ');
  return { reason, refusal };
}

/** Where the start binding `bindingId` of `receipt` made stands; a null receipt is gone. */
export function startStateOf(
  receipt: StartReceiptInspection | null,
  bindingId: string
): StartState {
  if (receipt === null) return { status: 'unreadable', error: 'the receipt is gone' };
  const damaged = receipt.damagedBindings.find(binding => binding.bindingId === bindingId);
  if (damaged) return { status: 'unreadable', error: damaged.error };
  const binding = receipt.bindings.find(candidate => candidate.bindingId === bindingId);
  if (!binding)
    return { status: 'unreadable', error: `receipt ${receipt.id} has no binding ${bindingId}` };
  const { status, disposition } = binding;
  if (OWED_START_BINDING_STATUSES.includes(status))
    return {
      status: 'pending',
      receiptId: receipt.id,
      bindingId,
      preparing: status === 'preparing',
      problem: binding.error,
      retry: binding.retry,
    };
  if (binding.replaced) return { status: 'replaced', by: binding.replaced.by };
  if (binding.withdrawn) return { status: 'withdrawn' };
  if (status === 'rejected') return { status: 'refused', refused: refusedStart(receipt, binding) };
  if (status === 'unmatched')
    return { status: 'unmatched', reason: binding.error ?? receipt.reason };
  switch (disposition?.status) {
    case 'admitted':
      return { status: 'admitted', runId: disposition.runId };
    case 'queued':
      return { status: 'queued', requestId: disposition.requestId };
    case 'skipped':
      return { status: 'skipped' };
    case undefined:
      return {
        status: 'unreadable',
        error: 'it was prepared, but its start request does not read',
      };
  }
}

/**
 * Whether an ended run left its start's work undone, so nothing does it until someone starts it
 * again. A run its own `cancel:` node ended stopped on purpose, and one that failed on a usage
 * limit resumes by itself.
 */
export function isDeadRun(run: Pick<WorkflowRun, 'status' | 'metadata'>): boolean {
  if (run.status === 'cancelled') return readCancelledByNode(run.metadata) === undefined;
  return run.status === 'failed' && pendingScheduledResume(run) === undefined;
}

/** Where a start stands after every retry and restart of it: see `currentStart`. */
export interface CurrentStart extends ResourceStartRunMetadata {
  /** The receipt `receiptId` names; null when it is gone. */
  receipt: StartReceiptInspection | null;
  state: StartState;
  /** The run of an `admitted` start; null for any other, and once the run was deleted. */
  run: WorkflowRun | null;
}

type CurrentStartStore = Pick<
  IWorkflowStore,
  'getStartReceipt' | 'getWorkflowRun' | 'openRestarts' | 'findAdoptingRuns'
>;

/**
 * Where the start binding `bindingId` of `receiptId` made stands now. A refusal that was retried
 * goes on as its retry, and a dead run (`isDeadRun`) as the start that replaced it, so this
 * answers for the newest of them. A refused restart replaced nothing: the start stays at its
 * dead run.
 */
export async function currentStart(
  store: CurrentStartStore,
  receiptId: string,
  bindingId: string
): Promise<CurrentStart> {
  let at: ResourceStartRunMetadata = { receiptId, bindingId };
  for (;;) {
    const receipt = await store.getStartReceipt(at.receiptId);
    const state = startStateOf(receipt, at.bindingId);
    const run = state.status === 'admitted' ? await store.getWorkflowRun(state.runId) : null;
    const next =
      state.status === 'refused' ? retryOf(receipt, at) : await replacementOf(store, run);
    if (next === undefined) return { ...at, receipt, state, run };
    at = next;
  }
}

/** The retry that took the refused start `at` on, or undefined. */
function retryOf(
  receipt: StartReceiptInspection | null,
  { bindingId }: ResourceStartRunMetadata
): ResourceStartRunMetadata | undefined {
  const retry = receipt?.bindings.find(binding => binding.bindingId === bindingId)?.retriedBy;
  return retry ? { receiptId: retry, bindingId } : undefined;
}

/**
 * The start that replaced dead run `run`: its open restart, or the newest run that superseded it.
 * A run that adopted it is another stage on its checkout, not this start again.
 */
async function replacementOf(
  store: CurrentStartStore,
  run: WorkflowRun | null
): Promise<ResourceStartRunMetadata | undefined> {
  if (run === null || !isDeadRun(run)) return undefined;
  const open = (await store.openRestarts([run.id])).get(run.id);
  if (open) return { receiptId: open.receiptId, bindingId: RESTART_BINDING_ID };
  for (const { metadata } of await store.findAdoptingRuns(run.id)) {
    const origin = readResourceStartOrigin(metadata);
    if (origin && readContinuationMode(metadata) === CONTINUATION_MODES.supersede) return origin;
  }
  return undefined;
}

/** The receipt and binding that made a start; both null for one no receipt made. */
export type StartOrigin = ResourceStartRunMetadata | { receiptId: null; bindingId: null };

/**
 * A start, and where it stands now (`startNamed`, `startMadeBy`). `startId` is null only for one
 * an older binary recorded without an id, which no id names.
 */
export type NamedStart<Id extends string | null = string> = {
  /** The id it is printed by (`startIdOf`). */
  startId: Id;
  start: StartState;
  /** Null when its record does not read. */
  workflow: string | null;
  hostId: string | null;
  /** The project recorded with it, else the one it was prepared in; null while neither is known. */
  codebaseId: string | null;
  /** Its current request; null until it is prepared. */
  request: ResourceStartRequestInspection | null;
} & StartOrigin;

type StartRecordReads = Pick<IWorkflowStore, 'getStartReceipt' | 'getResourceStartRequest'>;
type StartReads = StartRecordReads & Pick<IWorkflowStore, 'findStart'>;

/**
 * The start `id` names, or null: the one lookup of a start by id. A start keeps its id until its
 * run ends, so look the run up first: this parses the start's stored launch, and a run whose old
 * launch no longer reads must still be found. Only a full id is looked up, never a prefix. A start
 * of a receipt stands where its binding says (`startStateOf`); a request no receipt made has only
 * its own status.
 */
export async function startNamed(store: StartReads, id: string): Promise<NamedStart | null> {
  if (!isFullRunId(id)) return null;
  const origin = await store.findStart(id);
  return origin === null
    ? requestedStart(await store.getResourceStartRequest(id))
    : startMadeBy(store, origin, id);
}

/** The start the binding `origin` names made, and where it stands now; `id` when it records none. */
export async function startMadeBy<Id extends string | null>(
  store: StartRecordReads,
  { receiptId, bindingId }: ResourceStartRunMetadata,
  id: Id
): Promise<NamedStart<string | Id>> {
  const receipt = await store.getStartReceipt(receiptId);
  const isIt = (binding: { bindingId: string }): boolean => binding.bindingId === bindingId;
  const binding = receipt?.bindings.find(isIt);
  const request =
    binding?.requestId == null ? null : await store.getResourceStartRequest(binding.requestId);
  return {
    receiptId,
    bindingId,
    startId: (binding ?? receipt?.damagedBindings.find(isIt))?.startId ?? id,
    start: startStateOf(receipt, bindingId),
    workflow: binding?.intent?.launch.workflowName ?? null,
    hostId: binding?.hostId ?? null,
    codebaseId: binding?.codebaseId ?? request?.launch.run.codebase_id ?? null,
    request,
  };
}

/** The states a start ends in without a run. */
type EndedStart = Exclude<StartState, { status: 'pending' | 'queued' | 'admitted' }>;

/** A start that waits to be prepared; `startId` is null for one an older binary recorded. */
export type UnpreparedStart<Id extends string | null = string | null> = Pick<
  NamedStart<Id>,
  'startId' | 'workflow' | 'hostId' | 'codebaseId'
> & {
  start: Extract<StartState, { status: 'pending' }>;
};

/**
 * A start that waits, queued or to be prepared, one no id names included unless `Id` is `string`.
 * `codebaseId` is its project.
 */
export type StartInWait<Id extends string | null = string | null> =
  | { kind: 'queued'; request: ResourceStartRequestInspection; codebaseId: string | null }
  | ({ kind: 'pending' } & UnpreparedStart<Id>);

/** `named` as a start that waits; null when it does not wait, or its queued request is gone. */
export function startInWait<Id extends string | null>(
  named: NamedStart<Id>
): StartInWait<Id> | null {
  const { start, request, codebaseId } = named;
  if (start.status === 'pending') return { kind: 'pending', ...named, start };
  return start.status === 'queued' && request !== null
    ? { kind: 'queued', request, codebaseId }
    : null;
}

/**
 * What a full id names: a run, a start that still waits, or no run, with how the start that had
 * the id ended. `codebaseId` is the start's project.
 */
export type NamedRun =
  | { kind: 'run'; run: WorkflowRun }
  | StartInWait<string>
  | {
      kind: 'missing';
      start?: { state: EndedStart; receiptId: string | null };
      codebaseId?: string | null;
    };

/** What `readNamedRun` reads. */
export type NamedRunReads = StartReads & Pick<IWorkflowStore, 'getWorkflowRun'>;

/** The run or start `id` names: the one place that decides it for every read of a run by its id. */
export async function readNamedRun(store: NamedRunReads, id: string): Promise<NamedRun> {
  const run = await store.getWorkflowRun(id);
  if (run) return { kind: 'run', run };
  const named = await startNamed(store, id);
  if (named === null) return { kind: 'missing' };
  const { receiptId, start, codebaseId } = named;
  switch (start.status) {
    case 'pending':
    case 'queued':
      // Null only when it left the queue between the reads, which the next read tells.
      return startInWait(named) ?? readNamedRun(store, id);
    case 'admitted': {
      // Admitted between the two reads, or run by an older binary under an id of its own.
      const admitted = await store.getWorkflowRun(start.runId);
      return admitted ? { kind: 'run', run: admitted } : { kind: 'missing', codebaseId };
    }
    default:
      return { kind: 'missing', start: { state: start, receiptId }, codebaseId };
  }
}

/** How a start that has no run ended, as every surface that finds one says it. */
export function endedStartText(state: EndedStart): string {
  switch (state.status) {
    case 'withdrawn':
      return 'The start was withdrawn before it ran.';
    case 'replaced':
      return `The start ${replacedStartText(state.by)}.`;
    case 'skipped':
      return 'The start was skipped, so it will not run.';
    case 'refused':
      return `The start was refused: ${state.refused.reason}`;
    case 'unmatched':
      return `The start matched nothing to run: ${state.reason ?? 'no reason was recorded'}`;
    case 'unreadable':
      return `The start does not read: ${state.error}`;
  }
}

/** The `start` a refusal of an id with no run gains when a start had the id. */
export const missingStartField = ({
  start,
}: Pick<Extract<NamedRun, { kind: 'missing' }>, 'start'>) =>
  start === undefined ? {} : { start: { status: start.state.status, receiptId: start.receiptId } };

/** A start as an operator names it, `bindingId` undefined while its receipt may have made several. */
export interface StartTarget {
  startId: string | null;
  receiptId: string;
  bindingId?: string;
}

/** The binding named beside a start's id is not the one that made it. */
export interface NotItsBinding {
  code: 'input_invalid';
  message: string;
}

/**
 * The start `id` and `bindingId` name: `id` is a start's, or a receipt's, whose starts are told
 * apart by `bindingId`, as one an older binary recorded without an id is. A start's id needs no
 * binding, and another start's is refused rather than read as either. Whether a receipt exists,
 * and which of its starts a command can act on, is that command's to say.
 */
export async function startTarget(
  store: Pick<IWorkflowStore, 'findStart'>,
  id: string,
  bindingId?: string
): Promise<StartTarget | NotItsBinding> {
  const named = await store.findStart(id);
  if (named === null)
    return { startId: null, receiptId: id, ...(bindingId === undefined ? {} : { bindingId }) };
  if (bindingId !== undefined && bindingId !== named.bindingId)
    return {
      code: 'input_invalid',
      message: `Start ${id} was made by binding ${named.bindingId}, not ${bindingId}, so nothing was done. A start's id needs no binding; name one only with a receipt.`,
    };
  return { startId: id, ...named };
}

/** The start of a request no receipt made, by its own status. */
export function requestedStart(request: ResourceStartRequestInspection | null): NamedStart | null {
  if (request === null) return null;
  const { id, status, hostId, launch } = request;
  return {
    receiptId: null,
    bindingId: null,
    startId: id,
    start:
      status === 'queued'
        ? { status, requestId: id }
        : status === 'admitted'
          ? { status, runId: id }
          : { status },
    workflow: launch.run.workflow_name,
    hostId,
    codebaseId: launch.run.codebase_id,
    request,
  };
}

/** Where a start listed on an item stands now, whichever phase it was listed in. */
export async function startOfItemStart(
  store: StartReads,
  listed: ItemStart
): Promise<{ start: StartState } & StartOrigin> {
  if (listed.phase === 'unprepared') {
    const { receiptId, bindingId } = listed;
    const receipt = await store.getStartReceipt(receiptId);
    return { receiptId, bindingId, start: startStateOf(receipt, bindingId) };
  }
  const named = await startNamed(store, listed.requestId);
  if (named === null)
    return {
      receiptId: null,
      bindingId: null,
      start: { status: 'unreadable', error: 'its start request is gone' },
    };
  const { start, receiptId, bindingId } = named;
  return receiptId === null
    ? { start, receiptId, bindingId: null }
    : { start, receiptId, bindingId };
}
