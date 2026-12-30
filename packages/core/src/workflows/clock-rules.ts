/**
 * The clock rules of an install: whether each rule's last time has a start. It only reads; the pass
 * that records the start a rule is owed is `clock-pass`, kept apart so that a read, such as the
 * attention list, does not load what starting work needs.
 *
 * Only the last time counts, so a rule whose times passed with nothing running starts once, late.
 * Nothing is stored about a rule: its file says since when it counts (`ClockBinding.since`).
 */
import type { IWorkflowStore } from '@archon/workflows/store';
import { type ClockTime, clockTimes } from './clock-times';
import type { ClockBinding } from './trigger-files';

/**
 * `recorded`: a receipt has it, whatever became of the start. `before_rule`: the rule was added
 * or changed after it, so it starts nothing. `owed`: the next pass records its start.
 */
export type ClockStanding = 'recorded' | 'before_rule' | 'owed';

/** A clock rule at one moment: its last time and how that stands, and its next. */
export interface ClockRule {
  file: ClockBinding;
  last: ClockTime;
  standing: ClockStanding;
  next: ClockTime;
}

type ReceiptLookup = Pick<IWorkflowStore, 'hasStartReceiptForDelivery'>;

/** How each of `files` stands at `now`. */
export async function clockRules(
  store: ReceiptLookup,
  files: readonly ClockBinding[],
  now: Date
): Promise<ClockRule[]> {
  const rules: ClockRule[] = [];
  for (const file of files) {
    const { last, next } = clockTimes(file.clock, now);
    // The receipt first: a rule changed after its time started still shows that start.
    const standing = (await store.hasStartReceiptForDelivery(
      file.sourceInstanceId,
      last.deliveryId
    ))
      ? 'recorded'
      : Date.parse(last.instant) <= file.since.getTime()
        ? 'before_rule'
        : 'owed';
    rules.push({ file, last, standing, next });
  }
  return rules;
}

/** How long a time may be owed before attention lists it: many passes of a running watcher. */
export const CLOCK_OVERDUE_MS = 5 * 60_000;

/** The rules of `files` whose last time is owed for longer than `CLOCK_OVERDUE_MS`. */
export async function overdueClockRules(
  store: ReceiptLookup,
  files: readonly ClockBinding[],
  now: Date
): Promise<ClockRule[]> {
  return (await clockRules(store, files, now)).filter(
    ({ last, standing }) =>
      standing === 'owed' && now.getTime() - Date.parse(last.instant) > CLOCK_OVERDUE_MS
  );
}
