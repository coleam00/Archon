/**
 * Starting a workflow when something new needs someone: the look each attention rule takes at the
 * attention list, and when a process takes one.
 *
 * A look reads the list, compares it with what the rule remembers (`IAttentionRuleStore`) and
 * records one start for everything that waits, unless a start of the rule is still at work or its
 * gap is not over. What the rule remembers is written against the revision it was read at, and a
 * start in the same write, so two processes that see one change record one start. The rule's file is
 * read again just before, so a rule removed since the process read it starts nothing.
 *
 * Nothing polls: a process looks when the attention signal moved or a gap ended, and with no rule to
 * follow it holds no subscription and never reads the list.
 */
import { isDeepStrictEqual } from 'node:util';
import { currentProcessOwner } from '@archon/paths/process-owner';
import { shellWord } from '@archon/paths/shell-word';
import {
  readableRuns,
  readAttentionList,
  type AttentionList,
  type AttentionQueueItem,
  type AttentionQueueSource,
} from '@archon/workflows/attention-queue';
import { isInAttentionScope } from '@archon/workflows/attention-query';
import { workBehind, type WorkBehindItem } from '@archon/workflows/work-behind-item';
import { readRootRun } from '@archon/workflows/item-of-run';
import type { ProjectRef } from '@archon/workflows/project-ref';
import { readRecordedStart, type RecordedStart } from '@archon/workflows/recorded-starts';
import {
  compareCodeUnits,
  type StartBindingInspection,
} from '@archon/workflows/resource-start-store';
import {
  splitAttentionRead,
  type AttentionRead,
} from '@archon/workflows/schemas/attention-degraded';
import type { AttentionChange } from '@archon/workflows/schemas/attention-trigger';
import { readRunTimer, type RunTimer } from '@archon/workflows/schemas/item-role';
import { OWED_START_BINDING_STATUSES, startCause } from '@archon/workflows/schemas/resource-start';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import {
  AttentionRuleMovedError,
  type AttentionRuleEntry,
  type AttentionRuleMemory,
  type AttentionStartGuard,
} from '@archon/workflows/schemas/attention-rule';
import { executionClaim, type AttentionSignal, type IWorkflowStore } from '@archon/workflows/store';
import { MAX_TIMER_MS } from '../db/attention-sequence';
import { isProbedKind } from '../db/attention-wakes';
import {
  isHeldOpen,
  openAttentionLatch,
  readFromRun,
  untilWoken,
} from '../operations/attention-feed-cursor';
import { attentionQueueSource, projectRefForCodebase } from '../operations/attention-queue';
import { registeredProjectForPath } from '../services/codebase-checkout-resolver';
import { failureNews, type RulePass } from './clock-pass';
import { fireBinding } from './fire-binding';
import type { WorkflowHost } from './host-store';
import { type AttentionBinding, getTriggersPath, readWatchedBindings } from './trigger-files';

/** An open attention item of a rule's project, as a look sees it. */
export interface OpenItem {
  entry: Omit<AttentionRuleEntry, 'standing'>;
  /** What a start is told of it. */
  change: AttentionChange;
  /** Whose work it is, to tell the rule's own. */
  work: WorkBehindItem | null;
}

/**
 * `item` as a rule of `project` sees it. It opened when it was paused, and a wait when its deadline
 * passed. One that records no time, as a run whose owner is gone, is told from its next loss by the
 * run's execution claim.
 */
export function openItem(
  item: AttentionQueueItem,
  project: ProjectRef,
  claimOf: (runId: string) => string | null,
  host = currentProcessOwner.host
): OpenItem {
  const openedAt = item.kind === 'overdue_wait' ? item.deadline : item.pausedAt;
  const from = readFromRun(item);
  const claim = openedAt === null && from.runId !== undefined ? claimOf(from.runId) : null;
  return {
    entry: {
      ref: item.ref,
      kind: item.kind,
      openedAt,
      ...(claim === null ? {} : { claim }),
      ...from,
      ...(isProbedKind(item.kind) ? { host } : {}),
    },
    change: {
      kind: item.kind,
      ref: item.ref,
      project: item.project?.key ?? project.key,
      item: item.item?.key ?? null,
    },
    work: workBehind(item),
  };
}

type EntryName = Pick<AttentionRuleEntry, 'ref' | 'kind'>;
const names =
  (a: EntryName) =>
  (b: EntryName): boolean =>
    a.ref === b.ref && a.kind === b.kind;

const isLater = (a: string | null, b: string | null): boolean =>
  a !== null && (b === null || Date.parse(a) > Date.parse(b));

/** Whether `entry` is no opening the rule remembers; a date that moves back is none. */
function isNew(remembered: readonly AttentionRuleEntry[], { entry }: OpenItem): boolean {
  const known = remembered.find(names(entry));
  return (
    known === undefined ||
    isLater(entry.openedAt, known.openedAt) ||
    (entry.claim !== undefined && known.claim !== undefined && entry.claim !== known.claim)
  );
}

/**
 * Whether an entry opened since a rule's file changed at `since`. SQLite keeps some times to the
 * second, so one in that same second counts as opened after: started once too often, never missed.
 */
const openedSince = (openedAt: string | null, since: string): boolean =>
  openedAt !== null && Date.parse(openedAt) >= Math.floor(Date.parse(since) / 1000) * 1000;

/** What a look found beside the open items. */
export interface LookFacts {
  /** The rule's file's change time. */
  since: string;
  /** The open items the rule's own runs and starts brought, which never wait. */
  own: ReadonlySet<OpenItem>;
  /** Whether an entry that is not listed may still be open. */
  isHeld: (entry: AttentionRuleEntry) => boolean;
}

/**
 * What a rule remembers once it saw `listed`: every listed item, and each entry nobody can say is
 * closed. A rule just added, or changed since its last look, starts nothing for an item it had not
 * seen that is not dated since then; what already waited still waits.
 */
export function rememberedAfter(
  memory: Pick<AttentionRuleMemory, 'since' | 'entries'> | null,
  listed: readonly OpenItem[],
  { since, own, isHeld }: LookFacts
): Pick<AttentionRuleMemory, 'since' | 'entries'> {
  const before = memory?.entries ?? [];
  // Later, never different: two machines have files of their own with change times of their own.
  const changed = memory === null || isLater(since, memory.since);
  const entries = listed.map((open): AttentionRuleEntry => {
    const { entry } = open;
    const known = before.find(names(entry));
    if (known === undefined || isNew(before, open)) {
      const unseen = known === undefined && changed && !openedSince(entry.openedAt, since);
      return { ...entry, standing: own.has(open) || unseen ? 'known' : 'waiting' };
    }
    return known;
  });
  const unlisted = before.filter(
    entry => !listed.some(open => names(entry)(open.entry)) && isHeld(entry)
  );
  return {
    since: changed ? since : memory.since,
    // Sorted, so the same entries are stored as the same text.
    entries: [...entries, ...unlisted].sort(
      (a, b) => compareCodeUnits(a.ref, b.ref) || compareCodeUnits(a.kind, b.kind)
    ),
  };
}

/** The entries as a start is owed for them: what one that never ran was told of waits again. */
export function owedAfter(
  entries: readonly AttentionRuleEntry[],
  latest: LatestStart
): readonly AttentionRuleEntry[] {
  if (latest !== 'never_ran') return entries;
  return entries.map(entry =>
    entry.standing === 'handed' ? { ...entry, standing: 'waiting' } : entry
  );
}

/** The entries once a start was told of `told`: what the start before it was told of is settled. */
export function handed(
  entries: readonly AttentionRuleEntry[],
  told: readonly EntryName[]
): AttentionRuleEntry[] {
  return entries.map(entry => {
    if (told.some(names(entry))) return { ...entry, standing: 'handed' };
    return entry.standing === 'handed' ? { ...entry, standing: 'known' } : entry;
  });
}

const isRule = (rule: RunTimer, by: RunTimer | undefined): boolean =>
  by?.sourceInstanceId === rule.sourceInstanceId && by.bindingId === rule.bindingId;

/** Whether `work` is the rule's own: a run it started, a run below, again or instead of one, or a start. */
async function isWorkOf(
  rule: RunTimer,
  work: WorkBehindItem | null,
  store: IWorkflowStore
): Promise<boolean> {
  if (work === null) return false;
  if ('runId' in work) {
    const root = await readRootRun(readableRuns(store), work.runId);
    return root !== null && isRule(rule, readRunTimer(root.metadata));
  }
  if ('requestId' in work) return isWorkOf(rule, await store.findStart(work.requestId), store);
  const receipt = await store.getStartReceipt(work.receiptId);
  const cause = receipt === null ? undefined : startCause(receipt);
  if (cause?.kind === 'restart') return isWorkOf(rule, { runId: cause.runId }, store);
  return cause?.kind === 'timer' && isRule(rule, { ...cause, bindingId: work.bindingId });
}

/** The start of receipt `receiptId`, or the last retry of it. Throws when it does not read. */
async function lastTry(
  receiptId: string,
  bindingId: string,
  store: IWorkflowStore
): Promise<StartBindingInspection | undefined> {
  const receipt = await store.getStartReceipt(receiptId);
  const damaged = receipt?.damagedBindings.find(binding => binding.bindingId === bindingId);
  if (damaged !== undefined)
    throw new Error(`its latest start (receipt ${receiptId}) does not read: ${damaged.error}`);
  const start = receipt?.bindings.find(binding => binding.bindingId === bindingId);
  return start?.retriedBy == null ? start : lastTry(start.retriedBy, bindingId, store);
}

/** How a rule's latest start stands; see `latestStart`. */
type LatestStart = 'at_work' | 'never_ran' | 'over';

/** How a start stands by its record alone; `admitted` is for its run to say. */
function recordedStanding({
  withdrawn,
  replaced,
  requestStatus,
  status,
}: StartBindingInspection): LatestStart | 'admitted' {
  if (withdrawn) return 'over';
  if (replaced !== undefined || requestStatus === 'skipped' || status === 'rejected')
    return 'never_ran';
  if (requestStatus === 'queued' || OWED_START_BINDING_STATUSES.includes(status)) return 'at_work';
  return 'admitted';
}

/**
 * How the rule's latest start stands: `at_work` while it, or any run of the rule, waits or runs;
 * `never_ran` when it was refused and nobody withdrew it, also once a fire by hand replaced it, which
 * was told of nothing; else `over`. Throws when the start or its run does not read, since it may
 * still be at work.
 */
async function latestStart(
  rule: RunTimer,
  latest: AttentionRuleMemory['lastStart'],
  unfinished: readonly AttentionRead<WorkflowRun>[],
  store: IWorkflowStore
): Promise<LatestStart> {
  const { values, degraded } = splitAttentionRead(unfinished);
  if (values.some(run => isRule(rule, readRunTimer(run.metadata)))) return 'at_work';
  const start = latest && (await lastTry(latest.receiptId, rule.bindingId, store));
  if (!start) return 'over';
  const standing = recordedStanding(start);
  if (standing !== 'admitted') return standing;
  const { requestId } = start;
  if (requestId === null) return 'over';
  if (degraded.some(({ runId }) => runId === requestId))
    throw new Error(`its latest run ${requestId} does not read, so it may still run`);
  // A run that ended may be on its way again: restarted, or superseded by one that is.
  const again = (await store.readRunRepair(requestId)) !== null;
  return again || values.some(run => run.id === requestId) ? 'at_work' : 'over';
}

/** A start a look recorded; a drain of `hostId` starts it. */
export interface AttentionStart extends RecordedStart {
  hostId: string;
  /** How many changes it was told of. */
  changes: number;
}

type Look = Pick<RulePass<AttentionStart>, 'started' | 'failures'>;
type LookHost = Pick<WorkflowHost, 'deps' | 'records'>;

/** What every rule of one look reads: its memory was read before, so the list is never the older. */
interface LookReads {
  list: AttentionList;
  unfinished: readonly AttentionRead<WorkflowRun>[];
  claimOf: (runId: string) => string | null;
  now: Date;
}

/** A rule's project and what it remembers, read before the list is. */
interface RuleState {
  project: ProjectRef;
  memory: AttentionRuleMemory | null;
}

/** What makes two reads of a trigger file the same rule. */
const ruleIdentity = ({ file, since, config }: AttentionBinding): string =>
  JSON.stringify([file, since, config]);

/** Whether the triggers directory still holds `rule` as the process read it. */
async function isStillThere(rule: AttentionBinding): Promise<boolean> {
  const { attention } = await readWatchedBindings(getTriggersPath());
  return attention.some(read => ruleIdentity(read) === ruleIdentity(rule));
}

/** One rule's look: the start it recorded, or when to look again with nothing moved. */
async function lookAt(
  host: LookHost,
  rule: AttentionBinding,
  { project, memory }: RuleState,
  { list, unfinished, claimOf, now }: LookReads
): Promise<{ started?: AttentionStart; againAt?: number }> {
  const { store } = host.deps;
  const timer = { sourceInstanceId: rule.sourceInstanceId, bindingId: rule.binding.bindingId };
  const listed = list.items
    .filter(item => isInAttentionScope(item.project, { kind: 'project', project }))
    .map(item => openItem(item, project, claimOf));
  const own = new Set<OpenItem>();
  for (const open of listed)
    if (isNew(memory?.entries ?? [], open) && (await isWorkOf(timer, open.work, store)))
      own.add(open);
  const lastStart = memory?.lastStart ?? null;
  const latest = await latestStart(timer, lastStart, unfinished, store);
  const after = rememberedAfter(memory, listed, {
    since: rule.since.toISOString(),
    own,
    isHeld: entry =>
      isHeldOpen(entry, list) ||
      (entry.host !== undefined && entry.host !== currentProcessOwner.host),
  });
  // Saved apart from the start, so what waits is kept whatever becomes of it.
  const revision = await remember(rule.sourceInstanceId, memory, after, store);
  // Stored only with the next start: until then a retry or a withdrawal of a start that never ran
  // still settles what it was told of.
  const owed = owedAfter(after.entries, latest);
  const owedNow = owed.filter(({ standing }) => standing === 'waiting');
  const waiting = listed.filter(({ entry }) => owedNow.some(names(entry)));
  if (waiting.length === 0 || latest === 'at_work') return {};
  const gapMs = rule.attention.minIntervalSeconds * 1000;
  const gapEnds = lastStart === null ? 0 : Date.parse(lastStart.at) + gapMs;
  if (gapEnds > now.getTime()) return { againAt: gapEnds };
  // By time, since a file that only failed to read for a moment reads as before and wakes nobody.
  if (!(await isStillThere(rule))) return { againAt: now.getTime() + ATTENTION_RETRY_MS };
  const entries = handed(
    owed,
    waiting.map(({ entry }) => entry)
  );
  const told = waiting.map(({ change }) => change);
  return { started: await start(host, rule, told, { expectedRevision: revision, entries }) };
}

/** Write what the rule remembers when a look changed it; the revision it then has. */
async function remember(
  sourceInstanceId: string,
  memory: AttentionRuleMemory | null,
  after: Pick<AttentionRuleMemory, 'since' | 'entries'>,
  store: IWorkflowStore
): Promise<number> {
  if (memory !== null && isDeepStrictEqual(after, { since: memory.since, entries: memory.entries }))
    return memory.revision;
  const revision = memory?.revision ?? null;
  if (!(await store.saveAttentionRule(sourceInstanceId, revision, after)))
    throw new AttentionRuleMovedError(sourceInstanceId);
  return (revision ?? 0) + 1;
}

/** Record one start of `rule` that is told of `told`. */
async function start(
  host: LookHost,
  { file, config, attention: { input }, binding: { bindingId, hostId } }: AttentionBinding,
  told: AttentionChange[],
  attentionRule: AttentionStartGuard
): Promise<AttentionStart> {
  const { receiptId } = await fireBinding(host, {
    file,
    config,
    eventInputs: input === undefined ? undefined : { [input]: told },
    attentionRule,
    caller: { kind: 'timer' },
  });
  const recorded = await readRecordedStart(host.deps.store, receiptId, bindingId);
  return { ...recorded, hostId, changes: told.length };
}

/** The list, and the runs read before it: a claim read after could be a later loss's, which it lacks. */
async function lookReads(
  store: IWorkflowStore,
  queue: AttentionQueueSource,
  now: Date
): Promise<LookReads> {
  const unfinished = await store.listUnfinishedRuns();
  const claims = new Map(
    splitAttentionRead(unfinished).values.map(run => [run.id, executionClaim(run.metadata)])
  );
  const list = await readAttentionList(queue, {
    scope: { kind: 'all' },
    labels: {},
    order: { by: 'age' },
  });
  return { list, unfinished, claimOf: id => claims.get(id) ?? null, now };
}

/** How long after a look that failed, or did not find its rule, the next one comes at the latest. */
export const ATTENTION_RETRY_MS = 60_000;

/** The attention rules one process follows. */
export interface AttentionRules {
  /** Follow `rules`, the attention rules of the triggers directory as read now, in place of the last. */
  follow(rules: readonly AttentionBinding[]): void;
  /** Resolves when a look is due, or once `until` aborts. */
  due(until: AbortSignal): Promise<void>;
  /** Look at every followed rule once. It never throws: what went wrong is among `failures`. */
  look(now?: Date): Promise<RulePass<AttentionStart>>;
  /** End the subscription. Call it once nothing looks any more. */
  stop(): Promise<void>;
}

/**
 * Follow attention rules on the hosts the caller drains (`drains`), as for a clock rule
 * (`clock-pass`). `signal` wakes the next look; a process that looks once gives none.
 */
export async function attentionRules(
  host: LookHost,
  drains: (hostId: string) => boolean,
  signal: AttentionSignal | undefined
): Promise<AttentionRules> {
  const { store } = host.deps;
  const queue = attentionQueueSource(store, host.records.isolation);
  // Marked by a change of the rules too, so it is open while the signal is not subscribed to.
  const latch = await openAttentionLatch(undefined);
  let rules: readonly AttentionBinding[] = [];
  let followed = JSON.stringify([]);
  let againAt: number | undefined;
  let unsubscribe: (() => Promise<void>) | undefined;

  const stop = async (): Promise<void> => {
    const end = unsubscribe;
    unsubscribe = undefined;
    await end?.();
  };

  const again = (at: number): void => {
    againAt = Math.min(againAt ?? at, at);
  };

  const news = failureNews();

  const fail = (look: Look, { file }: AttentionBinding, error: unknown, now: Date): void => {
    look.failures.push({ file, error: `starts nothing: ${(error as Error).message}` });
    again(now.getTime() + ATTENTION_RETRY_MS);
  };

  /** Run `each` for every one of `looking`, and report each one it fails for. */
  const forEachRule = async (
    looking: Iterable<AttentionBinding>,
    look: Look,
    now: Date,
    each: (rule: AttentionBinding) => Promise<void>
  ): Promise<void> => {
    for (const rule of looking) {
      try {
        await each(rule);
      } catch (error) {
        // Another process was first, so what this one read is old: look again at once.
        if (error instanceof AttentionRuleMovedError) latch.mark();
        else fail(look, rule, error, now);
      }
    }
  };

  const lookAtAll = async (now: Date, look: Look): Promise<void> => {
    const states = new Map<AttentionBinding, RuleState>();
    await forEachRule(rules, look, now, async rule => {
      const project = await projectOf(rule, host);
      const memory = await store.readAttentionRule(rule.sourceInstanceId);
      states.set(rule, { project, memory });
    });
    if (states.size === 0) return;
    let reads: LookReads;
    try {
      reads = await lookReads(store, queue, now);
    } catch (error) {
      for (const rule of states.keys()) fail(look, rule, error, now);
      return;
    }
    await forEachRule(states.keys(), look, now, async rule => {
      const state = states.get(rule);
      if (state === undefined) return;
      const { started, againAt: due } = await lookAt(host, rule, state, reads);
      if (started !== undefined) look.started.push(started);
      if (due !== undefined) again(due);
    });
  };

  return {
    follow: read => {
      const mine = read.filter(({ binding }) => drains(binding.hostId));
      const now = JSON.stringify(mine.map(ruleIdentity));
      if (now === followed) return;
      rules = mine;
      followed = now;
      latch.mark();
    },
    due: until =>
      untilWoken(
        [latch.moved, until],
        againAt === undefined
          ? undefined
          : Math.min(Math.max(againAt - Date.now(), 0), MAX_TIMER_MS)
      ),
    look: async (now = new Date()) => {
      const look: Look = { started: [], failures: [] };
      // Before the read, so a move during it counts.
      latch.clear();
      againAt = undefined;
      if (rules.length === 0) await stop();
      else {
        try {
          unsubscribe ??= await signal?.(latch.mark);
        } catch (error) {
          // Nothing would wake the next look, so it comes by time and subscribes again.
          for (const rule of rules) fail(look, rule, error, now);
        }
        await lookAtAll(now, look);
      }
      return { ...look, news: news(look.failures) };
    },
    stop,
  };
}

/** Why an attention rule whose checkout is no project starts nothing, and what changes that. */
export const unregisteredCheckout = (cwd: string): { problem: string; fix: string } => ({
  problem: `its checkout ${cwd} is not a registered project, and an attention rule is about one project`,
  fix: `archon project add --path ${shellWord(cwd)}`,
});

/** The project a rule's workflow starts in. Not one until its checkout is registered. */
async function projectOf(rule: AttentionBinding, { records }: LookHost): Promise<ProjectRef> {
  const { cwd } = rule.binding.launch;
  const codebase = await registeredProjectForPath(cwd, records.codebases);
  if (codebase === null) {
    const { problem, fix } = unregisteredCheckout(cwd);
    throw new Error(`${problem}. Fix: ${fix}`);
  }
  return projectRefForCodebase(codebase);
}
