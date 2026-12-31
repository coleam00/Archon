/**
 * The pass that records the start each clock rule is owed (`clock-rules`). The server's tick and the
 * wake's observation both run it; the receipt, unique per source and delivery id, makes one start of
 * a time whoever comes first.
 */
import { readRecordedStart, type RecordedStart } from '@archon/workflows/recorded-starts';
import { clockRules } from './clock-rules';
import { fireBinding } from './fire-binding';
import type { WorkflowHost } from './host-store';
import { getTriggersPath, readClockBindings } from './trigger-files';

/** A start a pass recorded; a drain of `hostId` starts it. */
export interface ClockStart extends RecordedStart {
  scheduledFor: string;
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
        caller: { kind: 'timer' },
      });
      // A replay is another pass's start, which that pass hands on.
      if (replay) continue;
      const { bindingId, hostId } = file.binding;
      const start = await readRecordedStart(host.deps.store, receiptId, bindingId);
      started.push({ ...start, scheduledFor: last.scheduledFor, hostId });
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
