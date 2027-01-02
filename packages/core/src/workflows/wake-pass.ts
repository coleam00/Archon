/**
 * What one wake pass does, for every host that wakes: the questions finished runs left are
 * expired at their deadline, then the due runs are continued. The two are apart, so a failure of
 * one never keeps the other from its work, and the next pass tries again what failed.
 */
import { createLogger } from '@archon/paths';
import type { IWorkflowStore } from '@archon/workflows/store';
import { dueAskSets } from './continuation-eligibility';
import { wakeDueWorkflowContinuations, type ContinuationWakeOutcome } from './continuation-resume';

const log = createLogger('wake-pass');

/** A finished run whose due questions this pass answered `expired`. */
export interface ExpiredAskSet {
  runId: string;
  workflow: string;
  /** How many of its questions expired. */
  asks: number;
}

export interface WakePass {
  expired: readonly ExpiredAskSet[];
  /** Why questions past their deadline are still open, as text. */
  expiryErrors: readonly string[];
  /** The continuations it tried, or the error that ended their scan. */
  scan: { outcomes: ContinuationWakeOutcome[] } | { error: unknown };
}

type ExpiringStore = Parameters<typeof dueAskSets>[0] & Pick<IWorkflowStore, 'expireItemAsks'>;

export async function runWakePass(
  store: Parameters<typeof wakeDueWorkflowContinuations>[0] & ExpiringStore,
  now: Date,
  resume: Parameters<typeof wakeDueWorkflowContinuations>[2]
): Promise<WakePass> {
  const expiry = await expireDueAsks(store, now);
  const scan = await wakeDueWorkflowContinuations(store, now, resume).then(
    outcomes => ({ outcomes }),
    (error: unknown) => ({ error })
  );
  return { ...expiry, scan };
}

/** Expire each due set by itself, so one that fails holds up no other. Never rejects. */
async function expireDueAsks(
  store: ExpiringStore,
  now: Date
): Promise<Pick<WakePass, 'expired' | 'expiryErrors'>> {
  const expired: ExpiredAskSet[] = [];
  const expiryErrors: string[] = [];
  try {
    for (const {
      asks: [{ id: askId, runId, workflowName }],
    } of await dueAskSets(store, now))
      try {
        const { expired: asks } = await store.expireItemAsks({ askId, now });
        // None when an operator or another waker was first.
        if (asks > 0) expired.push({ runId, workflow: workflowName, asks });
      } catch (error) {
        log.error({ err: error, runId }, 'wake_pass.ask_expiry_failed');
        expiryErrors.push(
          `the questions run ${runId} left could not be expired: ${errorText(error)}`
        );
      }
  } catch (error) {
    log.error({ err: error }, 'wake_pass.due_asks_read_failed');
    expiryErrors.push(`the questions past their deadline could not be read: ${errorText(error)}`);
  }
  return { expired, expiryErrors };
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
