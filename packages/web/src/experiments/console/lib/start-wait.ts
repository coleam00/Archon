/**
 * What a start that has not begun waits for, and why a start was refused, in words: from what
 * the start recorded on its run (`start_wait`), else from the typed facts the item read
 * carries. One mapping for the run label's reason, the run page and the board card. A pending
 * run that recorded nothing and whose item read says nothing reads only "Waiting to start".
 */
import type { components } from '@/lib/api.generated';
import type { ItemRead } from '../skills/items';
import { formatClock, shortRunId } from './format';

/** Why a start waits, and the run that holds it when one does. */
export interface StartWait {
  text: string;
  holderRunId?: string;
}

type RecordedWait = components['schemas']['StartWait'];

/** What each kind of recorded wait says; `run` is the run that holds it, when one does. */
const RECORDED_WAIT: Record<RecordedWait['kind'], (run: string | undefined) => string> = {
  checkout: run => `Waits for ${run ?? 'another run'} to end, which holds its checkout`,
  item: run => `Waits for ${run ?? 'another run'} on its item to end`,
  resource: run =>
    run === undefined
      ? 'Waits for a slot on its resource, behind a queued start'
      : `Waits for a slot on its resource, held by ${run}`,
  install_hold: () => 'Waits for the install hold to be withdrawn',
  hold: () => 'Waits for a hold on its project or item to be withdrawn',
  run_limit: () => 'Waits for a run to end: the run limit is full',
};

/** Whether this console can word a recorded wait of `kind`; a newer binary may record others. */
export function knownStartWait(kind: string): kind is RecordedWait['kind'] {
  return Object.hasOwn(RECORDED_WAIT, kind);
}

/** What a pending run recorded it waits for (`Run.startWait`), in words. */
export function recordedStartWait({ kind, heldBy }: RecordedWait): StartWait {
  const run = heldBy === undefined ? undefined : `run ${shortRunId(heldBy)}`;
  return {
    text: RECORDED_WAIT[kind](run),
    ...(heldBy === undefined ? {} : { holderRunId: heldBy }),
  };
}

type HeldBehind = NonNullable<ItemRead['runs'][number]['heldBehind']>;

const behind = ({ runId, workflow }: HeldBehind): StartWait => ({
  text: `Waits for run ${shortRunId(runId)} (${workflow}) on this item to end`,
  holderRunId: runId,
});

type Hold = ItemRead['holds'][number];

/** How the console names a hold's scope. */
function holdScope(hold: Hold): string {
  const { target } = hold;
  if (target.scope === 'install') return 'the install hold';
  if (target.scope === 'project')
    return `the hold on project ${target.project?.name ?? target.projectKey}`;
  if (target.scope === 'run') return `the hold on run ${shortRunId(target.runId)}`;
  return `the hold on item ${target.item.key} in project ${target.project?.name ?? target.item.projectKey}`;
}

const heldBy = (holds: ItemRead['holds']): StartWait => ({
  text: `Waits for ${holds.map(hold => `${holdScope(hold)} (set by ${hold.setBy})`).join(' and ')} to be withdrawn`,
});

/** What the pending run `runId` on the item waits for; null when the read does not say. */
export function runStartWait(read: ItemRead, runId: string): StartWait | null {
  const run = read.runs.find(entry => entry.id === runId);
  if (run === undefined || run.status !== 'pending') return null;
  if (run.heldBehind !== null) return behind(run.heldBehind);
  if (run.awaitingExecution !== null) {
    const { state, hostId } = run.awaitingExecution;
    return {
      text:
        state === 'unowned'
          ? `Admitted; waits for a process on host ${hostId} to start it`
          : `Being set up on host ${hostId}`,
    };
  }
  return read.holds.length === 0 ? null : heldBy(read.holds);
}

/**
 * The item's pending run that is a step of it. A run that observes the item (`observes`) moves it
 * nowhere, as standing does not count it.
 */
export function pendingStep(read: ItemRead): ItemRead['runs'][number] | undefined {
  return read.runs.find(run => run.status === 'pending' && !run.observes);
}

type Queued = ItemRead['queued'][number];

/** What a queued start waits for, most specific first. */
function queuedStartWait(read: ItemRead, queued: Queued): StartWait {
  if (queued.blockedBy !== null)
    return {
      text: `Queued behind start ${queued.blockedBy}, whose record does not read; archon start withdraw --start ${queued.blockedBy} removes it`,
    };
  if (queued.heldBehind !== null) return behind(queued.heldBehind);
  if (queued.waitsForRunLimit && read.runLimit !== null)
    return {
      text: `Waits for the run limit (${read.runLimit.live} of ${read.runLimit.limit} runs)`,
    };
  if (read.holds.length > 0) return heldBy(read.holds);
  if (queued.ahead === 0)
    return { text: `Waits for a slot on resource '${queued.resource}' or for its checkout` };
  const starts = queued.ahead === 1 ? 'start' : 'starts';
  return { text: `${queued.ahead} ${starts} ahead on resource '${queued.resource}'` };
}

/** What a start no hold keeps waits for: its host's next pass, or the next try of a failed one. */
function heldStartWait({ retry, problem }: ItemRead['held'][number]): StartWait {
  if (retry === null) return { text: "Waits for its host's next pass to prepare it" };
  const why = problem === null ? '' : ` Why it failed: ${problem}`;
  return {
    text: `Its preparation failed. Archon tries it again from ${formatClock(retry.at)}.${why}`,
  };
}

/**
 * What the item's next start waits for: its queued start that moves it, its held or preparing
 * start, else its pending step run (`pendingStep`).
 */
export function itemStartWait(read: ItemRead): StartWait | null {
  const queued = read.queued.find(start => start.movesItem);
  if (queued !== undefined) return queuedStartWait(read, queued);
  const [held] = read.held;
  if (held !== undefined) return read.holds.length === 0 ? heldStartWait(held) : heldBy(read.holds);
  if (read.preparing.length > 0) return { text: 'Being prepared' };
  const pending = pendingStep(read);
  return pending === undefined ? null : runStartWait(read, pending.id);
}

type RefusedStart = Extract<ItemRead['questions'][number], { kind: 'refused_start' }>['start'];

/**
 * Why a start was refused, from what the refusal names: the limit, or the run that held its
 * checkout and how to release it; else the engine's words for it (`reasonText`), which name
 * the binding or file setting it could not use.
 */
export function refusedStartWords(start: RefusedStart): StartWait {
  const { limit, checkoutHeld } = start;
  if (limit !== undefined)
    return {
      text: `it reached start limit '${limit.name}' (${limit.used} of ${limit.starts + limit.granted} starts used)`,
    };
  return checkoutHeld === undefined ? { text: start.reasonText } : checkoutHeldWords(checkoutHeld);
}

function checkoutHeldWords(held: NonNullable<RefusedStart['checkoutHeld']>): StartWait {
  const run = `run ${shortRunId(held.runId)}`;
  const item = held.itemKey ?? '<key>';
  const why: Record<NonNullable<typeof held.waitingFor> | 'held', string> = {
    held: `${run} held its checkout`,
    preparation: `${run} had promised its checkout to a start being prepared`,
    capacity: `${run} had promised its checkout to queued start ${held.requestId ?? ''}; archon start withdraw --start ${held.requestId ?? '<start-id>'} releases it`,
    asks: `${run} left open asks that promise its checkout to another start; answer or withdraw them on item ${item}`,
    waits: `${run} left open waits that promise its checkout to another start (item ${item})`,
  };
  return { text: why[held.waitingFor ?? 'held'], holderRunId: held.runId };
}
