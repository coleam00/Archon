/**
 * Which attention items a list or count selects and in what order: scope, exact label
 * matches, the sort, and the parsing of a request's text into those.
 */
import type { AttentionQueueCounts } from './attention-counts';
import type { AttentionQueueItem } from './attention-queue';
import type { ProjectRef } from './project-ref';
import { attentionLabelKeySchema, type AttentionLabels } from './schemas/wait-node';

/** Which items a query covers: one project, or the whole install. */
export type AttentionQueueScope = { kind: 'all' } | { kind: 'project'; project: ProjectRef };

/**
 * True when an item's project is in `scope`. Codebase ids decide when both sides have
 * one, so a renamed codebase's older runs, whose frozen storage root keeps the old key,
 * stay in scope. Otherwise keys decide, which is how unregistered projects match.
 */
export function isInAttentionScope(
  project: ProjectRef | null,
  scope: AttentionQueueScope
): boolean {
  if (scope.kind === 'all') return true;
  if (project === null) return false;
  return project.codebaseId !== null && scope.project.codebaseId !== null
    ? project.codebaseId === scope.project.codebaseId
    : project.key === scope.project.key;
}

/** Ordering for a list: oldest pause first, or by one label's value as a plain string. */
export type AttentionQueueOrder = { by: 'age' } | { by: 'label'; key: string };

/** What a count groups by: project, one label's value, or who answered. */
export type AttentionQueueCountBy = {
  [Counts in AttentionQueueCounts as Counts['by']]: Omit<Counts, 'counts'>;
}[AttentionQueueCounts['by']];

export interface AttentionQueueQuery {
  scope: AttentionQueueScope;
  /** Exact label matches; every one must hold. */
  labels: Readonly<AttentionLabels>;
}

const LABEL_PREFIX = 'label:';

function parseLabelSelector(text: string, flag: string): string {
  const key = attentionLabelKeySchema.safeParse(text.slice(LABEL_PREFIX.length));
  if (!key.success) throw new Error(`${flag} '${text}' names an invalid label key`);
  return key.data;
}

/** Parse `--sort`: `age` or `label:<key>`. */
export function parseAttentionQueueOrder(text: string): AttentionQueueOrder {
  if (text === 'age') return { by: 'age' };
  if (text.startsWith(LABEL_PREFIX)) return { by: 'label', key: parseLabelSelector(text, 'sort') };
  throw new Error(`sort must be 'age' or 'label:<key>', got '${text}'`);
}

/** Parse `--count-by`: `project`, `label:<key>` or `answerer`. */
export function parseAttentionQueueCountBy(text: string): AttentionQueueCountBy {
  if (text === 'project') return { by: 'project' };
  if (text === 'answerer') return { by: 'answerer' };
  if (text.startsWith(LABEL_PREFIX))
    return { by: 'label', key: parseLabelSelector(text, 'count-by') };
  throw new Error(`count-by must be 'project', 'label:<key>' or 'answerer', got '${text}'`);
}

/**
 * Parse `--label k=v` filter assignments. The key ends at the first `=`; the value is the
 * rest, and may be empty. A key given twice is refused.
 */
export function parseAttentionLabelPairs(pairs: readonly string[]): AttentionLabels {
  const labels: AttentionLabels = {};
  for (const pair of pairs) {
    const separator = pair.indexOf('=');
    const key = attentionLabelKeySchema.safeParse(separator < 0 ? '' : pair.slice(0, separator));
    if (!key.success) {
      const reason = key.error.issues[0]?.message ?? 'invalid key';
      throw new Error(`Expected a label as key=value, got '${pair}' (${reason})`);
    }
    if (Object.hasOwn(labels, key.data)) throw new Error(`Label '${key.data}' is given twice`);
    labels[key.data] = pair.slice(separator + 1);
  }
  return labels;
}

/** A list or count request as a host receives it, before the host resolves scope. */
export interface AttentionQueueRequestText {
  project?: string;
  all?: boolean;
  labels: readonly string[];
  sort?: string;
  countBy?: string;
  /** Set when the count reads started waits from events, not the items open now. */
  since?: string;
}

/**
 * Parse a list or count request, refusing contradictory parameters. Scope stays with the
 * host: a CLI defaults to its working directory's project, a server to the whole install.
 */
export function parseAttentionQueueRequest(request: AttentionQueueRequestText): {
  labels: AttentionLabels;
  order: AttentionQueueOrder;
  countBy: AttentionQueueCountBy | undefined;
} {
  if (request.project !== undefined && request.all === true)
    throw new Error('Use project or all, not both');
  if (request.sort !== undefined && request.countBy !== undefined)
    throw new Error('Use sort or count-by, not both');
  // An open item has no answer yet, so only a count of started waits can group by it.
  if (request.countBy === 'answerer' && request.since === undefined)
    throw new Error("count-by 'answerer' counts answered waits from events and needs since");
  return {
    labels: parseAttentionLabelPairs(request.labels),
    order: parseAttentionQueueOrder(request.sort ?? 'age'),
    countBy:
      request.countBy === undefined ? undefined : parseAttentionQueueCountBy(request.countBy),
  };
}

/** True when the item carries every one of `labels`, each with exactly that value. */
export function matchesAttentionLabels(
  item: Pick<AttentionQueueItem, 'labels'>,
  labels: Readonly<AttentionLabels>
): boolean {
  return Object.entries(labels).every(
    ([key, value]) => Object.hasOwn(item.labels, key) && item.labels[key] === value
  );
}

/**
 * The install's own kinds, in every scope: they are about no one project. A host's failed
 * drain holds starts of any project on that host. So does an unreadable queued start, which
 * fails every drain of its host and stands for that host's `drain_failed`.
 */
const INSTALL_KINDS: ReadonlySet<AttentionQueueItem['kind']> = new Set([
  'no_waker',
  'unread_trigger_files',
  'overdue_clock',
  'wake_job_failing',
  'event_sources',
  'drain_failed',
  'unreadable_start',
]);

/** An open item, or a started wait read from events, which has no kind. */
type AttentionScoped =
  AttentionQueueItem | (Pick<AttentionQueueItem, 'project' | 'labels'> & { kind?: undefined });

/**
 * An install kind, a failing search for processes ended runs left, or a lost preparation whose
 * binding does not read well enough to name its project: no project's list would show it, and no
 * drain reports it while it is `preparing`.
 */
export function isInstallWide(item: AttentionScoped): boolean {
  if (item.kind === 'preparation_lost')
    return item.project === null && item.start.unread !== undefined;
  if (item.kind === 'processes_left') return item.found.state === 'unreadable';
  return item.kind !== undefined && INSTALL_KINDS.has(item.kind);
}

/** True when an item is in the query's scope and carries its labels. */
export function inQuery(item: AttentionScoped, query: AttentionQueueQuery): boolean {
  return (
    (isInstallWide(item) || isInAttentionScope(item.project, query.scope)) &&
    matchesAttentionLabels(item, query.labels)
  );
}

export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Oldest pause first; a pause that records no time after every timed one. */
export function compareAge(a: AttentionQueueItem, b: AttentionQueueItem): number {
  if (a.pausedAt !== b.pausedAt) {
    if (a.pausedAt === null) return 1;
    if (b.pausedAt === null) return -1;
    return Date.parse(a.pausedAt) - Date.parse(b.pausedAt);
  }
  return compareStrings(a.ref, b.ref);
}

/** The items `query` selects, in `order`. Items without the sort label come last. */
export function selectAttentionQueue(
  items: readonly AttentionQueueItem[],
  query: AttentionQueueQuery & { order: AttentionQueueOrder }
): AttentionQueueItem[] {
  const selected = items.filter(item => inQuery(item, query));
  const { order } = query;
  if (order.by === 'age') return selected.sort(compareAge);
  const labelOf = (item: AttentionQueueItem): string | undefined =>
    Object.hasOwn(item.labels, order.key) ? item.labels[order.key] : undefined;
  return selected.sort((a, b) => {
    const [x, y] = [labelOf(a), labelOf(b)];
    if (x !== y) {
      if (x === undefined) return 1;
      if (y === undefined) return -1;
      return compareStrings(x, y);
    }
    return compareAge(a, b);
  });
}
