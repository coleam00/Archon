/**
 * The one rule for a work order's state. A work order is an item other items are
 * `part_of` through an active link; it is open while any member is open, and done once
 * every member has merged (a merge on record), ended (an end that holds, `readHoldingItemEnd`)
 * or is itself a work order that is done. A work order's own merge or end does not close it:
 * only its members do. The state is derived on every read from the
 * links, merges and ends the store already holds, so it cannot drift from its members:
 * nothing is written, no timer decides, and no stage ends a work order. An item another
 * depends on is closed by its own merge or end first (`readItemState`).
 */
import { readHoldingItemEnd, type ItemEndStore } from './item-end';
import type { ItemLink, ItemLinkRead } from './schemas/item-link';
import type {
  WorkOrder,
  WorkOrderMemberState,
  WorkOrderMemberUnreadable,
} from './schemas/work-order';
import type { WorkflowItem } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';

export type WorkOrderStore = ItemEndStore & Pick<IWorkflowStore, 'listItemLinks' | 'getItemMerge'>;

/**
 * The walk's shared state. Links are operator data and may form a cycle. A member's state
 * depends only on the member and the work orders above it on the walk, never on the order
 * links were recorded in, so nothing read on one path is reused on another.
 */
interface Walk {
  store: WorkOrderStore;
  /** The work orders being walked now; a member among them is in a cycle. */
  walking: Set<string>;
  /** Keyed by member and report, so an item reached by two paths is reported once. */
  degraded: Map<string, WorkOrderMemberUnreadable>;
}

/** The items `itemId` is the `to` of through an active `part_of`. Mirrors `parentsOf`. */
export function membersOf(links: readonly ItemLinkRead[], itemId: string): WorkflowItem[] {
  return links
    .filter(
      (link): link is ItemLink =>
        !('type' in link) && link.kind === 'part_of' && link.ended === null && link.to.id === itemId
    )
    .map(link => link.from);
}

/** The facts an item's own state rests on, each as it reads. */
async function readOwnFacts(store: WorkOrderStore, itemId: string) {
  return {
    links: await store.listItemLinks(itemId, { active: true }),
    merge: await store.getItemMerge(itemId),
    end: await readHoldingItemEnd(store, itemId),
  };
}

/** A readable open member keeps it open; otherwise anything unread makes it unknown. */
function stateOf(
  members: readonly { state: WorkOrderMemberState }[],
  unreadable: boolean
): WorkOrder['state'] {
  if (members.some(member => member.state === 'open')) return 'open';
  if (unreadable || members.some(member => member.state === 'unknown')) return 'unknown';
  return 'done';
}

/**
 * The work order `item` is, from its links; null when nothing is part of it. A member that
 * is already on the walk closes a cycle, which no fact resolves, so it reads `unknown`.
 */
async function walkWorkOrder(
  walk: Walk,
  item: WorkflowItem,
  links: readonly ItemLinkRead[]
): Promise<WorkOrder | null> {
  const found = membersOf(links, item.id);
  if (found.length === 0) return null;
  walk.walking.add(item.id);
  const members: WorkOrder['members'] = [];
  for (const member of found)
    members.push({
      item: member,
      state: walk.walking.has(member.id) ? 'unknown' : await memberState(walk, member),
    });
  walk.walking.delete(item.id);
  const unreadableLink = links.some(link => 'type' in link);
  return { state: stateOf(members, unreadableLink), members };
}

/**
 * A member's state. A member that is a work order itself has the state its own members
 * give it; its merge and end stay facts of its own and do not close it. Any other member
 * is merged, ended (an end that holds), or open. A link of the member that cannot be read
 * may be the `part_of` that makes it a work order, so the member then reads unknown. Every
 * fact of the member that cannot be read is reported, whichever of them decides its state.
 */
async function memberState(walk: Walk, member: WorkflowItem): Promise<WorkOrderMemberState> {
  const { links, merge, end } = await readOwnFacts(walk.store, member.id);
  for (const read of [...links, merge, end])
    if (read !== null && 'type' in read)
      walk.degraded.set(`${member.id}:${JSON.stringify(read)}`, {
        type: 'degraded',
        reason: 'member_unreadable',
        member,
        report: read,
      });
  const own = await walkWorkOrder(walk, member, links);
  if (own !== null) return own.state;
  if (links.some(link => 'type' in link)) return 'unknown';
  if (merge !== null && !('type' in merge)) return 'merged';
  if (end !== null && !('type' in end)) return 'ended';
  // An unread merge or end may be the fact that closes the member.
  return merge !== null || end !== null ? 'unknown' : 'open';
}

/**
 * The work order `item` is, from `links`, the item's own links as the item read listed
 * them; `workOrder` is null when no active `part_of` points at it. Each part of a member
 * that could not be read is in `degraded`; the item's own unreadable links are the
 * caller's to report.
 */
export async function readWorkOrder(
  store: WorkOrderStore,
  item: WorkflowItem,
  links: readonly ItemLinkRead[]
): Promise<{ workOrder: WorkOrder | null; degraded: WorkOrderMemberUnreadable[] }> {
  const walk: Walk = { store, walking: new Set(), degraded: new Map() };
  const workOrder = await walkWorkOrder(walk, item, links);
  return { workOrder, degraded: [...walk.degraded.values()] };
}

/**
 * Whether item `itemId` closed itself: its merge is recorded (`merged`) or its end holds
 * (`ended`); null otherwise. An unreadable row reads as not closed.
 */
export async function readOwnClose(
  store: WorkOrderStore,
  itemId: string
): Promise<'merged' | 'ended' | null> {
  const merge = await store.getItemMerge(itemId);
  if (merge !== null && !('type' in merge)) return 'merged';
  const end = await readHoldingItemEnd(store, itemId);
  return end !== null && !('type' in end) ? 'ended' : null;
}

/**
 * The state of `item` as an item another one depends on: its own merge or end closes it,
 * even when it is a work order with an open member; otherwise the member rule decides. What
 * could not be read is not reported here: `unknown` is the report, and the item's own read
 * names its unreadable rows.
 */
export async function readItemState(
  store: WorkOrderStore,
  item: WorkflowItem
): Promise<WorkOrderMemberState> {
  return (await readOwnClose(store, item.id)) ?? readMemberState(store, item);
}

/** `item`'s state by the member rule (`memberState`): a work order's own merge or end does not close it. */
export function readMemberState(
  store: WorkOrderStore,
  item: WorkflowItem
): Promise<WorkOrderMemberState> {
  return memberState({ store, walking: new Set(), degraded: new Map() }, item);
}

/**
 * Whether an item has landed, and why, in words with no time in them. `cannot`: it ended without
 * a merge, or a part of it did, and `ended` is the one that did; an end that opens again takes it
 * back to `open`. `unknown`: a fact it rests on does not read.
 */
export type Landed =
  | { state: 'landed' | 'open' | 'unknown'; why: string }
  | { state: 'cannot'; why: string; ended: WorkflowItem };

/**
 * Whether `item` has landed, which is not whether it is closed (`readMemberState`, which counts a
 * merge and an end alike). A merge on record lands it, a work order's own included. Without one, a
 * work order lands once every member has, and cannot once one member cannot: an operator's end on
 * it decides nothing, since its members can still land. Any other item cannot land while an end
 * holds on it. A member already on the walk closes a cycle of links and reads `open`; whether a
 * wait can ever be met past a cycle is `readCondition`'s.
 */
export async function readLanded(store: WorkOrderStore, item: WorkflowItem): Promise<Landed> {
  return landedOn({ store, walking: new Set() }, item);
}

/**
 * The items `item` has yet to land through: itself and, for a work order, its parts at any
 * depth, but for those with a merge on record. A merge recorded on one of them can change what
 * `readLanded` says, because this is the same walk.
 */
export async function readUnmerged(
  store: WorkOrderStore,
  item: WorkflowItem
): Promise<WorkflowItem[]> {
  const unmerged = new Map<string, WorkflowItem>();
  await landedOn({ store, walking: new Set(), unmerged }, item);
  return [...unmerged.values()];
}

async function landedOn(
  walk: Pick<Walk, 'store' | 'walking'> & { unmerged?: Map<string, WorkflowItem> },
  item: WorkflowItem
): Promise<Landed> {
  const { key } = item;
  const facts = await readOwnFacts(walk.store, item.id);
  const { links, merge, end } = facts;
  if (merge === null) walk.unmerged?.set(item.id, item);
  if (merge !== null && !('type' in merge)) return { state: 'landed', why: `${key} has landed` };
  const unread = unreadFact(facts);
  if (unread !== undefined)
    return { state: 'unknown', why: `the ${unread} recorded on ${key} could not be read` };
  const members = membersOf(links, item.id);
  if (members.length === 0)
    return end === null
      ? { state: 'open', why: `${key} is open` }
      : { state: 'cannot', why: `${key} ended without a merge`, ended: item };
  walk.walking.add(item.id);
  const parts: Landed[] = [];
  for (const member of members)
    parts.push(
      walk.walking.has(member.id)
        ? { state: 'open', why: `${member.key} is open` }
        : await landedOn(walk, member)
    );
  walk.walking.delete(item.id);
  return landedThrough(key, parts);
}

/** What of an item's facts does not read, or undefined when each does. */
function unreadFact({
  links,
  merge,
  end,
}: Awaited<ReturnType<typeof readOwnFacts>>): 'merge' | 'link' | 'end' | undefined {
  if (merge !== null && 'type' in merge) return 'merge';
  if (links.some(link => 'type' in link)) return 'link';
  return end !== null && 'type' in end ? 'end' : undefined;
}

/** Whether the work order `key` has landed, from its parts. */
function landedThrough(key: string, parts: readonly Landed[]): Landed {
  const cannot = parts.find(part => part.state === 'cannot');
  if (cannot !== undefined)
    return {
      state: 'cannot',
      why: `${key} cannot land: its part ${cannot.why}`,
      ended: cannot.ended,
    };
  const open = parts.filter(part => part.state === 'open');
  const [first] = open;
  if (first !== undefined)
    return {
      state: 'open',
      why:
        open.length === 1
          ? `${key} is open: its part ${first.why}`
          : `${key} is open: ${String(open.length)} of its parts are, and ${first.why}`,
    };
  const unknown = parts.find(part => part.state === 'unknown');
  return unknown === undefined
    ? { state: 'landed', why: `every part of ${key} has landed` }
    : { state: 'unknown', why: `whether ${key} has landed is unknown: ${unknown.why}` };
}

/**
 * The inverse of `readItemState` and the `depends_on` hold beside it (`readDependsOn`): the
 * items whose state, or whose dependency's state, a change to `itemIds` may change. A change
 * to an item can close or reopen it and, through active `part_of` links, every work order it
 * is a member of however nested; any of those can hold or release a quiet stop on an item
 * with an active `depends_on` to it. So the result is the items reached by walking up
 * `part_of` from `itemIds`, and the items that depend on one of them. A cycle ends the walk
 * where it closes. A link that does not read is passed over: `readItemState` reads its member
 * as `unknown`, which holds nothing, and the item itself is in the result. Change this beside
 * `memberState` and `readDependsOn`, which it inverts.
 */
export async function itemsAffectedBy(
  store: Pick<IWorkflowStore, 'listItemLinks'>,
  itemIds: readonly string[]
): Promise<string[]> {
  const reached = new Set(itemIds);
  const dependents = new Set<string>();
  const walking = [...reached];
  for (let itemId = walking.pop(); itemId !== undefined; itemId = walking.pop())
    for (const link of await store.listItemLinks(itemId, { active: true })) {
      if ('type' in link) continue;
      if (link.kind === 'part_of' && link.from.id === itemId && !reached.has(link.to.id)) {
        reached.add(link.to.id);
        walking.push(link.to.id);
      }
      if (link.kind === 'depends_on' && link.to.id === itemId) dependents.add(link.from.id);
    }
  return [...new Set([...reached, ...dependents])];
}
