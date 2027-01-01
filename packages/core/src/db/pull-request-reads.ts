/**
 * What the forge last said of each pull request read without a run
 * (`remote_agent_pull_request_reads`): each one a condition waits for, and the recorded one of each
 * item with no merge on record and no live step, whose merge no run's end will read. One row per
 * pull request, so all that want the same one share a read, and processes share when it may be
 * read again. The hold judgement reads the rows (`holds.ts`); a host pass fills them outside every
 * lock (`readAwaitedPullRequests`), and so does setting a condition, from a read it made before.
 *
 * `failures`, `asks_since` and the backoff they set are the host's reads alone. A condition is set
 * with its caller's login, so a read that failed there does not say that the host's would.
 */
import type { PullRequestRead } from '@archon/workflows/hold-condition';
import type { PullRequestAnswer } from '@archon/workflows/pull-request-read';
import type { DuePullRequest, PullRequestReadChange } from '@archon/workflows/resource-start-store';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import { readOwnClose, readUnmerged } from '@archon/workflows/work-order';
import { isTemporaryForgeFailure, nextBackoff } from '../workflows/observe-read';
import { getDatabase, pool } from './connection';
import { itemsOfChange, readChange } from './item-changes';
import { liveStepOn } from './item-step';
import type { TransactionQuery } from './resource-slots';
import { toHydratedTimestamp, toIsoTimestamp } from './timestamps';
import { workOrderStoreOnce } from './work-order-store';

/** How often one pull request is read while its forge answers. */
const READ_SECONDS = 60;
/** The least time between two reads of a pull request no condition waits for. */
const LEFT_READ_SECONDS = 60 * 60;
/**
 * How many pull requests no condition waits for one pass reads at most. Reads that recorded no
 * merge in the last `READ_SECONDS`, by any host, count against it, so those stay at this many per
 * `READ_SECONDS`. One that recorded a merge does not count, as its row goes with the item's reason
 * to be read: a backlog of merged pull requests is read at this many per pass, each once.
 */
const LEFT_READS = 2;
/** How many failures in a row need a person, unless the forge says the last one is temporary. */
const ASKING_FAILURES = 3;

/** The columns a judgement reads, all null when there is no row. */
export interface PullRequestReadColumns {
  url: string | null;
  state: string | null;
  failure_kind: string | null;
  failure: string | null;
  asks_since: string | Date | null;
  read_at: string | Date | null;
}
interface ReadRow extends PullRequestReadColumns {
  pull_request: string;
  failures: number;
  next_read_at: string | Date;
}

const STATES = ['open', 'closed', 'merged'] as const;

export function failureOf(
  row: Pick<PullRequestReadColumns, 'failure_kind' | 'failure' | 'asks_since'>
): PullRequestRead['failure'] {
  return row.failure === null
    ? null
    : {
        kind: row.failure_kind ?? 'unknown',
        message: row.failure,
        asks: row.asks_since !== null,
      };
}

export function pullRequestReadOf(row: PullRequestReadColumns): PullRequestRead {
  return {
    url: row.url,
    state: STATES.find(state => state === row.state) ?? null,
    failure: failureOf(row),
    at: row.read_at === null ? null : toIsoTimestamp(row.read_at),
  };
}

/** What `answer` leaves to repair: the read failed, or the merge it shows lacks a fact. */
function failureIn(answer: PullRequestAnswer): { kind: string; message: string } | null {
  if ('failure' in answer) return answer.failure;
  return answer.state === 'merged' && 'failure' in answer.merge ? answer.merge.failure : null;
}

/** Nothing takes back a merge: an answer that was read before the merge can be written after it. */
const KEEPS_A_MERGE = `(remote_agent_pull_request_reads.state IS NULL
        OR remote_agent_pull_request_reads.state <> 'merged' OR excluded.state = 'merged')`;

/** What a host's read that ended in `failure`, or in none, changed since the row `before`. */
function changeSince(
  before: ReadRow | undefined,
  failure: { kind: string } | null,
  asks: boolean
): PullRequestReadChange | null {
  const wasFailing = before !== undefined && before.failures > 0;
  if (failure === null)
    return wasFailing ? { to: 'recovered', kind: before.failure_kind ?? 'unknown' } : null;
  const { kind } = failure;
  if (asks && !before?.asks_since) return { to: 'needs_person', kind };
  return wasFailing ? null : { to: 'failing', kind };
}

/**
 * Write what a host's read found, and say what that changed about how its reads go. A failure
 * keeps the last answer.
 */
async function writePullRequestRead(
  query: TransactionQuery,
  pullRequest: string,
  answer: PullRequestAnswer,
  now: Date
): Promise<PullRequestReadChange | null> {
  const before = (
    await query<ReadRow>('SELECT * FROM remote_agent_pull_request_reads WHERE pull_request = $1', [
      pullRequest,
    ])
  ).rows[0];
  const failure = failureIn(answer);
  const next =
    failure === null
      ? { failures: 0, retryAt: now.getTime() + READ_SECONDS * 1000 }
      : nextBackoff(before?.failures ?? 0, READ_SECONDS, now.getTime());
  const asks =
    failure !== null && next.failures >= ASKING_FAILURES && !isTemporaryForgeFailure(failure);
  const known = 'failure' in answer ? { url: before?.url, state: before?.state } : answer;
  const { rowCount } = await query(
    `INSERT INTO remote_agent_pull_request_reads
       (pull_request, url, state, failure_kind, failure, failures, asks_since, read_at, next_read_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (pull_request) DO UPDATE SET url = excluded.url, state = excluded.state,
       failure_kind = excluded.failure_kind, failure = excluded.failure,
       failures = excluded.failures, asks_since = excluded.asks_since,
       read_at = excluded.read_at, next_read_at = excluded.next_read_at
     WHERE ${KEEPS_A_MERGE}`,
    [
      pullRequest,
      known.url ?? null,
      known.state ?? null,
      failure?.kind ?? null,
      failure?.message ?? null,
      next.failures,
      asks ? toIsoTimestamp(before?.asks_since ?? now) : null,
      now.toISOString(),
      new Date(next.retryAt).toISOString(),
    ]
  );
  return rowCount === 1 ? changeSince(before, failure, asks) : null;
}

/**
 * Write what the read that sets a condition found. It says nothing about the host's login, so it
 * starts, advances and ends no streak: one that failed is shown until the host's own read, which
 * is due at once, and on a pull request the host reads already it changes nothing. An answer is
 * kept, and the host reads within a minute of it, however long it was backing off.
 */
export async function writeSetterRead(
  query: TransactionQuery,
  pullRequest: string,
  answer: PullRequestAnswer,
  now: Date
): Promise<void> {
  const failure = failureIn(answer);
  const known = 'failure' in answer ? null : answer;
  const ofSetter = (column: string): string =>
    `${column} = CASE WHEN remote_agent_pull_request_reads.failures = 0
         THEN excluded.${column} ELSE remote_agent_pull_request_reads.${column} END`;
  await query(
    `INSERT INTO remote_agent_pull_request_reads
       (pull_request, url, state, failure_kind, failure, read_at, next_read_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (pull_request) DO UPDATE SET url = excluded.url, state = excluded.state,
       ${ofSetter('failure_kind')}, ${ofSetter('failure')}, read_at = excluded.read_at,
       next_read_at = CASE
         WHEN excluded.next_read_at < remote_agent_pull_request_reads.next_read_at
         THEN excluded.next_read_at ELSE remote_agent_pull_request_reads.next_read_at END
     WHERE excluded.state IS NOT NULL AND ${KEEPS_A_MERGE}`,
    [
      pullRequest,
      known?.url ?? null,
      known?.state ?? null,
      failure?.kind ?? null,
      failure?.message ?? null,
      now.toISOString(),
      new Date(now.getTime() + (failure === null ? READ_SECONDS * 1000 : 0)).toISOString(),
    ]
  );
}

/**
 * What conditions wait for now: each pull request, the project to read it as, whether an item
 * needs its merge, and whether a condition names it itself.
 */
type AwaitedSet = Map<string, { projectKey: string; byItem: boolean; named: boolean }>;

async function readAwaited(query: TransactionQuery): Promise<AwaitedSet> {
  const conditions = await query<{
    project_key: string;
    pull_request: string | null;
    id: string | null;
    key: string;
    title: string | null;
  }>(
    `SELECT i.project_key, u.pull_request, CAST(a.id AS TEXT) AS id, a.key, a.title
       FROM remote_agent_until_holds u
       JOIN remote_agent_items i ON i.id = u.item_id
       LEFT JOIN remote_agent_items a ON a.id = u.awaited_item_id
      WHERE u.kind IN ('item_landed', 'pull_request_merged')
      ORDER BY u.set_at, u.id`
  );
  const awaited: AwaitedSet = new Map();
  // The oldest condition names the project, so a pull request several projects wait for is
  // read once.
  const add = (pullRequest: string, projectKey: string, by: 'item' | 'name'): void => {
    const known = awaited.get(pullRequest);
    awaited.set(pullRequest, {
      projectKey: known?.projectKey ?? projectKey,
      byItem: by === 'item' || known?.byItem === true,
      named: by === 'name' || known?.named === true,
    });
  };
  const store = workOrderStoreOnce(query);
  for (const { project_key: projectKey, pull_request, id, key, title } of conditions.rows) {
    if (pull_request !== null) add(pull_request, projectKey, 'name');
    if (id === null) continue;
    for (const item of await readUnmerged(store, { id, projectKey, key, title })) {
      const change = await readChange(query, item.id);
      if (change !== null && !('type' in change)) add(change.change, projectKey, 'item');
    }
  }
  return awaited;
}

function dueAwaited(
  awaited: AwaitedSet,
  reads: ReadonlyMap<string, ReadRow>,
  now: Date
): DuePullRequest[] {
  return [...awaited].flatMap(([pullRequest, { projectKey, byItem, named }]) => {
    const row = reads.get(pullRequest);
    // A merge is final, so it is read again only for an item it is not recorded on yet.
    const settled = row?.state === 'merged' && !byItem;
    const waits = row !== undefined && toHydratedTimestamp(row.next_read_at) > now;
    return settled || waits ? [] : [{ pullRequest, projectKey, named }];
  });
}

interface LeftPullRequest {
  change: string;
  project_key: string;
  id: string;
}

/**
 * The recorded pull request of each item with no merge on record and no live step, ended items
 * included. It goes by these facts and not by the stops attention lists: an item whose failed run
 * was abandoned is no stop there, and its pull request can still merge.
 */
async function readLeft(query: TransactionQuery): Promise<readonly LeftPullRequest[]> {
  const { rows } = await query<LeftPullRequest>(
    `SELECT c.change, i.project_key, CAST(i.id AS TEXT) AS id
       FROM remote_agent_item_changes c
       JOIN remote_agent_items i ON i.id = c.item_id
      WHERE NOT EXISTS (SELECT 1 FROM remote_agent_item_merges m WHERE m.item_id = c.item_id)
        AND NOT ${liveStepOn('c.item_id')}
      ORDER BY c.recorded_at, i.id`
  );
  return rows;
}

/**
 * When a left pull request is due (`at`, in ms), and whether its last read still counts against
 * `LEFT_READS`: it was made within `READ_SECONDS`, or a reader took it and has not recorded it.
 * One whose merge was recorded is not left any more, so its read is not among these.
 */
function leftRead(row: ReadRow | undefined, now: number): { at: number; counts: boolean } {
  if (row === undefined) return { at: 0, counts: false };
  const next = toHydratedTimestamp(row.next_read_at).getTime();
  const read = row.read_at === null ? null : toHydratedTimestamp(row.read_at).getTime();
  const slow = read === null ? 0 : read + LEFT_READ_SECONDS * 1000;
  const counts = read === null || slow <= now ? next > now : read + READ_SECONDS * 1000 > now;
  return { at: Math.max(next, slow), counts };
}

/** The left pull requests to read now, longest due first. Those of an ended item are not read. */
async function dueLeft(
  query: TransactionQuery,
  left: readonly LeftPullRequest[],
  reads: ReadonlyMap<string, ReadRow>,
  now: number
): Promise<DuePullRequest[]> {
  const timed = left.map(item => ({ ...item, ...leftRead(reads.get(item.change), now) }));
  const room = LEFT_READS - new Set(timed.flatMap(p => (p.counts ? [p.change] : []))).size;
  const store = workOrderStoreOnce(query);
  const chosen = new Map<string, DuePullRequest>();
  for (const { change, project_key: projectKey, id } of timed
    .filter(({ at }) => at <= now)
    .sort((a, b) => a.at - b.at)) {
    if (chosen.size >= room) break;
    if (chosen.has(change) || (await readOwnClose(store, id)) !== null) continue;
    chosen.set(change, { pullRequest: change, projectKey, named: false });
  }
  return [...chosen.values()];
}

/** See `IResourceStartStore.duePullRequests`. */
export async function duePullRequests(now: Date): Promise<DuePullRequest[]> {
  const { due, unwanted } = await getDatabase().withTransaction(
    async query => {
      const awaited = await readAwaited(query);
      const left = await readLeft(query);
      const { rows } = await query<ReadRow>('SELECT * FROM remote_agent_pull_request_reads');
      const reads = new Map(rows.map(row => [row.pull_request, row]));
      const wanted = new Set([...awaited.keys(), ...left.map(({ change }) => change)]);
      // One a condition waits for too is read at the condition's pace.
      const only = left.filter(({ change }) => !awaited.has(change));
      return {
        due: [
          ...dueAwaited(awaited, reads, now),
          ...(await dueLeft(query, only, reads, now.getTime())),
        ],
        unwanted: rows.filter(row => !wanted.has(row.pull_request)),
      };
    },
    { readOnly: true }
  );
  for (const row of unwanted)
    await pool.query('DELETE FROM remote_agent_pull_request_reads WHERE pull_request = $1', [
      row.pull_request,
    ]);
  return due;
}

/** See `IResourceStartStore.claimPullRequestRead`. */
export async function claimPullRequestRead(pullRequest: string, now: Date): Promise<boolean> {
  const claimed = await pool.query(
    `INSERT INTO remote_agent_pull_request_reads (pull_request, next_read_at) VALUES ($1, $2)
     ON CONFLICT (pull_request) DO UPDATE SET next_read_at = excluded.next_read_at
      WHERE remote_agent_pull_request_reads.next_read_at <= $3`,
    [pullRequest, new Date(now.getTime() + READ_SECONDS * 1000).toISOString(), now.toISOString()]
  );
  return claimed.rowCount === 1;
}

/** See `IResourceStartStore.recordPullRequestRead`. */
export async function recordPullRequestRead(
  pullRequest: string,
  answer: PullRequestAnswer,
  now: Date
): Promise<{ items: WorkflowItem[]; change: PullRequestReadChange | null }> {
  return getDatabase().withTransaction(async query => {
    const change = await writePullRequestRead(query, pullRequest, answer, now);
    const items = 'failure' in answer ? [] : await itemsOfChange(query, [pullRequest, answer.url]);
    return { items, change };
  });
}
