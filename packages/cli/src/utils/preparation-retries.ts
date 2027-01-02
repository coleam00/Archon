/**
 * How a command that waits for the starts it made waits through the preparations that failed and
 * are tried again (`mayPassOnRetry`): it says so and prepares each again itself when its time
 * comes, so an install with no waker needs none. A server or wake watch that is faster does it
 * instead: the claim lets one of them.
 */
import { startStateOf, type StartState } from '@archon/core/workflows/start-state';
import { preparationRetryText, retryAhead } from '@archon/workflows/schemas/preparation-retry';
import type { PreparationRetry } from '@archon/workflows/schemas/preparation-retry';
import { startSubject } from '@archon/workflows/start-commands';
import type { IWorkflowStore } from '@archon/workflows/store';

export interface PreparationWait {
  intervalMs: number;
  timeoutMs: number;
}

/**
 * How long a command waits for another process that prepares its start. Bounded because a
 * stopped owner looks the same as a slow one; past it the command changes nothing and reports
 * the start as it stands.
 */
export const PREPARATION_WAIT: PreparationWait = { intervalMs: 250, timeoutMs: 60_000 };

export interface RetryClock {
  now(): Date;
  sleep(ms: number): Promise<void>;
}

const systemClock: RetryClock = { now: () => new Date(), sleep: ms => Bun.sleep(ms) };

type RetriedStart = Extract<StartState, { status: 'pending' }> & {
  retry: PreparationRetry;
  startId: string | null;
};

/** The starts of `receiptIds` whose preparation failed and is tried again, the next one first. */
async function retriedStarts(
  store: Pick<IWorkflowStore, 'getStartReceipt'>,
  receiptIds: readonly string[]
): Promise<RetriedStart[]> {
  const receipts = await Promise.all(receiptIds.map(id => store.getStartReceipt(id)));
  return receipts
    .flatMap(receipt =>
      (receipt?.bindings ?? []).flatMap(({ bindingId, startId }) => {
        const state = startStateOf(receipt, bindingId);
        return state.status === 'pending' && state.retry !== null
          ? [{ ...state, retry: state.retry, startId }]
          : [];
      })
    )
    .sort((a, b) => Date.parse(a.retry.at) - Date.parse(b.retry.at));
}

/** One failed preparation of one start. */
const attemptOf = ({ receiptId, bindingId, retry }: RetriedStart): string =>
  `${receiptId} ${bindingId} ${String(retry.attempts)} ${retry.at}`;

/** Say each failed preparation of `starts` once, on stderr: stdout carries the command's result. */
function sayRetries(starts: readonly RetriedStart[], told: Set<string>): void {
  for (const start of starts) {
    if (start.preparing || told.has(attemptOf(start))) continue;
    told.add(attemptOf(start));
    console.error(
      `${startSubject(start)} could not be prepared yet. It is ${preparationRetryText(start.retry)}, and this command waits for it. Stopping the command does not lose the start: a later drain of its host goes on with it. The cause: ${start.problem ?? 'no reason was recorded'}`
    );
  }
}

/**
 * Wait until no start of `receiptIds` is to be prepared again: each began, was refused, or is
 * kept by something else, such as a hold set meanwhile. `prepareAgain` prepares those that are due.
 */
export async function followRetries(
  store: Pick<IWorkflowStore, 'getStartReceipt'>,
  receiptIds: readonly string[],
  prepareAgain: () => Promise<void>,
  clock: RetryClock = systemClock
): Promise<void> {
  const told = new Set<string>();
  // Attempts that were due and did not begin here: something else keeps the start.
  const kept = new Set<string>();
  const retried = async (): Promise<RetriedStart[]> =>
    (await retriedStarts(store, receiptIds)).filter(start => !kept.has(attemptOf(start)));
  let othersUntil: number | undefined;
  for (let starts = await retried(); starts.length > 0; starts = await retried()) {
    sayRetries(starts, told);
    const now = clock.now();
    const next = starts.find(start => !start.preparing);
    if (next === undefined) {
      // Another process prepares them all.
      othersUntil ??= now.getTime() + PREPARATION_WAIT.timeoutMs;
      if (now.getTime() >= othersUntil) return;
      await clock.sleep(PREPARATION_WAIT.intervalMs);
      continue;
    }
    othersUntil = undefined;
    if (retryAhead(next.retry, now)) {
      await clock.sleep(Date.parse(next.retry.at) - now.getTime());
      continue;
    }
    await prepareAgain();
    const isSame = (start: RetriedStart) => attemptOf(start) === attemptOf(next);
    if ((await retried()).some(start => !start.preparing && isSame(start)))
      kept.add(attemptOf(next));
  }
}
