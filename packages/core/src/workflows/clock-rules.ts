/**
 * The clock rules of an install: whether each rule's last time has a start, and the pass that
 * records the start it is owed. The server's tick and the wake's observation both run the pass;
 * the receipt, unique per source and delivery id, makes one start of a time whoever comes first.
 *
 * Only the last time counts, so a rule whose times passed with nothing running starts once, late.
 * Nothing is stored about a rule: its file says since when it counts (`ClockBinding.since`).
 */
import type { IWorkflowStore } from '@archon/workflows/store';
import type { WorkflowHost } from './host-store';
import { type ClockTime, clockTimes } from './clock-times';
import { fireBinding } from './fire-binding';
import { type ClockBinding, getTriggersPath, readClockBindings } from './trigger-files';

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

/** A start a pass recorded; a drain of `hostId` starts it. */
export interface ClockStart {
  bindingId: string;
  scheduledFor: string;
  receiptId: string;
  hostId: string;
}

/** Why a pass could not record a start. Nothing was recorded, so the next pass tries again. */
export interface ClockFailure {
  file: string;
  error: string;
}

/**
 * Record the start of every owed time on a host the caller drains (`drains`). A rule on another
 * host stays owed, for a process that drains it: recorded here it would wait with nobody told. A
 * rule that cannot be fired stops no other. A file that does not read is in attention and in every
 * drain's report, so it is not one of `failures`.
 */
export async function startOwedClockTimes(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  drains: (hostId: string) => boolean,
  now: Date
): Promise<{ started: ClockStart[]; failures: ClockFailure[] }> {
  const { bindings } = await readClockBindings(getTriggersPath());
  const started: ClockStart[] = [];
  const failures: ClockFailure[] = [];
  for (const { file, last, standing } of await clockRules(host.deps.store, bindings, now)) {
    if (standing !== 'owed' || !drains(file.binding.hostId)) continue;
    try {
      const { receiptId, replay } = await fireBinding(host, {
        file: file.file,
        config: file.config,
        eventInputs: undefined,
        clockTime: last,
        caller: null,
      });
      // A replay is another pass's start, which that pass hands on.
      if (replay) continue;
      const { bindingId, hostId } = file.binding;
      started.push({ bindingId, scheduledFor: last.scheduledFor, receiptId, hostId });
    } catch (error) {
      failures.push({
        file: file.file,
        error: `${last.scheduledFor} did not start: ${(error as Error).message}`,
      });
    }
  }
  return { started, failures };
}

/**
 * `startOwedClockTimes` for a process that repeats it every few seconds: `news` are the failures
 * the pass before did not have, so one that stays is said once.
 */
export function clockPass(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  drains: (hostId: string) => boolean
): (
  now: Date
) => Promise<{ started: ClockStart[]; failures: ClockFailure[]; news: ClockFailure[] }> {
  let told = new Set<string>();
  const key = ({ file, error }: ClockFailure): string => JSON.stringify([file, error]);
  return async now => {
    const pass = await startOwedClockTimes(host, drains, now);
    const news = pass.failures.filter(failure => !told.has(key(failure)));
    told = new Set(pass.failures.map(key));
    return { ...pass, news };
  };
}
