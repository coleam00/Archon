/**
 * Wait until a run on one item needs someone, through the queue when its start has no run yet.
 *
 * Each run is watched by `waitForRunAttention`, so a run reports exactly what
 * `workflow wait <run-id>` reports for it. Where a start stands is `startOfItemStart`'s to say.
 * This service only decides which runs and starts to follow, whether anything is left to wait
 * for, and when to stop; it never mutates a run or a start and never chooses between them.
 */
import type { ItemStart } from '@archon/workflows/schemas/item-role';
import {
  TERMINAL_WORKFLOW_STATUSES,
  type WorkflowRun,
  type WorkflowRunStatus,
} from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { startOfItemStart, type StartOrigin, type StartState } from '../workflows/start-state';
import {
  DEFAULT_ATTENTION_POLL_INTERVAL_MS,
  waitForRunAttention,
  type RunAttentionWaitStore,
  type RunAttentionWaitOptions,
  type RunWaitResult,
  type UnknownOwnerLiveness,
} from './run-attention-watch';

/** An item's runs in start order, and its starts with no run yet, read before the runs. */
export interface ItemWork {
  runs: readonly WorkflowRun[];
  starts: readonly ItemStart[];
}

/** A start with no run: where it stood when the wait saw it. */
export type ItemStartWait = {
  /** The start's id, which its run will have; null for one an older binary recorded. */
  runId: string | null;
  workflow: string | null;
  state: Exclude<StartState, { status: 'admitted' }>;
} & StartOrigin;

export interface ItemAttentionWaitOptions
  extends Pick<RunAttentionWaitOptions, 'deadlineMs' | 'pollIntervalMs'> {
  /** Called once per watched run, after its watches are attached. */
  onAttached?: (
    runId: string,
    observedStatus: WorkflowRunStatus,
    ownerLiveness?: UnknownOwnerLiveness
  ) => void | Promise<void>;
  /** Called once per followed start, when it is first seen waiting. */
  onStartWaiting?: (start: ItemStartWait) => void | Promise<void>;
}

export type ItemAttentionWaitStore = RunAttentionWaitStore & StartReads;
type StartReads = Pick<IWorkflowStore, 'findStart' | 'getStartReceipt' | 'getResourceStartRequest'>;

export type ItemRunWaitResult = Exclude<RunWaitResult, { kind: 'aborted' }>;

export interface ItemRunWait {
  runId: string;
  result: ItemRunWaitResult;
}

/** What the wait ended with for one run, or for one start that has no run. */
export type ItemWait = ItemRunWait | { start: ItemStartWait };

/**
 * Watch every run on the item that is not terminal in `initial` (the item's work at call
 * time), and every run `reread` shows that is not yet watched: one that first appears, in
 * whatever state, or a run that was terminal at call time and has since left that ending (a
 * failed run resumed in place, whether it is still running or has ended again). A run that
 * keeps the ending it had at call time is history and never ends the wait.
 *
 * Every start on the item is followed until it is admitted, and then its run is watched, even
 * one that has already ended. A start that ends without a run ends the wait only when nothing
 * else on the item is live or waiting.
 *
 * The first run that needs attention, ends, loses its owner, stands for a sub-run gone quiet on
 * another host or disappears stops the
 * others. Every run's result is returned, in the order the runs were first watched, so runs
 * that settle together are all reported; then each start that ended without a run. At the
 * deadline, each watched run reports `deadline` and each start still waiting is returned too.
 * An empty list means one thing: there was nothing to wait for.
 *
 * A failed read stops every watch and is thrown, unless a run had already reported; a
 * `reread` still pending when the wait stops or reaches the deadline is dropped. An open wait
 * keeps its process alive: while it follows only a start, no run's wait does.
 */
export async function waitForItemAttention(
  store: ItemAttentionWaitStore,
  initial: ItemWork,
  reread: () => Promise<ItemWork>,
  opts: ItemAttentionWaitOptions = {}
): Promise<ItemWait[]> {
  const deadlineAt = opts.deadlineMs === undefined ? undefined : Date.now() + opts.deadlineMs;
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_ATTENTION_POLL_INTERVAL_MS;
  const stop = new AbortController();
  const runs = followRuns(store, initial.runs, stop, { ...opts, pollIntervalMs }, deadlineAt);
  const starts = followStarts(store, runs.watch);
  if (!runs.any() && initial.starts.length === 0) return [];
  const keepAlive = setInterval(() => undefined, 60_000);
  // A new run on the item, or a start that moves, is a written row, so the attention signal
  // wakes the reread; a move during a reread wakes the next one at once.
  let moved = new AbortController();
  let unsubscribe: (() => Promise<void>) | undefined;
  try {
    unsubscribe = await store.subscribeAttention?.(() => moved.abort());
    // With a signal, a reread waits for it alone; a store with none is reread on the interval.
    const rereadMs = unsubscribe === undefined ? pollIntervalMs : undefined;
    // After the subscription, so no move is missed, and not raced against the deadline: a
    // start never read would be missing from the answer.
    await starts.follow(await starts.read(initial.starts), opts.onStartWaiting);
    while (
      (runs.any() || starts.waiting().length > 0) &&
      (await nextPoll(
        AbortSignal.any([stop.signal, moved.signal]),
        stop.signal,
        rereadMs,
        deadlineAt
      ))
    ) {
      moved = new AbortController();
      const read = async (): Promise<{ runs: readonly WorkflowRun[]; standings: Standing[] }> => {
        const work = await reread();
        return { runs: work.runs, standings: await starts.read(work.starts) };
      };
      const now = await unlessStopped(read(), stop.signal, deadlineAt);
      if (now === undefined) break;
      runs.see(now.runs);
      await starts.follow(now.standings, opts.onStartWaiting);
    }
  } catch (error) {
    const alreadyReported = stop.signal.aborted;
    stop.abort();
    const settled = await runs.settled();
    if (!alreadyReported) throw error;
    return [...reported(settled), ...starts.ended()];
  } finally {
    clearInterval(keepAlive);
    await unsubscribe?.();
  }
  const results = reported(await runs.settled());
  // Only a run's report aborts `stop` here; without one, the deadline ended the wait.
  return [...results, ...starts.ended(), ...(stop.signal.aborted ? [] : starts.waiting())];
}

/**
 * The runs one wait watches: at once, those of `initial` that are not terminal; then each run
 * `see` shows that is not history, and each one `watch` names, history or not.
 */
function followRuns(
  store: RunAttentionWaitStore,
  initial: readonly WorkflowRun[],
  stop: AbortController,
  opts: ItemAttentionWaitOptions & { pollIntervalMs: number },
  deadlineAt: number | undefined
): {
  watch: (runId: string) => void;
  see: (runs: readonly WorkflowRun[]) => void;
  any: () => boolean;
  settled: () => Promise<Watched[]>;
} {
  // How each run had ended before the call. Resume rewrites the same row, so a run that
  // fails again keeps its status; only its `completed_at` shows it ended again.
  const history = new Map<string, string>();
  for (const run of initial)
    if (TERMINAL_WORKFLOW_STATUSES.includes(run.status)) history.set(run.id, endingOf(run));
  const watches = new Map<string, Promise<Watched>>();
  const watch = (runId: string): void => {
    if (!watches.has(runId)) watches.set(runId, watchRun(store, runId, stop, opts, deadlineAt));
  };
  const see = (runs: readonly WorkflowRun[]): void => {
    for (const run of runs) if (history.get(run.id) !== endingOf(run)) watch(run.id);
  };
  see(initial);
  return { watch, see, any: () => watches.size > 0, settled: () => Promise.all(watches.values()) };
}

/** A start as it was listed, the key it is followed under, if it is, and where it stood when read. */
type Standing = { listed: ItemStart; followedAs?: string } & Awaited<
  ReturnType<typeof startOfItemStart>
>;

const isWaiting = ({ state }: ItemStartWait): boolean =>
  state.status === 'queued' || state.status === 'pending';

/** One start's key: its origin, which every start of a receipt has, one with no id too. */
function startKey(listed: ItemStart, origin: StartOrigin): string {
  if (origin.receiptId !== null) return `${origin.receiptId}/${origin.bindingId}`;
  return listed.phase === 'queued' ? listed.requestId : `${listed.receiptId}/${listed.bindingId}`;
}

/**
 * The starts one wait follows. `read` only reads, so a read abandoned at the deadline changes
 * nothing; `follow` applies what it read, and hands each admitted start's run to `onAdmitted`.
 */
function followStarts(
  store: StartReads,
  onAdmitted: (runId: string) => void
): {
  read: (listed: readonly ItemStart[]) => Promise<Standing[]>;
  follow: (
    standings: readonly Standing[],
    onStartWaiting: ItemAttentionWaitOptions['onStartWaiting']
  ) => Promise<void>;
  waiting: () => { start: ItemStartWait }[];
  ended: () => { start: ItemStartWait }[];
} {
  const followed = new Map<string, { listed: ItemStart; start: ItemStartWait }>();
  const entries = (waiting: boolean): { start: ItemStartWait }[] =>
    [...followed.values()].flatMap(({ start }) =>
      isWaiting(start) === waiting ? [{ start }] : []
    );

  const apply = (standing: Standing): ItemStartWait | undefined => {
    const { listed, followedAs, start: state, ...origin } = standing;
    const listedId = listed.phase === 'queued' ? listed.requestId : listed.startId;
    const key = followedAs ?? startKey(listed, origin);
    const known = followed.get(key);
    if (state.status === 'admitted') {
      followed.delete(key);
      onAdmitted(state.runId);
      return undefined;
    }
    const start: ItemStartWait = {
      ...origin,
      runId: state.status === 'queued' ? state.requestId : (known?.start.runId ?? listedId),
      workflow: listed.workflow,
      state,
    };
    followed.set(key, { listed: known?.listed ?? listed, start });
    return known === undefined && isWaiting(start) ? start : undefined;
  };

  return {
    async read(listed) {
      const unsettled = [...followed].flatMap(([followedAs, { listed: as, start }]) =>
        isWaiting(start) ? [{ listed: as, followedAs }] : []
      );
      const standings: Standing[] = [];
      for (const each of [...unsettled, ...listed.map(start => ({ listed: start }))])
        standings.push({ ...each, ...(await startOfItemStart(store, each.listed)) });
      return standings;
    },
    async follow(standings, onStartWaiting) {
      const fresh = standings.flatMap(standing => apply(standing) ?? []);
      for (const start of fresh) await onStartWaiting?.(start);
    },
    waiting: () => entries(true),
    ended: () => entries(false),
  };
}

function endingOf(run: WorkflowRun): string {
  return `${run.status}@${run.completed_at?.getTime() ?? ''}`;
}

/** A watch settles to a value, never a rejection, so no failure goes unhandled meanwhile. */
type Watched = { runId: string; result: RunWaitResult } | { error: unknown };

/** Watch one run; a result other than a deadline, or a failure, stops every other watch. */
async function watchRun(
  store: RunAttentionWaitStore,
  runId: string,
  stop: AbortController,
  opts: ItemAttentionWaitOptions & { pollIntervalMs: number },
  deadlineAt: number | undefined
): Promise<Watched> {
  try {
    const result = await waitForRunAttention(store, runId, {
      signal: stop.signal,
      pollIntervalMs: opts.pollIntervalMs,
      ...(deadlineAt === undefined ? {} : { deadlineMs: Math.max(0, deadlineAt - Date.now()) }),
      onAttached: (status, liveness) => opts.onAttached?.(runId, status, liveness),
    });
    if (result.kind !== 'deadline' && result.kind !== 'aborted') stop.abort();
    return { runId, result };
  } catch (error) {
    stop.abort();
    return { error };
  }
}

/** Every watched run's result except the stopped ones; a failed watch is thrown. */
function reported(watched: readonly Watched[]): ItemRunWait[] {
  const results: ItemRunWait[] = [];
  for (const outcome of watched) {
    if ('error' in outcome) throw outcome.error;
    if (outcome.result.kind !== 'aborted')
      results.push({ runId: outcome.runId, result: outcome.result });
  }
  return results;
}

/**
 * The read's value, or undefined once stopped or past the deadline, so a slow read does
 * not hold back results that have already settled. A read abandoned this way is dropped:
 * `Promise.race` keeps a handler on it, so its late rejection is not left unhandled.
 */
async function unlessStopped<T>(
  read: Promise<T>,
  signal: AbortSignal,
  deadlineAt: number | undefined
): Promise<T | undefined> {
  const given = giveWay(signal, deadlineAt === undefined ? undefined : deadlineAt - Date.now());
  try {
    return await Promise.race([read, given.done.then(() => undefined)]);
  } finally {
    given.cancel();
  }
}

/**
 * Sleep one poll interval (none: until woken) or until `wake`; false once stopped or past the
 * deadline.
 */
async function nextPoll(
  wake: AbortSignal,
  stopped: AbortSignal,
  pollIntervalMs: number | undefined,
  deadlineAt: number | undefined
): Promise<boolean> {
  if (stopped.aborted) return false;
  const delay = Math.min(
    pollIntervalMs ?? Number.POSITIVE_INFINITY,
    (deadlineAt ?? Number.POSITIVE_INFINITY) - Date.now()
  );
  if (delay <= 0) return false;
  await giveWay(wake, Number.isFinite(delay) ? delay : undefined).done;
  return !stopped.aborted && (deadlineAt === undefined || Date.now() < deadlineAt);
}

/** Settles `done` after `delayMs` (never, when undefined) or on abort, whichever comes first. */
function giveWay(
  signal: AbortSignal,
  delayMs: number | undefined
): { done: Promise<void>; cancel: () => void } {
  const { promise: done, resolve } = Promise.withResolvers<void>();
  const timer = delayMs === undefined ? undefined : setTimeout(finish, Math.max(0, delayMs));
  function finish(): void {
    clearTimeout(timer);
    signal.removeEventListener('abort', finish);
    resolve();
  }
  if (signal.aborted) finish();
  else signal.addEventListener('abort', finish, { once: true });
  return { done, cancel: finish };
}
