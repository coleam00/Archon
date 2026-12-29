/**
 * The one judgement of a condition that waits for an item to land (`HoldUntil`): whether it is
 * met, not yet, or can no longer be met. It reads facts and changes nothing. A condition can no
 * longer be met when the awaited item cannot land (`readLanded`), or when it waits on itself: a
 * hold on an order holds its members and an order lands through them, so items can wait on each
 * other through `part_of` too. Links are operator data that any version may write, so a loop is
 * looked for on each read and not only when the condition is set.
 */
import type { HoldRead } from './schemas/hold';
import type { WorkflowItem } from './schemas/workflow-run';
import { membersOf, readLanded, type WorkOrderStore } from './work-order';

/** A condition as stored: `held`, and the items part of it, wait for `awaited` to land. */
export interface ItemCondition {
  held: WorkflowItem;
  awaited: WorkflowItem;
}

/**
 * The conditions that hold an item: those on it and on every item it is part of, at any depth.
 * The caller answers from the reader its admissions use, so the loop search and an admission
 * cannot disagree about what covers an item.
 */
export type ConditionsOn = (itemId: string) => Promise<readonly ItemCondition[]>;

/** What a read found, without its time; `loop` when it can never be met because it waits on itself. */
export type ItemConditionRead = Omit<HoldRead, 'at'> & { loop: boolean };

/** Judge a condition that waits for `awaited`; `conditionsOn` includes the condition itself. */
export async function readItemCondition(
  store: WorkOrderStore,
  conditionsOn: ConditionsOn,
  awaited: WorkflowItem
): Promise<ItemConditionRead> {
  const { state, why } = await readLanded(store, awaited);
  if (state === 'landed') return { answer: 'met', why, loop: false };
  if (state === 'cannot') return { answer: 'cannot', why, loop: false };
  const chain = await findLoop({ store, conditionsOn, path: [], cleared: new Set() }, awaited);
  return chain === null
    ? { answer: 'not_yet', why, loop: false }
    : { answer: 'cannot', why: chain, loop: true };
}

/** One step of the walk: `from` cannot land before `to`; `how` says why, after `from`'s name. */
interface Step {
  from: WorkflowItem;
  to: WorkflowItem;
  how: string;
}

interface LoopWalk {
  store: WorkOrderStore;
  conditionsOn: ConditionsOn;
  /** The steps from the awaited item to the one being walked. */
  path: Step[];
  /** Items walked whole with no loop through them. */
  cleared: Set<string>;
}

/** The first loop among what `item` cannot land before, as a sentence that names each item; null when none. */
async function findLoop(walk: LoopWalk, item: WorkflowItem): Promise<string | null> {
  const start = walk.path.findIndex(step => step.from.id === item.id);
  if (start !== -1) return describeChain(walk.path.slice(start));
  if (walk.cleared.has(item.id)) return null;
  // What has landed waits for nothing, and what may have is not known to wait.
  const { state } = await readLanded(walk.store, item);
  if (state !== 'landed' && state !== 'unknown')
    for (const step of await stepsFrom(walk, item)) {
      walk.path.push(step);
      const loop = await findLoop(walk, step.to);
      walk.path.pop();
      if (loop !== null) return loop;
    }
  walk.cleared.add(item.id);
  return null;
}

/** `item`'s parts, then what every condition on it, or on an item it is part of, waits for. */
async function stepsFrom(walk: LoopWalk, item: WorkflowItem): Promise<Step[]> {
  const parts = membersOf(await walk.store.listItemLinks(item.id, { active: true }), item.id);
  const steps = parts.map(to => ({ from: item, to, how: `waits for its part ${to.key}` }));
  for (const { held, awaited } of await walk.conditionsOn(item.id)) {
    const through = held.id === item.id ? '' : `, as part of ${held.key},`;
    steps.push({ from: item, to: awaited, how: `waits${through} for ${awaited.key}` });
  }
  return steps;
}

/** `a waits for b, which waits, as part of o, for a`. */
function describeChain(steps: readonly Step[]): string {
  return `${steps[0]?.from.key ?? ''} ${steps.map(step => step.how).join(', which ')}`;
}
