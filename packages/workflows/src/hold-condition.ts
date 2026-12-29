/**
 * The one judgement of a condition (`HoldUntil`): whether it is met, not yet, or can no longer
 * be met. It reads stored facts and changes nothing; what a forge said of a pull request is such
 * a fact (`PullRequestRead`), so no judgement waits for a forge. A condition can no longer be met
 * when the awaited item cannot land (`readLanded`), when the awaited pull request was closed
 * without merging, or when it waits on itself: a hold on an order holds its members and an order
 * lands through them, so items can wait on each other through `part_of` too, and a pull request
 * recorded as an item's change counts as that item. Links and changes are data that any version
 * may write, so a loop is looked for on each read and not only when the condition is set.
 */
import { NOT_A_PULL_REQUEST } from './pull-request-read';
import type { HoldRead, UnmetHoldCause } from './schemas/hold';
import type { WorkflowItem } from './schemas/workflow-run';
import { membersOf, readLanded, readUnmerged, type WorkOrderStore } from './work-order';

/**
 * What the reads of an awaited pull request have found. A read that failed changes no answer:
 * `state` stays what the forge last said, and `failure` says why it could not be asked again.
 */
export interface PullRequestRead {
  /** The forge's own URL for it; null until it answered. */
  url: string | null;
  /** Null until the forge answered. */
  state: 'open' | 'closed' | 'merged' | null;
  /** Why the last read failed, and whether that needs a person (`asks`); null when it did not. */
  failure: { kind: string; message: string; asks: boolean } | null;
  /** When the forge was last asked; null before the first read. */
  at: string | null;
}

/** What a condition waits for, as stored. */
export type WaitsFor =
  | { kind: 'item_landed'; item: WorkflowItem }
  | { kind: 'pull_request_merged'; pullRequest: string; last: PullRequestRead };

/** A condition as stored: `held`, and the items part of it, wait for `awaited`. */
export interface Condition {
  held: WorkflowItem;
  awaited: WaitsFor;
}

/** The facts a judgement reads. */
export interface ConditionFacts {
  store: WorkOrderStore;
  /**
   * The conditions that hold an item: those on it and on every item it is part of, at any depth,
   * the judged one included. The caller answers from the reader its admissions use, so the loop
   * search and an admission cannot disagree about what covers an item.
   */
  conditionsOn(itemId: string): Promise<readonly Condition[]>;
  /** The items one of `urls` is the recorded change of. */
  itemsOfChange(urls: readonly string[]): Promise<readonly WorkflowItem[]>;
  /** The recorded changes whose last read failed, by their item's id. */
  failedChangeReads(): Promise<ReadonlyMap<string, FailedChangeRead>>;
}
export interface FailedChangeRead {
  change: string;
  failure: NonNullable<PullRequestRead['failure']>;
}

/** What a judgement found, without its time. */
export interface ConditionRead extends Omit<HoldRead, 'at'> {
  /**
   * Why someone must act or it may wait for good: it cannot be met, or its reads keep failing.
   * Null when nobody is needed.
   */
  cause: UnmetHoldCause | null;
}

const met = (why: string): ConditionRead => ({ answer: 'met', why, cause: null });
const cannot = (why: string, cause: UnmetHoldCause): ConditionRead => ({
  answer: 'cannot',
  why,
  cause,
});
const waitsOnEachOther = (why: string): ConditionRead =>
  cannot(why, { kind: 'waits_on_each_other' });
const notYet = (why: string, cause: UnmetHoldCause | null): ConditionRead => ({
  answer: 'not_yet',
  why,
  cause,
});

/**
 * Whether a failed read of an item's recorded change is one to repair. A change may be anything
 * a pack records. One that is no pull request lands by a recorded merge, as before Archon read
 * any, so there is nothing to repair.
 */
export const isRepairableChangeRead = (kind: string): boolean => kind !== NOT_A_PULL_REQUEST;

/** Judge a condition that waits for `awaited`. */
export function readCondition(facts: ConditionFacts, awaited: WaitsFor): Promise<ConditionRead> {
  return awaited.kind === 'item_landed'
    ? readItemLanded(facts, awaited.item)
    : readPullRequestMerged(facts, awaited);
}

async function readItemLanded(facts: ConditionFacts, item: WorkflowItem): Promise<ConditionRead> {
  const landed = await readLanded(facts.store, item);
  const { why } = landed;
  if (landed.state === 'landed') return met(why);
  if (landed.state === 'cannot') return cannot(why, { kind: 'item_ended', item: landed.ended });
  const loop = await loopThrough(facts, [item]);
  if (loop !== null) return waitsOnEachOther(loop);
  const failed = await failedReadsOf(facts, item);
  // One at a time: once the first is repaired, the next read names another that still asks.
  const asking = failed.find(({ asks }) => asks);
  return notYet(
    [why, ...failed.map(({ text }) => text)].join('; '),
    asking === undefined ? null : { kind: 'pull_request_unreadable', item: asking.of }
  );
}

/** The reads that failed of the changes `item` has yet to land through. */
async function failedReadsOf(
  facts: ConditionFacts,
  item: WorkflowItem
): Promise<{ of: WorkflowItem; text: string; asks: boolean }[]> {
  const reads = await facts.failedChangeReads();
  if (reads.size === 0) return [];
  return (await readUnmerged(facts.store, item)).flatMap(of => {
    const read = reads.get(of.id);
    if (read === undefined) return [];
    const { kind, message, asks } = read.failure;
    return [
      {
        of,
        text: `the change of ${of.key}, ${read.change}, could not be read: ${message}`,
        asks: asks && isRepairableChangeRead(kind),
      },
    ];
  });
}

async function readPullRequestMerged(
  facts: ConditionFacts,
  { pullRequest, last }: Extract<WaitsFor, { kind: 'pull_request_merged' }>
): Promise<ConditionRead> {
  // Before the loop: whatever waits on whom, a merge is what this waits for.
  if (last.state === 'merged') return met('the pull request has merged');
  const loop = await loopThrough(facts, await itemsOf(facts, pullRequest, last));
  if (loop !== null) return waitsOnEachOther(loop);
  const { failure } = last;
  const again = failure === null ? '' : `, and could not be read again: ${failure.message}`;
  const unreadable: UnmetHoldCause | null =
    failure?.asks === true ? { kind: 'pull_request_unreadable', item: null } : null;
  // While reads need a repair, Archon would not notice a reopen, so the repair comes first.
  if (last.state === 'closed')
    return cannot(
      `the pull request was closed without merging${again}`,
      unreadable ?? { kind: 'pull_request_closed' }
    );
  if (last.state === 'open') return notYet(`the pull request is open${again}`, unreadable);
  return notYet(
    failure === null
      ? 'the pull request has not been read yet'
      : `the pull request could not be read: ${failure.message}`,
    unreadable
  );
}

/** The items the pull request is the change of, recorded under the awaited URL or the forge's. */
const itemsOf = (
  facts: ConditionFacts,
  pullRequest: string,
  last: PullRequestRead
): Promise<readonly WorkflowItem[]> =>
  facts.itemsOfChange(last.url === null ? [pullRequest] : [pullRequest, last.url]);

/** One step of the walk: `from` cannot land before `to`; `how` says why, after `from`'s name. */
interface Step {
  from: WorkflowItem;
  to: WorkflowItem;
  how: string;
}

interface LoopWalk {
  facts: ConditionFacts;
  /** The steps from the awaited item to the one being walked. */
  path: Step[];
  /** Items walked whole with no loop through them. */
  cleared: Set<string>;
}

/** The first loop among what `items` cannot land before, as a sentence; null when none. */
async function loopThrough(
  facts: ConditionFacts,
  items: readonly WorkflowItem[]
): Promise<string | null> {
  const walk: LoopWalk = { facts, path: [], cleared: new Set() };
  for (const item of items) {
    const loop = await findLoop(walk, item);
    if (loop !== null) return loop;
  }
  return null;
}

/** The first loop among what `item` cannot land before, as a sentence that names each item; null when none. */
async function findLoop(walk: LoopWalk, item: WorkflowItem): Promise<string | null> {
  const start = walk.path.findIndex(step => step.from.id === item.id);
  if (start !== -1) return describeChain(walk.path.slice(start));
  if (walk.cleared.has(item.id)) return null;
  // What has landed waits for nothing, and what may have is not known to wait.
  const { state } = await readLanded(walk.facts.store, item);
  if (state !== 'landed' && state !== 'unknown')
    for (const step of await stepsFrom(walk.facts, item)) {
      walk.path.push(step);
      const loop = await findLoop(walk, step.to);
      walk.path.pop();
      if (loop !== null) return loop;
    }
  walk.cleared.add(item.id);
  return null;
}

/** `item`'s parts, then what every condition on it, or on an item it is part of, waits for. */
async function stepsFrom(facts: ConditionFacts, item: WorkflowItem): Promise<Step[]> {
  const parts = membersOf(await facts.store.listItemLinks(item.id, { active: true }), item.id);
  const steps = parts.map(to => ({ from: item, to, how: `waits for its part ${to.key}` }));
  for (const { held, awaited } of await facts.conditionsOn(item.id)) {
    const through = held.id === item.id ? '' : `, as part of ${held.key},`;
    for (const { to, named } of await awaitedItems(facts, awaited))
      steps.push({ from: item, to, how: `waits${through} for ${named}` });
  }
  return steps;
}

/** The items a condition waits for, and how a chain names each. */
async function awaitedItems(
  facts: ConditionFacts,
  awaited: WaitsFor
): Promise<{ to: WorkflowItem; named: string }[]> {
  if (awaited.kind === 'item_landed') return [{ to: awaited.item, named: awaited.item.key }];
  const { pullRequest, last } = awaited;
  if (last.state === 'merged') return [];
  return (await itemsOf(facts, pullRequest, last)).map(to => ({
    to,
    named: `pull request ${pullRequest}, the change of ${to.key}`,
  }));
}

/** `a waits for b, which waits, as part of o, for a`. */
function describeChain(steps: readonly Step[]): string {
  return `${steps[0]?.from.key ?? ''} ${steps.map(step => step.how).join(', which ')}`;
}
