/** The attention rules' own loop of a wake, beside its continuation and observation loops. */
import type { WakeLastPass } from '@archon/core/workflows/wake-last-pass';
import { writeNdjsonLine } from '../utils/stdout';
import { oweAttentionStarts, type WakeObservation } from './wake-event-set';
import type { WakeControl } from './wake-control';

/** What the loop takes from the wake it runs in. */
interface AttentionLoopHost {
  control: WakeControl;
  record: (
    part: keyof WakeLastPass['parts'],
    ok: boolean,
    errors: readonly string[]
  ) => Promise<void>;
  /** Hands the starts owed on `owed` to their executors; false when one failed. */
  drain: (owed: Set<string>, errors: string[]) => Promise<boolean>;
}

/** One look, and the drain of what it started. A drain that fails is left to the next wake pass. */
async function attentionPass(
  observation: WakeObservation,
  json: boolean,
  { record, drain }: AttentionLoopHost
): Promise<boolean> {
  const errors: string[] = [];
  const owed = new Set<string>();
  let ok = await oweAttentionStarts(observation, owed, json, errors);
  try {
    ok = (await drain(owed, errors)) && ok;
  } catch (error) {
    ok = false;
    const reason = error instanceof Error ? error.message : String(error);
    errors.push(reason);
    if (json) await writeNdjsonLine({ ok, action: 'observe', error: reason });
    else console.error(`observe: ${reason}`);
  }
  await record('attention', ok, errors);
  return ok;
}

/**
 * Look whenever attention moved or a rule's gap ended, so a start waits for no pass. A one-shot wake
 * looks once, after its observation (`observing`) has read the rules.
 */
export async function attentionLoop(
  observation: WakeObservation | undefined,
  observing: Promise<unknown>,
  watch: boolean,
  json: boolean,
  host: AttentionLoopHost
): Promise<boolean> {
  if (!observation) return true;
  const { control } = host;
  const { attention } = observation.rules;
  const untilDue = (): Promise<unknown> => (watch ? attention.due(control.stopping) : observing);
  let ok = true;
  do {
    await untilDue();
    if (control.stopped() || (await control.engineMoved()) || (await control.watchedChanged()))
      break;
    ok = (await attentionPass(observation, json, host)) && ok;
  } while (watch);
  await attention.stop();
  return ok;
}
