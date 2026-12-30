/**
 * A completed run's result as another run reads it: the `returns:` value its terminal
 * record holds, read from the database only, so it reads the same on every host. The
 * spill file of a text result past the output cap is never read.
 */
import { z } from 'zod';
import { createLogger } from '@archon/paths';
import type { IWorkflowPlatform, WorkflowDeps } from './deps';
import { jsonValueSchema, type JsonValue } from './output-ref';
import { safeSendMessage, sendCriticalMessage } from './platform-messages';
import type { RunPhase } from './executor-shared';
import type { ExecutionContext } from '@archon/provider-contract';
import { readCheckoutMark } from './checkout-mark';
import { sampleCheckout, type CheckoutSample } from './checkout-observation';
import type { ResolvedWorkflow, WorkflowInputSpec, WorkflowRun } from './schemas';
import type { ResultCommit, TerminalRecord } from './schemas/terminal-record';
import { readSubrunMetadata, runInputsMetadata, SUBRUN_METADATA_KEYS } from './schemas';
import { splitAttentionRead } from './schemas/attention-degraded';
import { chosenAskOption, type ItemAskClosure, type StoredItemAsk } from './schemas/item-ask';
import { NODE_STATE_EVENT_TYPES, type IWorkflowStore } from './store';
import type { WorkflowEventRow } from './schemas/workflow-event';
import { getTerminalRecord, recordedReturn, type TerminalRecordEvent } from './terminal-record';
import { requireTerminalStatusWrite } from './terminal-status-write';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.run-result');
  return cachedLog;
}

/** A run's result as a reader reads it: the value its `returns:` node gave, or why it has none. */
export const runResultReadSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('result'), value: jsonValueSchema }),
  z.object({ kind: z.literal('none'), reason: z.string() }),
]);
export type RunResultRead = z.infer<typeof runResultReadSchema>;

/**
 * The result `run` completed with. A run that did not complete has none, even when its
 * `returns:` node finished first. Throws when the terminal record does not parse: an
 * unreadable record is not "no result".
 */
export function readCompletedRunResult(
  run: Pick<WorkflowRun, 'status'>,
  events: readonly TerminalRecordEvent[]
): RunResultRead {
  if (run.status !== 'completed') return { kind: 'none', reason: `it is ${run.status}` };
  const record = getTerminalRecord(run.status, events);
  if (record === null) return { kind: 'none', reason: 'it has no terminal record' };
  return resultOfReturns(record.returns);
}

/** A recorded return as a reader that needs a value reads it (see `recordedReturn`). */
function resultOfReturns(returns: TerminalRecord['returns']): RunResultRead {
  switch (returns.availability) {
    case 'available':
      return { kind: 'result', value: jsonValueSchema.parse(returns.value) };
    case 'truncated':
      return {
        kind: 'none',
        reason: `its returns node '${returns.node_id}' output text past the output cap; declare output_format on it to make its result readable`,
      };
    case 'unavailable':
      return { kind: 'none', reason: `its result is unavailable (${returns.reason})` };
  }
}

/**
 * The result a completing run's terminal record will hold, read by the same rule from the
 * same node events, which are all written before the run completes: a binding reads none
 * where the record reports none.
 */
export async function readCompletingResult(
  store: Pick<IWorkflowStore, 'listEventsForRuns'>,
  run: Pick<WorkflowRun, 'id' | 'metadata'>,
  returnsNode: string | undefined
): Promise<JsonValue | undefined> {
  if (returnsNode === undefined) return undefined;
  const events =
    (await store.listEventsForRuns([run.id], NODE_STATE_EVENT_TYPES, { strict: true })).get(
      run.id
    ) ?? [];
  const read = resultOfReturns(recordedReturn(run, events, returnsNode));
  return read.kind === 'result' ? read.value : undefined;
}

/**
 * Where a result holds by one checkout sample: at the commit only when the checkout is a
 * clean git checkout. A validation that passed with an uncommitted or untracked file present
 * did not pass at the commit.
 */
export function resultCommitFromSample(sample: CheckoutSample): ResultCommit {
  const { observation } = sample;
  switch (observation.kind) {
    case 'not_git':
    case 'unavailable':
      return { held: false, reason: observation.kind };
    case 'git':
      if (observation.commit === null) return { held: false, reason: 'unborn' };
      if (!('worktree' in sample) || sample.worktree.status !== 'clean')
        return { held: false, reason: 'dirty' };
      return { held: true, commit: observation.commit };
  }
}

/**
 * The top-level `returns:` node, and what was observed when it completed: the checkout and
 * its mark, or that it ran beside other nodes, so the checkout it ended on may not be its
 * own. `startMark` is the checkout's mark when a run that skips the checkout rule began its
 * first pass: unset for a run that takes the lock, and on a resume, whose earlier pass
 * judged in a window no mark covers.
 */
export interface ReturnsCheckout {
  nodeId: string;
  startMark?: string | null;
  observed?: { sample: CheckoutSample; mark: string | null } | { concurrent: true };
}

/**
 * Sample the checkout the moment the top-level `returns:` node completes: the checkout its
 * result was given at. A node of a loop body or fan-out instance (a non-empty step prefix)
 * is never the run's `returns:` node, and a node replayed from an earlier pass is never
 * sampled: its checkout then is not observed. When another node of its concurrent phase
 * `mayRun` (it was dispatched, or its admission has not yet settled), it is not sampled
 * either: that sibling may have moved the checkout while it judged, and the engine cannot
 * tell that commit from one the node made itself.
 */
export async function observeReturnsCheckout(
  ctx: {
    returnsCheckout?: ReturnsCheckout;
    stepNamePrefix: string;
    cwd: string;
    execContext: ExecutionContext;
  },
  nodeId: string,
  output: { state: string },
  mayRun: ReadonlySet<string> | undefined
): Promise<void> {
  const held = ctx.returnsCheckout;
  if (held?.nodeId !== nodeId || ctx.stepNamePrefix !== '' || output.state !== 'completed') return;
  held.observed = [...(mayRun ?? [])].some(id => id !== nodeId)
    ? { concurrent: true }
    : await observeReturns(ctx.cwd, ctx.execContext);
}

/**
 * The mark is read before the sample here and after it at completion, so the two marks
 * bracket both samples: a move between this sample and its mark cannot hide inside the
 * window the marks compare.
 */
async function observeReturns(
  cwd: string,
  execContext: ExecutionContext
): Promise<{ sample: CheckoutSample; mark: string | null }> {
  const mark = await readCheckoutMark(cwd, execContext);
  return { sample: await sampleCheckout(cwd, execContext), mark };
}

/** The completion observation: sample, then mark, closing the window `observeReturns` opened. */
async function observeCheckout(
  cwd: string,
  execContext: ExecutionContext
): Promise<{ sample: CheckoutSample; mark: string | null }> {
  return {
    sample: await sampleCheckout(cwd, execContext),
    mark: await readCheckoutMark(cwd, execContext),
  };
}

/**
 * The commit a completing run's result holds at: the clean checkout its `returns:` node
 * completed on, only when nothing moved HEAD from then until the run completed. A node that
 * commits after the `returns:` node moves the checkout off the commit the result was given
 * at, so the result holds at no commit rather than at one it never judged. A run that skips
 * the checkout rule must also show HEAD never moved since its first pass began: another run may
 * move its checkout to another commit and back while it judges (#5769). `sampleCheckout`
 * never throws; a checkout it cannot read holds at no commit. `endCommit` is the clean commit
 * the checkout ended on whatever the result holds at, or null: an item run's change size is
 * measured there, so a run with no `returns:` node still has one.
 */
export async function sampleResultCommit(
  run: {
    cwd: string;
    execContext: ExecutionContext;
    returnsCheckout?: ReturnsCheckout;
    workflow: Pick<ResolvedWorkflow, 'mutates_checkout'>;
    workflowRun: Pick<WorkflowRun, 'checkout_baseline'>;
  },
  workflowRunId: string
): Promise<{ resultCommit: ResultCommit; endCommit: string | null }> {
  const end = await observeCheckout(run.cwd, run.execContext);
  const ended = resultCommitFromSample(end.sample);
  const given = heldThroughCompletion(run.returnsCheckout?.observed, end);
  const resultCommit =
    run.workflow.mutates_checkout === false
      ? heldSinceStart(given, run.workflowRun, run.returnsCheckout?.startMark, end.mark)
      : given;
  if (!resultCommit.held)
    getLog().info(
      { workflowRunId, reason: resultCommit.reason },
      'workflow.result_holds_at_no_commit'
    );
  return { resultCommit, endCommit: ended.held ? ended.commit : null };
}

/**
 * A run that declares `mutates_checkout: false` skips the checkout rule, so another run can
 * move its checkout while it judges. It never commits itself, so its result holds only at
 * the commit it started on, and only when HEAD never moved since its first pass began: a
 * move to another commit and back leaves the commit samples equal but changes the mark.
 */
function heldSinceStart(
  given: ResultCommit,
  run: Pick<WorkflowRun, 'checkout_baseline'>,
  startMark: string | null | undefined,
  endMark: string | null
): ResultCommit {
  if (!given.held) return given;
  const start = run.checkout_baseline;
  if (start?.kind !== 'git' || startMark == null || endMark === null)
    return { held: false, reason: 'unobserved' };
  return start.commit === given.commit && startMark === endMark
    ? given
    : { held: false, reason: 'moved' };
}

function heldThroughCompletion(
  atReturns: ReturnsCheckout['observed'],
  end: { sample: CheckoutSample; mark: string | null }
): ResultCommit {
  if (atReturns === undefined) return { held: false, reason: 'unobserved' };
  if ('concurrent' in atReturns) return { held: false, reason: 'concurrent' };
  const given = resultCommitFromSample(atReturns.sample);
  if (!given.held) return given;
  const ended = resultCommitFromSample(end.sample);
  if (!ended.held) return ended;
  if (atReturns.mark === null || end.mark === null) return { held: false, reason: 'unobserved' };
  return ended.commit === given.commit && atReturns.mark === end.mark
    ? given
    : { held: false, reason: 'moved' };
}

/** The commit a run's result holds at, or null: never any other commit in its place. */
export function resultCommitOf(
  record: Pick<TerminalRecord, 'result_commit'> | null
): string | null {
  const held = record?.result_commit;
  return held?.held ? held.commit : null;
}

/**
 * An input a fresh run fills from its item, by the key it declares: `result_of` reads one
 * run's result, at a commit when `at` is set; `history_of` reads every completed run of the
 * workflow since `reset_on` last completed.
 */
export type ItemInputSpec =
  | { kind: 'result'; workflow: string; at: WorkflowInputSpec['at'] }
  | { kind: 'history'; workflow: string; resetOn?: string };

/** What one input asks the item for: a result's `at` is set only for an `at: checkout` input. */
export type ItemInputRequest =
  | {
      kind: 'result';
      workflow: string;
      /** The commit to read at; null when the run's checkout is at no commit. */
      at?: { commit: string | null };
    }
  | Extract<ItemInputSpec, { kind: 'history' }>;

/** Which run, if any, a `result_of` input read, and what it read. */
export interface LatestResult {
  runId: string | null;
  result: RunResultRead;
  /**
   * For a read at a commit: the latest completed run of the workflow, whichever commit it
   * holds at, so a reader that got nothing can say where the latest result holds.
   */
  latest?: { runId: string; holdsAt: ResultCommit | undefined };
}

/** An ask a run left, as a `history_of` entry holds it. */
export type RunHistoryAsk = {
  /** The name its workflow gave the ask (`returns.names`); absent on an ask without one. */
  name?: string;
  question: string;
  recommendation: { option: string; why: string } | null;
  /**
   * Set only when the ask closed as answered. `option` is the option the answer chose, by
   * `chosenAskOption`, or null when it chose none of the ask's options.
   */
  answer: { option: string | null; text: string } | null;
  /** How the ask closed; null while it is open. */
  closed: ItemAskClosure | null;
};

/** One completed run in a `history_of` input's value. */
export type RunHistoryEntry = {
  run_id: string;
  /** When the run completed, as an ISO timestamp. */
  completed_at: string;
  /** The value a `result_of` input reading this run gets: its result, or null. */
  result: JsonValue;
  /** The asks the run left, in the order it wrote them. */
  asks: RunHistoryAsk[];
};

/** What a `history_of` input read: its runs, oldest first, and the reset run it counts from. */
export type RunHistory = {
  runs: RunHistoryEntry[];
  /** The last completed `reset_on` run on the item; null when there is none or no `reset_on`. */
  resetRunId: string | null;
};

export type ItemInputRead =
  | ({ kind: 'result' } & LatestResult)
  | ({ kind: 'history' } & RunHistory);

type ItemInputStore = Pick<IWorkflowStore, 'getItemRuns' | 'listEventsForRuns' | 'listItemAsks'>;

/**
 * Fill each request from the item's completed runs in the order they completed (see
 * `completedInOrder`). A plain result request reads the latest completed run of its
 * workflow. A result request at a commit reads the latest completed run whose result holds
 * at that commit, and never a run that holds elsewhere. A history request reads every
 * completed run of its workflow after the last completed run of its `resetOn` in that order.
 * No older run is read in place of the one chosen, and no history is read in part, so an item
 * run whose row does not read throws: it may be one of them, and an unreadable row names no
 * workflow to rule it out. An unreadable completion record of a run whose value is read
 * throws too, as does an unreadable ask row of a run a history reads. The order needs only
 * each completion event's place in the event sequence, so a damaged record of a run that is
 * only ordered (a superseded run, one before the window, the reset run) does not.
 */
export async function readItemInputs(
  store: ItemInputStore,
  item: { id: string; projectKey: string; key: string },
  requests: ReadonlyMap<string, ItemInputRequest>
): Promise<Map<string, ItemInputRead>> {
  const completed = await completedItemRuns(store, item, [...requests.values()]);
  const byWorkflow = groupBy(completed, run => run.workflow_name);
  const windows = new Map<string, { runs: WorkflowRun[]; reset: WorkflowRun | undefined }>();
  for (const [input, request] of requests)
    if (request.kind === 'history') windows.set(input, historyWindow(completed, request));
  const inWindows = [...windows.values()].flatMap(window => window.runs);
  // A plain request reads only the latest run; a request at a commit may read any of them.
  const read = [
    ...[...requests.values()].flatMap(request =>
      request.kind === 'result'
        ? (byWorkflow.get(request.workflow) ?? []).slice(request.at === undefined ? -1 : 0)
        : []
    ),
    ...inWindows,
  ];
  const events: ReadonlyMap<string, TerminalRecordEvent[]> =
    read.length === 0
      ? new Map()
      : await store.listEventsForRuns(
          [...new Set(read.map(run => run.id))],
          ['workflow_completed'],
          // A tolerant read turns a malformed record into an empty one, which reads as none.
          { strict: true }
        );
  const asks = inWindows.length === 0 ? new Map() : await asksByRun(store, item.id, inWindows);
  const results = new Map<string, ItemInputRead>();
  for (const [input, request] of requests) {
    const window = windows.get(input) ?? { runs: [], reset: undefined };
    results.set(
      input,
      request.kind === 'history'
        ? {
            kind: 'history',
            runs: window.runs.map(run => historyEntry(run, events, asks.get(run.id) ?? [])),
            resetRunId: window.reset?.id ?? null,
          }
        : { kind: 'result', ...resultRead(byWorkflow.get(request.workflow) ?? [], request, events) }
    );
  }
  return results;
}

/**
 * The item's completed runs of the workflows `requests` name, in completion order. Throws
 * when an item run does not read: it may be one of them.
 */
async function completedItemRuns(
  store: ItemInputStore,
  item: { projectKey: string; key: string },
  requests: readonly ItemInputRequest[]
): Promise<WorkflowRun[]> {
  const found = await store.getItemRuns(item.projectKey, item.key);
  if (found === null) throw new Error(`Item '${item.key}' was not found`);
  const { values: runs, degraded } = splitAttentionRead(found.runs);
  if (degraded.length > 0)
    throw new Error(
      `item runs ${degraded.map(report => report.runId).join(', ')} did not read, and any of them may be the latest`
    );
  const named = new Set(
    requests.flatMap(request =>
      request.kind === 'history' && request.resetOn !== undefined
        ? [request.workflow, request.resetOn]
        : [request.workflow]
    )
  );
  const candidates = runs.filter(
    run => run.status === 'completed' && run.completed_at !== null && named.has(run.workflow_name)
  );
  if (candidates.length === 0) return [];
  // Ordering reads only each event's `event_order`, which a tolerant read keeps when the
  // event's data does not parse.
  const placed = await store.listEventsForRuns(
    candidates.map(run => run.id),
    ['workflow_completed']
  );
  return completedInOrder(candidates, placed);
}

/** What a result request reads from `of`, its workflow's completed runs, oldest first. */
function resultRead(
  of: readonly WorkflowRun[],
  request: Extract<ItemInputRequest, { kind: 'result' }>,
  events: ReadonlyMap<string, readonly TerminalRecordEvent[]>
): LatestResult {
  const latest = of.at(-1);
  if (latest === undefined)
    return { runId: null, result: { kind: 'none', reason: 'no completed run on the item' } };
  return request.at === undefined
    ? resultOf(latest, events)
    : resultAt(of, latest, request.at.commit, events);
}

/** `values` grouped by `key`, each group in the order of `values`. */
function groupBy<T>(values: readonly T[], key: (value: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const value of values) groups.set(key(value), [...(groups.get(key(value)) ?? []), value]);
  return groups;
}

/**
 * Completed runs in the order they completed, oldest first: by the global `event_order` of
 * each run's `workflow_completed` event, which orders completions in the same second that
 * `completed_at` (whole seconds on SQLite) cannot. A completion recorded before events were
 * ordered has no `event_order`; it is older than every ordered one, and such runs are
 * ordered by `completed_at`, a tie kept in start order (runs come in start order and the
 * sort is stable).
 */
function completedInOrder(
  runs: readonly WorkflowRun[],
  events: ReadonlyMap<string, readonly WorkflowEventRow[]>
): WorkflowRun[] {
  const order = new Map(
    runs.map(run => {
      const completion = events.get(run.id)?.at(-1)?.event_order;
      return [run.id, completion == null ? null : Number(completion)] as const;
    })
  );
  return [...runs].sort((left, right) => {
    const a = order.get(left.id) ?? null;
    const b = order.get(right.id) ?? null;
    if (a !== null && b !== null) return a - b;
    if (a !== null || b !== null) return a === null ? -1 : 1;
    return Number(left.completed_at) - Number(right.completed_at);
  });
}

/**
 * The runs of a history request's workflow after the last run of its `resetOn` in completion
 * order. Read by position, not by comparing timestamps, so a run that completed in the same
 * second as the reset counts on the side it completed on. This is the start-limit
 * reset's rule applied to runs: the start-limit reset rows cannot serve here, because they
 * are written only on an item with a limit and they order start requests, not runs.
 */
function historyWindow(
  completed: readonly WorkflowRun[],
  { workflow, resetOn }: Extract<ItemInputSpec, { kind: 'history' }>
): { runs: WorkflowRun[]; reset: WorkflowRun | undefined } {
  let resetAt = -1;
  if (resetOn !== undefined)
    completed.forEach((run, index) => {
      if (run.workflow_name === resetOn) resetAt = index;
    });
  return {
    runs: completed.slice(resetAt + 1).filter(run => run.workflow_name === workflow),
    reset: resetAt === -1 ? undefined : completed[resetAt],
  };
}

/** The item's ask rows of `runs`, by run, in the order each run wrote them. */
async function asksByRun(
  store: Pick<IWorkflowStore, 'listItemAsks'>,
  itemId: string,
  runs: readonly WorkflowRun[]
): Promise<Map<string, StoredItemAsk[]>> {
  const wanted = new Set(runs.map(run => run.id));
  const { values, degraded } = splitAttentionRead(await store.listItemAsks(itemId));
  const unread = [...new Set(degraded.map(report => report.runId))].filter(id => wanted.has(id));
  if (unread.length > 0) throw new Error(`the asks of item runs ${unread.join(', ')} did not read`);
  return groupBy(
    values.filter(ask => wanted.has(ask.runId)).sort((a, b) => a.position - b.position),
    ask => ask.runId
  );
}

function historyEntry(
  run: WorkflowRun,
  events: ReadonlyMap<string, readonly TerminalRecordEvent[]>,
  asks: readonly StoredItemAsk[]
): RunHistoryEntry {
  const result = readCompletedRunResult(run, events.get(run.id) ?? []);
  return {
    run_id: run.id,
    completed_at: new Date(Number(run.completed_at)).toISOString(),
    result: result.kind === 'result' ? result.value : null,
    asks: asks.map(({ ask, closed }) => ({
      ...(ask.name === undefined ? {} : { name: ask.name }),
      question: ask.question,
      recommendation:
        ask.recommendation === null
          ? null
          : { option: ask.recommendation.option, why: ask.recommendation.why },
      answer:
        closed?.as === 'answered'
          ? {
              option: chosenAskOption(ask, closed.answer)?.id ?? null,
              text: closed.answer.text,
            }
          : null,
      closed: closed?.as ?? null,
    })),
  };
}

function resultOf(
  run: WorkflowRun,
  events: ReadonlyMap<string, readonly TerminalRecordEvent[]>
): LatestResult {
  return { runId: run.id, result: readCompletedRunResult(run, events.get(run.id) ?? []) };
}

/** The latest of `of` whose result holds at `commit`; never `latest` in its place. */
function resultAt(
  of: readonly WorkflowRun[],
  latest: WorkflowRun,
  commit: string | null,
  events: ReadonlyMap<string, readonly TerminalRecordEvent[]>
): LatestResult {
  const recordOf = (run: WorkflowRun): TerminalRecord | null =>
    getTerminalRecord(run.status, events.get(run.id) ?? []);
  const held =
    commit === null
      ? undefined
      : [...of].reverse().find(run => resultCommitOf(recordOf(run)) === commit);
  return {
    ...(held !== undefined
      ? resultOf(held, events)
      : {
          runId: null,
          result: {
            kind: 'none',
            reason:
              commit === null
                ? "this run's checkout is at no commit"
                : `no completed run holds at ${commit}`,
          },
        }),
    latest: { runId: latest.id, holdsAt: recordOf(latest)?.result_commit },
  };
}

/**
 * The declared inputs a fresh run fills from its item and was not supplied, by input name.
 * The one place that reads which keys fill an input from the item: admission, the start
 * refusal and the dry run take the kind from here.
 */
export function unsuppliedItemInputs(
  workflow: Pick<ResolvedWorkflow, 'inputs'>,
  startInputs: Readonly<Record<string, JsonValue>> | undefined
): Map<string, ItemInputSpec> {
  return new Map(
    Object.entries(workflow.inputs ?? {}).flatMap(([name, spec]): [string, ItemInputSpec][] => {
      if (Object.hasOwn(startInputs ?? {}, name)) return [];
      if (spec.result_of !== undefined)
        return [[name, { kind: 'result', workflow: spec.result_of, at: spec.at }]];
      if (spec.history_of !== undefined)
        return [[name, { kind: 'history', workflow: spec.history_of, resetOn: spec.reset_on }]];
      return [];
    })
  );
}

/** The key an item input declares, as a message names it. */
export function itemInputKey(spec: ItemInputSpec): 'result_of' | 'history_of' {
  return spec.kind === 'result' ? 'result_of' : 'history_of';
}

/** A commit as the start message names it. */
function shortCommit(commit: string): string {
  return commit.slice(0, 12);
}

function holdsAtText(holdsAt: ResultCommit | undefined): string {
  if (holdsAt === undefined) return 'no commit (recorded before results held at commits)';
  return holdsAt.held ? shortCommit(holdsAt.commit) : `no commit (${holdsAt.reason})`;
}

/**
 * The start message's line for one input: which run it read, or why it is null. `latest`
 * is set only on a read at a commit, and `at` is that commit, null for a checkout at none.
 */
function readLine(
  input: string,
  workflowName: string,
  { runId, result, latest }: LatestResult,
  at: string | null
): string {
  const name = `\`${input}\``;
  const of = `\`${workflowName}\``;
  if (runId === null && latest === undefined)
    return `• ${name}: null, no completed run of ${of} on the item`;
  const holds = latest === undefined ? '' : `, which holds at ${shortCommit(at ?? '')}`;
  if (runId !== null)
    return result.kind === 'result'
      ? `• ${name}: result of ${of} run \`${runId}\`${holds}`
      : `• ${name}: null, the latest completed run of ${of}${holds}, \`${runId}\`, has no result: ${result.reason}`;
  const where =
    at === null
      ? "this run's checkout is at no commit"
      : `no completed run of ${of} holds at ${shortCommit(at)}`;
  return `• ${name}: null, ${where}; the latest, \`${String(latest?.runId)}\`, holds at ${holdsAtText(latest?.holdsAt)}`;
}

/** The start message's line for one `history_of` input: how many runs it read, since when. */
function historyLine(
  input: string,
  workflowName: string,
  resetOn: string | undefined,
  { runs, resetRunId }: RunHistory
): string {
  const since =
    resetOn === undefined
      ? 'on the item'
      : resetRunId === null
        ? `on the item (\`${resetOn}\` has not completed on it)`
        : `since \`${resetOn}\` last completed (run \`${resetRunId}\`)`;
  const count =
    runs.length === 0
      ? 'an empty list, no completed run'
      : `${String(runs.length)} completed run${runs.length === 1 ? '' : 's'}`;
  return `• \`${input}\`: ${count} of \`${workflowName}\` ${since}`;
}

/**
 * Fill a claimed fresh run's unsupplied item inputs (`result_of`, `history_of`) from its
 * item and write them into its `$INPUTS`, once, so a resume keeps them. An `at: checkout`
 * input reads at the commit of `checkout`, the run's starting checkout. Says on the run's
 * conversation what each input read. A store error, an unreadable item run, record or ask
 * row fails the run.
 */
export async function resolveItemInputs(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  workflowRun: WorkflowRun,
  unsupplied: ReadonlyMap<string, ItemInputSpec>,
  checkout: CheckoutSample
): Promise<RunPhase<WorkflowRun>> {
  if (unsupplied.size === 0) return { stopped: false, value: workflowRun };
  // A dirty start still reads at its HEAD commit: a land merges commits, not worktree changes.
  const startCommit = checkout.observation.kind === 'git' ? checkout.observation.commit : null;
  try {
    // A run with no item was refused before its claim.
    const item = workflowRun.item_id ? await deps.store.getItem(workflowRun.item_id) : null;
    if (item === null) throw new Error(`Item '${String(workflowRun.item_id)}' was not found`);
    const reads = await readItemInputs(
      deps.store,
      item,
      new Map([...unsupplied].map(([input, spec]) => [input, itemInputRequest(spec, startCommit)]))
    );
    const resolved: Record<string, JsonValue> = {};
    const lines: string[] = [];
    const read: Record<string, FilledInput['read']> = {};
    for (const [input, spec] of unsupplied) {
      const got = reads.get(input);
      if (got === undefined) throw new Error(`No value read for '${input}'`);
      const filled = filledInput(input, spec, got, startCommit);
      resolved[input] = filled.value;
      read[input] = filled.read;
      lines.push(filled.line);
    }
    const metadata = runInputsMetadata(
      { ...readSubrunMetadata(workflowRun.metadata).inputs, ...resolved },
      Object.hasOwn(workflowRun.metadata, SUBRUN_METADATA_KEYS.inputsValues)
    );
    await deps.store.updateWorkflowRun(workflowRun.id, { metadata });
    getLog().info({ workflowRunId: workflowRun.id, read }, 'workflow.result_inputs_resolved');
    await safeSendMessage(
      platform,
      conversationId,
      `Earlier results read from the item:\n${lines.join('\n')}`
    );
    return {
      stopped: false,
      value: { ...workflowRun, metadata: { ...workflowRun.metadata, ...metadata } },
    };
  } catch (error) {
    return failItemInputs(deps, platform, conversationId, workflowRun, error as Error);
  }
}

/** What one spec asks the item for; an `at: checkout` input reads at the starting commit. */
function itemInputRequest(spec: ItemInputSpec, startCommit: string | null): ItemInputRequest {
  if (spec.kind === 'history') return spec;
  return {
    kind: 'result',
    workflow: spec.workflow,
    ...(spec.at === 'checkout' ? { at: { commit: startCommit } } : {}),
  };
}

/** One filled input: its value, the run ids the log records, and its start-message line. */
interface FilledInput {
  value: JsonValue;
  read:
    | { runId: string | null; at?: string | null }
    | { runIds: string[]; resetRunId: string | null };
  line: string;
}

function filledInput(
  input: string,
  spec: ItemInputSpec,
  got: ItemInputRead,
  startCommit: string | null
): FilledInput {
  if (got.kind === 'history')
    return {
      value: got.runs,
      read: { runIds: got.runs.map(run => run.run_id), resetRunId: got.resetRunId },
      line: historyLine(
        input,
        spec.workflow,
        spec.kind === 'history' ? spec.resetOn : undefined,
        got
      ),
    };
  const atCheckout = spec.kind === 'result' && spec.at === 'checkout';
  const { runId, result } = got;
  // An `at: checkout` value carries the commit it holds at, so a land merges that commit
  // and not whatever its checkout is on by the time it acts.
  const value: JsonValue =
    result.kind !== 'result'
      ? null
      : atCheckout
        ? { commit: String(startCommit), result: result.value }
        : result.value;
  return {
    value,
    read: atCheckout ? { runId, at: startCommit } : { runId },
    line: readLine(input, spec.workflow, got, startCommit),
  };
}

/** Fail a run whose item inputs could not be read, saying why on its conversation. */
async function failItemInputs(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  workflowRun: WorkflowRun,
  err: Error
): Promise<RunPhase<WorkflowRun>> {
  getLog().error({ err, workflowRunId: workflowRun.id }, 'workflow.result_inputs_failed');
  const reason = `Unable to read the earlier runs its item inputs name: ${err.message}`;
  await sendCriticalMessage(platform, conversationId, `❌ **Workflow failed**: ${reason}`);
  await requireTerminalStatusWrite(deps.store.failWorkflowRun(workflowRun.id, reason), {
    workflowRunId: workflowRun.id,
    site: 'workflow.result_inputs_failure_record_failed',
  });
  return {
    stopped: true,
    result: { success: false, workflowRunId: workflowRun.id, error: reason },
  };
}
