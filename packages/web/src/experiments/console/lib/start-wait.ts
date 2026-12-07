/**
 * What a start that has not begun waits for, and why a start was refused, in words, from the
 * typed facts the item read carries. One mapping for the run label's reason, the run page and
 * the board card.
 *
 * A hand start waiting for a resource slot or a held checkout records nothing the item read
 * can see, nor does a run on no item; those read only "Waiting to start".
 */
import type { ItemRead } from '../skills/items';
import { shortRunId } from './format';

/** Why a start waits, and the run that holds it when one does. */
export interface StartWait {
  text: string;
  holderRunId?: string;
}

type HeldBehind = NonNullable<ItemRead['runs'][number]['heldBehind']>;

const behind = ({ runId, workflow }: HeldBehind): StartWait => ({
  text: `Waits for run ${shortRunId(runId)} (${workflow}) on this item to end`,
  holderRunId: runId,
});

const installHold = (hold: NonNullable<ItemRead['hold']>): StartWait => ({
  text: `Waits for the install hold to be lifted (set by ${hold.setBy})`,
});

/** What the pending run `runId` on the item waits for; null when the read does not say. */
export function runStartWait(read: ItemRead, runId: string): StartWait | null {
  const run = read.runs.find(entry => entry.id === runId);
  if (run === undefined || run.status !== 'pending') return null;
  if (run.heldBehind !== null) return behind(run.heldBehind);
  if (run.awaitingExecution !== null)
    return {
      text: `Admitted; waits for a process on host ${run.awaitingExecution.hostId} to start it`,
    };
  return read.hold === null ? null : installHold(read.hold);
}

type Queued = ItemRead['queued'][number];

/** What a queued start waits for, most specific first. */
function queuedStartWait(read: ItemRead, queued: Queued): StartWait {
  if (queued.blockedBy !== null)
    return {
      text: `Queued behind start ${queued.blockedBy}, whose record does not read; archon trigger withdraw ${queued.blockedBy} removes it`,
    };
  if (queued.heldBehind !== null) return behind(queued.heldBehind);
  if (queued.waitsForRunLimit && read.runLimit !== null)
    return {
      text: `Waits for the run limit (${read.runLimit.live} of ${read.runLimit.limit} runs)`,
    };
  if (read.hold !== null) return installHold(read.hold);
  if (queued.ahead === 0)
    return { text: `Waits for a slot on resource '${queued.resource}' or for its checkout` };
  const starts = queued.ahead === 1 ? 'start' : 'starts';
  return { text: `${queued.ahead} ${starts} ahead on resource '${queued.resource}'` };
}

/** What the item's next start waits for: its queued, held or preparing start, else its pending run. */
export function itemStartWait(read: ItemRead): StartWait | null {
  const [queued] = read.queued;
  if (queued !== undefined) return queuedStartWait(read, queued);
  if (read.held.length > 0)
    return read.hold === null
      ? { text: "Waits for its host's next pass to prepare it" }
      : installHold(read.hold);
  if (read.preparing.length > 0) return { text: 'Being prepared' };
  const pending = read.runs.find(run => run.status === 'pending');
  return pending === undefined ? null : runStartWait(read, pending.id);
}

type RefusedStart = Extract<ItemRead['questions'][number], { kind: 'refused_start' }>['start'];

/**
 * Why a start was refused, from what the refusal names: the limit, the file setting, or the
 * run that held its checkout and how to release it. Null when it names none of them: the
 * caller shows the bare code, because the item read serves no words for one and a copy of the
 * engine's wording here would drift from it.
 */
export function refusedStartWords(start: RefusedStart): StartWait | null {
  const { limit, fileSetting, checkoutHeld } = start;
  if (limit !== undefined)
    return {
      text: `it reached start limit '${limit.name}' (${limit.used} of ${limit.starts + limit.granted} starts used)`,
    };
  if (fileSetting !== undefined)
    return {
      text: `pack file setting '${fileSetting.setting}' names ${fileSetting.path}, which is not a file`,
    };
  return checkoutHeld === undefined ? null : checkoutHeldWords(checkoutHeld);
}

function checkoutHeldWords(held: NonNullable<RefusedStart['checkoutHeld']>): StartWait {
  const run = `run ${shortRunId(held.runId)}`;
  const item = held.itemKey ?? '<key>';
  const why: Record<NonNullable<typeof held.waitingFor> | 'held', string> = {
    held: `${run} held its checkout`,
    preparation: `${run} had promised its checkout to a start being prepared`,
    capacity: `${run} had promised its checkout to queued start ${held.requestId ?? ''}; archon trigger withdraw ${held.requestId ?? '<request-id>'} releases it`,
    asks: `${run} left open asks that promise its checkout to another start; answer or withdraw them on item ${item}`,
    waits: `${run} left open waits that promise its checkout to another start (item ${item})`,
  };
  return { text: why[held.waitingFor ?? 'held'], holderRunId: held.runId };
}
