/**
 * Derived seat items with no run holding them (#6028): read-only projections built on
 * each queue read from persisted facts (links, merges, ends, waits, runs) — never stored
 * a second time, and never judging whether a reading passes a threshold (`direction.md
 * §user-owns-policy`).
 */
import { z } from 'zod';
import { nextMemberItemRef, staleReadyItemRef } from './attention-item-refs';
import type { NextMemberReadyQueueItem, ProjectRef, StaleReadyQueueItem } from './attention-queue';
import type { AttentionRead, IdentifiedAttentionDegraded } from './schemas/attention-degraded';
import type { StoredItemWait } from './schemas/item-wait';
import { workflowItemSchema, type WorkflowItem, type WorkflowRun } from './schemas/workflow-run';
import { stateProjectKeySchema } from './state-document-store';

export const nextMemberWaitedOnSchema = z.object({
  itemKey: z.string(),
  status: z.string(),
});

export const nextMemberReadingValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);

export const nextMemberReadyFields = {
  parentItem: workflowItemSchema.optional(),
  waitedOn: z.array(nextMemberWaitedOnSchema),
  reading: z.record(z.string(), nextMemberReadingValueSchema),
  startCommand: z.string().min(1).nullable(),
};

export const staleReadyFields = {
  lastRun: z.object({
    runId: z.string(),
    workflow: z.string(),
    completedAt: z.string(),
  }),
  mergedSiblings: z.array(
    z.object({
      itemKey: z.string(),
      mergedAt: z.string(),
    })
  ),
};

export interface DerivedAttentionProject {
  id: string;
  name: string;
  defaultCwd: string;
}

export interface DerivedAttentionLink {
  from: WorkflowItem;
  to: WorkflowItem;
  kind: 'part_of' | 'depends_on';
  createdAt: string;
}

export interface DerivedAttentionRun {
  id: string;
  itemId: string;
  item?: WorkflowItem;
  workflowName: string;
  status: WorkflowRun['status'];
  completedOutcome: string | null;
  startedAt: string;
  completedAt: string | null;
  stopped: boolean;
}

export interface DerivedAttentionMerge {
  item: WorkflowItem;
  mergedAt: string;
}

export interface DerivedAttentionLinkedBinding {
  projectKey: string;
  sourceWorkflow: string;
  outcome: string;
  linkKind: 'part_of' | 'depends_on';
  holder: 'from' | 'to';
  targetWorkflow: string;
  /** True when the binding supplies target inputs the plain start command cannot carry. */
  suppliesInputs?: boolean;
}

export interface DerivedAttentionFacts {
  links: readonly DerivedAttentionLink[];
  merges: readonly DerivedAttentionMerge[];
  holdingEndItemIds: readonly string[];
  unreadableEndItemIds?: readonly string[];
  degraded?: readonly IdentifiedAttentionDegraded[];
  priorityItemIds: readonly string[];
  stepRuns: readonly DerivedAttentionRun[];
  queuedOrHeldItemIds: readonly string[];
  openAskItemIds: readonly string[];
  openWaits: readonly StoredItemWait[];
  projects: Readonly<Record<string, DerivedAttentionProject>>;
  linkedBindings?: readonly DerivedAttentionLinkedBinding[];
}

export const EMPTY_DERIVED_ATTENTION_FACTS: DerivedAttentionFacts = {
  links: [],
  merges: [],
  holdingEndItemIds: [],
  unreadableEndItemIds: [],
  degraded: [],
  priorityItemIds: [],
  stepRuns: [],
  queuedOrHeldItemIds: [],
  openAskItemIds: [],
  openWaits: [],
  projects: {},
  linkedBindings: [],
};

/**
 * Deterministic positive-integer revision derived from a seat-visible reading fingerprint
 * (31-bit FNV-1a returning >= 1, per #5685), so `revision` changes whenever any reading
 * or waited-on state changes.
 */
export function derivedRevision(fingerprint: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < fingerprint.length; i += 1) {
    hash ^= fingerprint.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) & 0x7fffffff || 1;
}

const shellWord = (text: string): string =>
  /^[\w@%+=:,./-]+$/u.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;

function buildProjectRef(
  projectKey: string,
  codebase: DerivedAttentionProject | undefined
): ProjectRef | null {
  const parsed = stateProjectKeySchema.safeParse(projectKey);
  if (!parsed.success) return null;
  return {
    key: parsed.data,
    codebaseId: codebase?.id ?? null,
    name: codebase?.name ?? parsed.data.slice(parsed.data.lastIndexOf('/') + 1),
  };
}

function latestIso(timestamps: readonly (string | null | undefined)[]): string | null {
  let best: string | null = null;
  let bestMs = -Infinity;
  for (const ts of timestamps) {
    if (!ts) continue;
    const ms = Date.parse(ts);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      best = ts;
    }
  }
  return best;
}

interface IndexedFacts {
  mergedIds: Set<string>;
  holdingEndIds: Set<string>;
  unreadableEndIds: Set<string>;
  priorityIds: Set<string>;
  queuedOrHeldIds: Set<string>;
  openAskIds: Set<string>;
  runsByItem: Map<string, DerivedAttentionRun[]>;
  partOfByFrom: Map<string, DerivedAttentionLink[]>;
  partOfByTo: Map<string, DerivedAttentionLink[]>;
  depsByFrom: Map<string, DerivedAttentionLink[]>;
  waitsByItem: Map<string, StoredItemWait[]>;
  itemsById: Map<string, WorkflowItem>;
}

function indexFacts(facts: DerivedAttentionFacts): IndexedFacts {
  const itemsById = new Map<string, WorkflowItem>();
  const runsByItem = new Map<string, DerivedAttentionRun[]>();
  const partOfByFrom = new Map<string, DerivedAttentionLink[]>();
  const partOfByTo = new Map<string, DerivedAttentionLink[]>();
  const depsByFrom = new Map<string, DerivedAttentionLink[]>();
  const waitsByItem = new Map<string, StoredItemWait[]>();
  const push = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
    const list = map.get(key);
    if (list === undefined) map.set(key, [value]);
    else list.push(value);
  };
  for (const merge of facts.merges) itemsById.set(merge.item.id, merge.item);
  for (const link of facts.links) {
    itemsById.set(link.from.id, link.from);
    itemsById.set(link.to.id, link.to);
    if (link.kind === 'part_of') {
      push(partOfByFrom, link.from.id, link);
      push(partOfByTo, link.to.id, link);
    } else {
      push(depsByFrom, link.from.id, link);
    }
  }
  for (const run of facts.stepRuns) {
    push(runsByItem, run.itemId, run);
    if (run.item !== undefined) itemsById.set(run.item.id, run.item);
  }
  for (const wait of facts.openWaits) push(waitsByItem, wait.itemId, wait);
  return {
    mergedIds: new Set(facts.merges.map(m => m.item.id)),
    holdingEndIds: new Set(facts.holdingEndItemIds),
    unreadableEndIds: new Set(facts.unreadableEndItemIds ?? []),
    priorityIds: new Set(facts.priorityItemIds),
    queuedOrHeldIds: new Set(facts.queuedOrHeldItemIds),
    openAskIds: new Set(facts.openAskItemIds),
    runsByItem,
    partOfByFrom,
    partOfByTo,
    depsByFrom,
    waitsByItem,
    itemsById,
  };
}

function hasLiveOrPendingWork(itemId: string, idx: IndexedFacts): boolean {
  if (idx.queuedOrHeldIds.has(itemId) || idx.openAskIds.has(itemId)) return true;
  const runs = idx.runsByItem.get(itemId) ?? [];
  return runs.some(r => r.status === 'pending' || r.status === 'running' || r.status === 'paused');
}

function closeStatus(itemId: string, idx: IndexedFacts): 'merged' | 'ended' | 'open' | 'unknown' {
  if (idx.mergedIds.has(itemId)) return 'merged';
  if (idx.holdingEndIds.has(itemId)) return 'ended';
  if (idx.unreadableEndIds.has(itemId)) return 'unknown';
  return 'open';
}

export interface IDerivedAttentionStore {
  listDerivedAttentionFacts(): Promise<DerivedAttentionFacts>;
}

interface NextMemberInputs {
  partOf: readonly DerivedAttentionLink[];
  parentItem: WorkflowItem | undefined;
  depEntries: { itemKey: string; status: string; createdAt: string }[];
  relevantWaits: readonly StoredItemWait[];
  siblings: readonly DerivedAttentionLink[];
  landedSiblings: readonly DerivedAttentionLink[];
}

function itemWaitsForNextMember(
  itemId: string,
  parentItem: WorkflowItem | undefined,
  idx: IndexedFacts
): StoredItemWait[] {
  const itemWaits = idx.waitsByItem.get(itemId) ?? [];
  const parentWaits = parentItem ? (idx.waitsByItem.get(parentItem.id) ?? []) : [];
  return [...itemWaits, ...parentWaits];
}

function collectNextMemberInputs(item: WorkflowItem, idx: IndexedFacts): NextMemberInputs | null {
  if (
    idx.mergedIds.has(item.id) ||
    idx.holdingEndIds.has(item.id) ||
    idx.unreadableEndIds.has(item.id)
  ) {
    return null;
  }
  if (hasLiveOrPendingWork(item.id, idx) || (idx.runsByItem.get(item.id)?.length ?? 0) > 0) {
    return null;
  }
  const partOf = idx.partOfByFrom.get(item.id) ?? [];
  const deps = idx.depsByFrom.get(item.id) ?? [];
  if (partOf.length === 0 && deps.length === 0) return null;
  const depEntries = deps.map(link => ({
    itemKey: link.to.key,
    status: closeStatus(link.to.id, idx),
    createdAt: link.createdAt,
  }));
  const parentItem = partOf[0]?.to;
  const relevantWaits = itemWaitsForNextMember(item.id, parentItem, idx);
  // An unreadable end cannot prove a predecessor closed, so the item is not ready yet.
  if (depEntries.some(dep => dep.status === 'unknown')) return null;
  if (depEntries.some(dep => dep.status === 'open') && relevantWaits.length === 0) return null;
  const siblings = parentItem ? (idx.partOfByTo.get(parentItem.id) ?? []) : [];
  const landedSiblings = siblings.filter(link => closeStatus(link.from.id, idx) === 'merged');
  return { partOf, parentItem, depEntries, relevantWaits, siblings, landedSiblings };
}

interface BindingTarget {
  workflow: string;
  suppliesInputs: boolean;
}

/** The target workflow one binding makes ready, or null when its member has not completed. */
function bindingTarget(
  binding: DerivedAttentionLinkedBinding,
  item: WorkflowItem,
  facts: DerivedAttentionFacts,
  idx: IndexedFacts
): BindingTarget | null {
  if (binding.projectKey !== item.projectKey) return null;
  for (const link of facts.links) {
    if (link.kind !== binding.linkKind) continue;
    const holderId = binding.holder === 'from' ? link.from.id : link.to.id;
    if (holderId !== item.id) continue;
    const memberId = binding.holder === 'from' ? link.to.id : link.from.id;
    const completed = (idx.runsByItem.get(memberId) ?? []).some(
      run =>
        run.status === 'completed' &&
        run.workflowName === binding.sourceWorkflow &&
        run.completedOutcome === binding.outcome
    );
    if (completed) {
      return { workflow: binding.targetWorkflow, suppliesInputs: binding.suppliesInputs === true };
    }
  }
  return null;
}

/** The single unambiguous target a completed linked run makes ready, or null. */
function resolveNextMemberWorkflow(
  item: WorkflowItem,
  facts: DerivedAttentionFacts,
  idx: IndexedFacts
): string | null {
  const targets = new Set<string>();
  let suppliesInputs = false;
  for (const binding of facts.linkedBindings ?? []) {
    const target = bindingTarget(binding, item, facts, idx);
    if (target === null) continue;
    targets.add(target.workflow);
    if (target.suppliesInputs) suppliesInputs = true;
  }
  // A plain command cannot carry inputs, so one input-bearing match keeps it null.
  if (targets.size !== 1 || suppliesInputs) return null;
  return [...targets][0] ?? null;
}

function buildNextMemberReady(
  item: WorkflowItem,
  facts: DerivedAttentionFacts,
  idx: IndexedFacts,
  nowMs: number
): NextMemberReadyQueueItem | null {
  const inputs = collectNextMemberInputs(item, idx);
  if (inputs === null) return null;
  const { partOf, parentItem, depEntries, relevantWaits, siblings, landedSiblings } = inputs;
  const waitedOn = [
    ...depEntries.map(({ itemKey, status }) => ({ itemKey, status })),
    ...relevantWaits.map(wait => ({
      itemKey: wait.itemId === item.id ? item.key : (parentItem?.key ?? item.key),
      status: `waiting:${wait.event}`,
    })),
  ];
  const reading: Record<string, string | number | boolean | null> = {
    predecessorCount: depEntries.length,
    closedPredecessorCount: depEntries.filter(d => d.status === 'merged' || d.status === 'ended')
      .length,
    openPredecessorCount: depEntries.filter(d => d.status === 'open').length,
    unknownPredecessorCount: depEntries.filter(d => d.status === 'unknown').length,
    siblingCount: siblings.length,
    landedSiblingCount: landedSiblings.length,
    openWaitCount: relevantWaits.length,
    overdueWaitCount: relevantWaits.filter(wait => Date.parse(wait.deadlineAt) <= nowMs).length,
  };
  const projectInfo = facts.projects[item.projectKey];
  const project = buildProjectRef(item.projectKey, projectInfo);
  const priority = idx.priorityIds.has(item.id);
  const cwdFlag = projectInfo ? ` --cwd ${shellWord(projectInfo.defaultCwd)}` : '';
  const workflow = resolveNextMemberWorkflow(item, facts, idx);
  const startCommand =
    workflow === null
      ? null
      : `archon workflow run ${shellWord(workflow)} --item ${shellWord(item.key)}${cwdFlag}`;
  const revision = derivedRevision(
    JSON.stringify({
      kind: 'next_member_ready',
      item,
      parentItem: parentItem ?? null,
      project,
      priority,
      waitedOn,
      reading,
      startCommand,
    })
  );
  return {
    kind: 'next_member_ready',
    ref: nextMemberItemRef(item.id),
    project,
    item,
    priority,
    revision,
    labels: {},
    pausedAt: latestIso([
      ...relevantWaits.map(wait => wait.openedAt),
      ...partOf.map(link => link.createdAt),
      ...depEntries.map(dep => dep.createdAt),
    ]),
    ...(parentItem === undefined ? {} : { parentItem }),
    waitedOn,
    reading,
    startCommand,
  };
}

function buildStaleReady(
  item: WorkflowItem,
  facts: DerivedAttentionFacts,
  idx: IndexedFacts
): StaleReadyQueueItem | null {
  if (
    idx.mergedIds.has(item.id) ||
    idx.holdingEndIds.has(item.id) ||
    idx.unreadableEndIds.has(item.id)
  ) {
    return null;
  }
  if (hasLiveOrPendingWork(item.id, idx)) return null;
  const lastRun = idx.runsByItem.get(item.id)?.at(-1);
  if (
    lastRun === undefined ||
    lastRun.status !== 'completed' ||
    lastRun.completedAt === null ||
    lastRun.completedOutcome === 'failed' ||
    lastRun.stopped
  ) {
    return null;
  }
  const completedMs = Date.parse(lastRun.completedAt);
  if (!Number.isFinite(completedMs)) return null;

  const parentIds = new Set((idx.partOfByFrom.get(item.id) ?? []).map(link => link.to.id));
  const mergedSiblings = facts.merges
    .filter(merge => {
      if (merge.item.id === item.id || parentIds.has(merge.item.id)) return false;
      if (merge.item.projectKey !== item.projectKey) return false;
      const mergedMs = Date.parse(merge.mergedAt);
      return Number.isFinite(mergedMs) && mergedMs > completedMs;
    })
    .map(merge => ({ itemKey: merge.item.key, mergedAt: merge.mergedAt }))
    .sort((a, b) => a.mergedAt.localeCompare(b.mergedAt) || a.itemKey.localeCompare(b.itemKey));
  if (mergedSiblings.length === 0) return null;

  const runSummary = {
    runId: lastRun.id,
    workflow: lastRun.workflowName,
    completedAt: lastRun.completedAt,
  };
  const projectInfo = facts.projects[item.projectKey];
  const project = buildProjectRef(item.projectKey, projectInfo);
  const priority = idx.priorityIds.has(item.id);
  const revision = derivedRevision(
    JSON.stringify({
      kind: 'stale_ready',
      item,
      project,
      priority,
      lastRun: runSummary,
      mergedSiblings,
    })
  );
  return {
    kind: 'stale_ready',
    ref: staleReadyItemRef(item.id),
    project,
    item,
    priority,
    revision,
    labels: {},
    pausedAt: latestIso(mergedSiblings.map(sibling => sibling.mergedAt)) ?? lastRun.completedAt,
    lastRun: runSummary,
    mergedSiblings,
  };
}

/** Derive all read-only seat items (`next_member_ready`, `stale_ready`) from persisted facts. */
export function deriveAttentionItems(
  facts: DerivedAttentionFacts,
  now: Date = new Date()
): Array<NextMemberReadyQueueItem | StaleReadyQueueItem> {
  const idx = indexFacts(facts);
  const nowMs = now.getTime();
  const candidates = new Map<string, WorkflowItem>(idx.itemsById);
  for (const run of facts.stepRuns) {
    if (!candidates.has(run.itemId)) {
      const linkItem = facts.links.find(l => l.from.id === run.itemId)?.from;
      if (linkItem) candidates.set(run.itemId, linkItem);
    }
  }
  const items: Array<NextMemberReadyQueueItem | StaleReadyQueueItem> = [];
  const sortedIds = [...candidates.keys()].sort();
  for (const id of sortedIds) {
    const item = candidates.get(id);
    if (!item) continue;
    const nextMember = buildNextMemberReady(item, facts, idx, nowMs);
    if (nextMember !== null) {
      items.push(nextMember);
      continue;
    }
    const stale = buildStaleReady(item, facts, idx);
    if (stale !== null) items.push(stale);
  }
  return items;
}

export interface DerivedAttentionItemStore {
  listDerivedAttentionFacts?: () => Promise<DerivedAttentionFacts>;
}

/** Read persisted facts from `store` and derive seat items with no run holding them. */
export async function derivedAttentionItems(
  store: DerivedAttentionItemStore,
  now: Date = new Date()
): Promise<Array<AttentionRead<NextMemberReadyQueueItem | StaleReadyQueueItem>>> {
  if (store.listDerivedAttentionFacts === undefined) return [];
  const facts = await store.listDerivedAttentionFacts();
  return [...(facts.degraded ?? []), ...deriveAttentionItems(facts, now)];
}
