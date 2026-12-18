/**
 * Wait until a run on one item needs someone.
 *
 * Each run is watched by `waitForRunAttention`, so a run reports exactly what
 * `workflow wait <run-id>` reports for it. This service only decides which runs to watch
 * and when to stop; it never mutates a run and never chooses between runs.
 */
import {
  TERMINAL_WORKFLOW_STATUSES,
  type WorkflowRun,
  type WorkflowRunStatus,
} from '@archon/workflows/schemas/workflow-run';
import {
  DEFAULT_ATTENTION_POLL_INTERVAL_MS,
  waitForRunAttention,
  type RunAttentionWaitStore,
  type RunAttentionWaitOptions,
  type RunWaitResult,
  type UnknownOwnerLiveness,
} from './run-attention-watch';

export interface ItemAttentionWaitOptions
  extends Pick<RunAttentionWaitOptions, 'deadlineMs' | 'pollIntervalMs'> {
  /** Called once per watched run, after its watches are attached. */
  onAttached?: (
    runId: string,
    observedStatus: WorkflowRunStatus,
    ownerLiveness?: UnknownOwnerLiveness
  ) => void | Promise<void>;
}

export type ItemRunWaitResult = Exclude<RunWaitResult, { kind: 'aborted' }>;

export interface ItemRunWait {
  runId: string;
  result: ItemRunWaitResult;
}

/**
 * Watch every run on the item that is not terminal in `initial` (the item's runs at call
 * time, start order), and every run `reread` shows that is not yet watched: one that
 * first appears, in whatever state, or a run that was terminal at call time and has since
 * left that ending (a failed run resumed in place, whether it is still running or has
 * ended again). A run that keeps the ending it had at call time is history and never ends
 * the wait.
 *
 * The first run that needs attention, ends, loses its owner or disappears stops the
 * others. Every result is returned, in the order the runs were first watched, so runs that
 * settle together are all reported. At the deadline, each watched run reports `deadline`.
 * A `reread` failure stops every watch and is thrown, unless a run had already reported;
 * a `reread` still pending when the wait stops or reaches the deadline is dropped.
 */
export async function waitForItemAttention(
  store: RunAttentionWaitStore,
  initial: readonly WorkflowRun[],
  reread: () => Promise<readonly WorkflowRun[]>,
  opts: ItemAttentionWaitOptions = {}
): Promise<ItemRunWait[]> {
  const deadlineAt = opts.deadlineMs === undefined ? undefined : Date.now() + opts.deadlineMs;
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_ATTENTION_POLL_INTERVAL_MS;
  const stop = new AbortController();
  // How each run had ended before the call. Resume rewrites the same row, so a run that
  // fails again keeps its status; only its `completed_at` shows it ended again.
  const history = new Map<string, string>();
  for (const run of initial)
    if (TERMINAL_WORKFLOW_STATUSES.includes(run.status)) history.set(run.id, endingOf(run));
  const watched = new Set<string>();
  const watches: Promise<Watched>[] = [];
  const watchUnlessHistory = (run: WorkflowRun): void => {
    if (watched.has(run.id) || history.get(run.id) === endingOf(run)) return;
    watched.add(run.id);
    watches.push(watchRun(store, run.id, stop, { ...opts, pollIntervalMs }, deadlineAt));
  };

  for (const run of initial) watchUnlessHistory(run);
  // A new run on the item is a written row, so the attention signal wakes the reread; a move
  // during a reread wakes the next one at once.
  let moved = new AbortController();
  const unsubscribe = await store.subscribeAttention?.(() => moved.abort());
  // With a signal, a reread waits for it alone; a store with none is reread on the interval.
  const rereadMs = unsubscribe === undefined ? pollIntervalMs : undefined;
  try {
    while (
      await nextPoll(
        AbortSignal.any([stop.signal, moved.signal]),
        stop.signal,
        rereadMs,
        deadlineAt
      )
    ) {
      moved = new AbortController();
      const runs = await unlessStopped(reread(), stop.signal, deadlineAt);
      if (runs === undefined) break;
      for (const run of runs) watchUnlessHistory(run);
    }
  } catch (error) {
    const alreadyReported = stop.signal.aborted;
    stop.abort();
    const settled = await Promise.all(watches);
    if (!alreadyReported) throw error;
    return reported(settled);
  } finally {
    await unsubscribe?.();
  }
  return reported(await Promise.all(watches));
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
