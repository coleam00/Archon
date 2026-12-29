/**
 * What the forge last said of each pull request a condition waits for
 * (`remote_agent_pull_request_reads`): one row per awaited pull request, so conditions that wait
 * for the same one share a read, and processes share when it may be read again. The hold
 * judgement reads the rows (`holds.ts`); a host pass fills them outside every lock
 * (`readAwaitedPullRequests`), and so does setting a condition, from a read it made before.
 */
import type { PullRequestRead } from '@archon/workflows/hold-condition';
import type { PullRequestAnswer } from '@archon/workflows/pull-request-read';
import type { DuePullRequest } from '@archon/workflows/resource-start-store';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import { readUnmerged } from '@archon/workflows/work-order';
import { isTemporaryForgeFailure, nextBackoff } from '../workflows/observe-read';
import { getDatabase, pool } from './connection';
import { itemsOfChange, readChange } from './item-changes';
import type { TransactionQuery } from './resource-slots';
import { toHydratedTimestamp, toIsoTimestamp } from './timestamps';
import { workOrderStoreOnce } from './work-order-store';

/** How often one pull request is read while its forge answers. */
const READ_SECONDS = 60;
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

/**
 * Write what a read found. A failure keeps the last answer, and nothing takes back a merge: an
 * answer that was read before the merge can be written after it.
 */
export async function writePullRequestRead(
  query: TransactionQuery,
  pullRequest: string,
  answer: PullRequestAnswer,
  now: Date
): Promise<void> {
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
  await query(
    `INSERT INTO remote_agent_pull_request_reads
       (pull_request, url, state, failure_kind, failure, failures, asks_since, read_at, next_read_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (pull_request) DO UPDATE SET url = excluded.url, state = excluded.state,
       failure_kind = excluded.failure_kind, failure = excluded.failure,
       failures = excluded.failures, asks_since = excluded.asks_since,
       read_at = excluded.read_at, next_read_at = excluded.next_read_at
     WHERE remote_agent_pull_request_reads.state IS NULL
        OR remote_agent_pull_request_reads.state <> 'merged' OR excluded.state = 'merged'`,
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
}

/** What is awaited now: each pull request, the project to read it as, and whether an item needs its merge. */
type AwaitedSet = Map<string, { projectKey: string; byItem: boolean }>;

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
  const add = (pullRequest: string, projectKey: string, byItem: boolean): void => {
    const known = awaited.get(pullRequest);
    awaited.set(pullRequest, {
      projectKey: known?.projectKey ?? projectKey,
      byItem: byItem || known?.byItem === true,
    });
  };
  const store = workOrderStoreOnce(query);
  for (const { project_key: projectKey, pull_request, id, key, title } of conditions.rows) {
    if (pull_request !== null) add(pull_request, projectKey, false);
    if (id === null) continue;
    for (const item of await readUnmerged(store, { id, projectKey, key, title })) {
      const change = await readChange(query, item.id);
      if (change !== null && !('type' in change)) add(change.change, projectKey, true);
    }
  }
  return awaited;
}

/** See `IResourceStartStore.duePullRequests`. */
export async function duePullRequests(now: Date): Promise<DuePullRequest[]> {
  const { awaited, rows } = await getDatabase().withTransaction(
    async query => ({
      awaited: await readAwaited(query),
      rows: (await query<ReadRow>('SELECT * FROM remote_agent_pull_request_reads')).rows,
    }),
    { readOnly: true }
  );
  for (const row of rows)
    if (!awaited.has(row.pull_request))
      await pool.query('DELETE FROM remote_agent_pull_request_reads WHERE pull_request = $1', [
        row.pull_request,
      ]);
  const reads = new Map(rows.map(row => [row.pull_request, row]));
  return [...awaited].flatMap(([pullRequest, { projectKey, byItem }]) => {
    const row = reads.get(pullRequest);
    // A merge is final, so it is read again only for an item it is not recorded on yet.
    const settled = row?.state === 'merged' && !byItem;
    const waits = row !== undefined && toHydratedTimestamp(row.next_read_at) > now;
    return settled || waits ? [] : [{ pullRequest, projectKey }];
  });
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
): Promise<WorkflowItem[]> {
  return getDatabase().withTransaction(async query => {
    await writePullRequestRead(query, pullRequest, answer, now);
    return 'failure' in answer ? [] : itemsOfChange(query, [pullRequest, answer.url]);
  });
}
