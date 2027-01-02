import { tellOperator } from '@archon/paths/operator-warning';
import { readProviderEventRows } from '@archon/workflows/provider-event-reader';
import { WORKFLOW_ORIGIN_ANCHOR_ID } from './workflow-origin-anchor';
import {
  attentionNoticeDataSchema,
  type AttentionNoticeData,
} from '@archon/workflows/schemas/attention-notice';
import type { IDatabase } from './adapters/types';
/**
 * Database operations for workflow events (lean UI-relevant events).
 *
 * Stores node lifecycle, parallel agent status, artifacts, errors, and every provider
 * event in the engine envelope (`provider_event`).
 *
 * Ordinary observability writes are fire-and-forget. Correctness-critical lifecycle
 * writes use `persistWorkflowEvent` and propagate storage failure to their owner.
 * Read operations also throw on error — callers own the degradation policy.
 */
import { pool, getDatabase, getDialect } from './connection';
import type { QueryResult, SqlDialect } from './adapters/types';
import type { WorkflowEventRow } from '../schemas/workflow-event';
import { createLogger } from '@archon/paths';
import {
  DAG_RESUME_EVENT_TYPES,
  foldDagResumeSnapshot,
} from '@archon/workflows/dag-resume-snapshot';
import {
  type ProviderEventQuery,
  type ProviderEventRecord,
} from '@archon/workflows/schemas/provider-event';
import { toHydratedTimestamp, toIsoTimestamp } from './timestamps';
import { EVENT_DATA_AS_TEXT, runEventsSql } from './run-events-sql';
import type { TransactionQuery } from './resource-slots';
import { sqlInList } from './sql-in-list';
import { storeFailure, UnreadableEventDataError } from './workflow-run-shared';
import {
  PROVIDER_EVENT_ROW_TYPES,
  NODE_STATE_EVENT_TYPES,
  foldActiveNodeIds,
  foldQueuedNodes,
  queuedNodesOf,
  PROVIDER_SLOT_WAIT_EVENT_TYPE,
  type QueuedNode,
  type NodeStateEventType,
  type DagResumeSnapshot,
  type WorkflowEventInput,
  type ObservabilityEventInput,
  type DagUsageEventRow,
  type IWorkflowStore,
  type WorkflowEventType,
} from '@archon/workflows/store';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('db.workflow-events');
  return cachedLog;
}

export type { WorkflowEventRow } from '../schemas/workflow-event';

/**
 * Read a stored event row: `created_at` as ISO 8601 on both dialects, and `data` JSON
 * parsed defensively. A single malformed row must not abort a
 * whole batch — for the dashboard poller that would freeze the cursor and stop
 * all live updates (the same query keeps re-throwing). Bad data degrades to `{}`.
 * The warning carries only the run and row ids: the parser's message quotes the text it
 * choked on, and event data can hold what a person or an agent wrote.
 */
function parseEventRow(row: WorkflowEventRow): WorkflowEventRow {
  return {
    ...row,
    created_at: toIsoTimestamp(row.created_at),
    data: parseEventData(row) as Record<string, unknown>,
  };
}

/** A row's `data`, parsed when the backend returns JSON text; `{}`, logged, when it does not parse. */
function parseEventData(row: { id: string; workflow_run_id: string; data: unknown }): unknown {
  if (typeof row.data !== 'string') return row.data;
  try {
    return JSON.parse(row.data) as unknown;
  } catch {
    getLog().warn(
      { eventId: row.id, runId: row.workflow_run_id },
      'db.workflow_event_data_parse_failed'
    );
    tellOperator(
      `Run ${row.workflow_run_id} has events whose data cannot be read; they are shown without it.`
    );
    return {};
  }
}

export type { WorkflowEventInput } from '@archon/workflows/store';

/**
 * A query function scoped to a specific connection — either the module-level
 * `pool` or a transaction-scoped query from `IDatabase.withTransaction`. The row
 * type is unused (INSERT returns none), so it is fixed to `unknown` rather than
 * generic, which lets a generic transaction query be passed directly.
 */
type EventInsertQuery = (sql: string, params?: unknown[]) => Promise<QueryResult<unknown>>;

/**
 * An event's `created_at`, taken at insert time, to the millisecond, on the app clock that
 * rulings and ask closes use, so an item's answer timeline orders them within one second.
 * SQLite's column default keeps only seconds, and PostgreSQL's NOW() is the transaction's
 * start. Order within a run is still `event_order`.
 */
function eventCreatedAt(dialect: SqlDialect): string {
  return dialect.timestamp(new Date());
}

/**
 * Insert one workflow-event row via `query` and THROW on failure. This is the
 * single source of truth for the event columns and dialect UUID; the autocommit
 * writers below queue it in run order, while callers that
 * need the write to be atomic with another mutation (a resume or wait CAS) pass a
 * transaction-scoped query so a failed event write rolls back the enclosing UPDATE
 * instead of leaving a transition with no audit trail.
 */
export async function insertWorkflowEvent(
  query: EventInsertQuery,
  data: WorkflowEventInput
): Promise<void> {
  const dialect = getDialect();
  const id = dialect.generateUuid();
  await query(
    `INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, step_index, step_name, data, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      data.workflow_run_id,
      data.event_type,
      data.step_index ?? null,
      data.step_name ?? null,
      JSON.stringify(data.data ?? {}),
      eventCreatedAt(dialect),
    ]
  );
}

/**
 * Create a workflow event. Fire-and-forget - never throws.
 */
export async function createWorkflowEvent(data: ObservabilityEventInput): Promise<void> {
  try {
    await persistWorkflowEvent(data);
  } catch (error) {
    getLog().error(
      {
        err: error as Error,
        eventType: data.event_type,
        runId: data.workflow_run_id,
        stepName: data.step_name,
        // A lost provider event leaves a hole in its attempt's `seq`; name it.
        ...(data.event_type === 'provider_event'
          ? { attemptId: data.data?.attemptId, seq: data.data?.seq }
          : {}),
      },
      'db.workflow_event_create_failed'
    );
    tellOperator(
      `A '${data.event_type}' event of run ${data.workflow_run_id} was not recorded: ${(error as Error).message}`
    );
    // Fire-and-forget: never throw
  }
}

/**
 * Tail of each run's pending autocommit event writes. On PostgreSQL each `pool.query`
 * can run on its own connection, so two writes issued back to back commit, and draw
 * `created_at` and `event_order`, in whichever order their backends finish. Chaining a
 * run's writes makes them commit in the order they were issued. The tail is taken when
 * the writer is called, not after an await, or the race moves into the queue.
 * Ordering holds within one process. Transactional `insertWorkflowEvent` callers
 * commit with their own mutation and do not join the chain.
 */
const runWriteTails = new Map<string, Promise<unknown>>();

function inRunOrder<T>(runId: string, write: () => Promise<T>): Promise<T> {
  const result = (runWriteTails.get(runId) ?? Promise.resolve()).then(write);
  const release = (): void => {
    if (runWriteTails.get(runId) === tail) runWriteTails.delete(runId);
  };
  // A failed write rejects its own caller but must not block the run's later writes.
  const tail = result.then(release, release);
  runWriteTails.set(runId, tail);
  return result;
}

/** Persist a correctness-critical event and propagate storage errors to the caller. */
export function persistWorkflowEvent(data: WorkflowEventInput): Promise<void> {
  return inRunOrder(data.workflow_run_id, () =>
    insertWorkflowEvent((sql, params) => pool.query(sql, params), data)
  );
}

/**
 * Persist a correctness-critical start while the owning run is running, or while it is
 * paused when the caller already owns deterministic work that must finish through that
 * pause. This is one conditional INSERT rather than a SELECT followed by an INSERT: on
 * SQLite, a plain cancellation query can otherwise join the claim's open transaction
 * between those two statements. PostgreSQL additionally locks the selected run row, so
 * its concurrent cancellation UPDATE observes the same claim order. `liveAttemptEventId` adds
 * the condition `IWorkflowStore` describes.
 */
export async function persistWorkflowEventIfRunning(
  data: WorkflowEventInput,
  options?: { allowPaused?: boolean; liveAttemptEventId?: string }
): Promise<{ persisted: boolean }> {
  const lock = getDialect().rowLock();
  const statusPredicate =
    options?.allowPaused === true ? "status IN ('running', 'paused')" : "status = 'running'";
  const params: unknown[] = [
    getDialect().generateUuid(),
    data.workflow_run_id,
    data.event_type,
    data.step_index ?? null,
    data.step_name ?? null,
    JSON.stringify(data.data ?? {}),
    eventCreatedAt(getDialect()),
  ];
  let attemptPredicate = '';
  if (options?.liveAttemptEventId !== undefined) {
    params.push(options.liveAttemptEventId, data.step_name ?? null);
    attemptPredicate = ` AND $8 = (
       SELECT e.id FROM remote_agent_workflow_events e
       WHERE e.workflow_run_id = $2 AND e.step_name = $9
         AND e.event_type IN (${sqlInList(params, NODE_STATE_EVENT_TYPES)})
       ORDER BY COALESCE(e.event_order, 0) DESC, e.created_at DESC, e.id DESC LIMIT 1)`;
  }
  const insert = (query: EventInsertQuery): Promise<QueryResult<unknown>> =>
    query(
      `INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, step_index, step_name, data, created_at)
     SELECT $1, $2, $3, $4, $5, $6, $7
     FROM remote_agent_workflow_runs
     WHERE id = $2 AND ${statusPredicate}${attemptPredicate}${lock}`,
      params
    );
  const result = await inRunOrder(data.workflow_run_id, () =>
    attemptPredicate === ''
      ? insert((sql, values) => pool.query(sql, values))
      : getDatabase().withTransaction(async query => {
          // The insert must be a statement of its own after the lock. Every event insert holds
          // its run's row through the foreign key, so the lock waits for a row that ends the
          // attempt, and on PostgreSQL only a later statement's snapshot sees that row.
          await query(`SELECT id FROM remote_agent_workflow_runs WHERE id = $1${lock}`, [
            data.workflow_run_id,
          ]);
          return insert(query);
        })
  );
  return { persisted: result.rowCount > 0 };
}

/**
 * List all events for a workflow run in lifecycle order. `event_order` is
 * allocated by the database and takes precedence over timestamps. Legacy rows
 * without a sequence come first, ordered by timestamp then id.
 */
export async function listWorkflowEvents(
  workflowRunId: string,
  options: { excludeEventTypes?: readonly string[] } = {}
): Promise<WorkflowEventRow[]> {
  const excluded = options.excludeEventTypes ?? [];
  const params: unknown[] = [workflowRunId];
  const excludeClause =
    excluded.length === 0 ? '' : ` AND event_type NOT IN (${sqlInList(params, excluded)})`;
  try {
    const result = await pool.query<WorkflowEventRow>(
      `SELECT * FROM remote_agent_workflow_events
       WHERE workflow_run_id = $1${excludeClause}
       ORDER BY COALESCE(event_order, 0) ASC, created_at ASC, id ASC`,
      params
    );
    return [...result.rows].map(row => parseEventDataStrict(row));
  } catch (error) {
    throw storeFailure(
      error,
      'db.workflow_events_list_failed',
      'Failed to list workflow events',
      { runId: workflowRunId },
      { log: getLog() }
    );
  }
}

/** Every row type `listProviderEvents` reads: the envelope and the rows it replaced. */
export { PROVIDER_EVENT_ROW_TYPES } from '@archon/workflows/store';

/**
 * A run's provider events as served (see `IWorkflowStore.listProviderEvents`). Records
 * come grouped by node, in the order each node first appears, and each node's in
 * emission order. A row that cannot be read is skipped and logged with its id, so one
 * bad row cannot blank a run.
 *
 * Rows written before the engine recorded envelopes translate with a null `attemptId`
 * and a `seq` counting that node's legacy rows from 0 in store order, and their
 * `observedAt` is the row's `created_at`: whole seconds on SQLite, as those rows predate
 * event times stamped in code (`eventCreatedAt`), which keep milliseconds.
 */
export async function listProviderEvents(
  workflowRunId: string,
  query: ProviderEventQuery = {}
): Promise<ProviderEventRecord[]> {
  const params: unknown[] = [workflowRunId];
  const typePlaceholders = sqlInList(params, PROVIDER_EVENT_ROW_TYPES);
  let stepClause = '';
  if (query.stepName !== undefined) {
    params.push(query.stepName);
    stepClause = ` AND step_name = $${String(params.length)}`;
  }
  let rows: WorkflowEventRow[];
  try {
    const result = await pool.query<WorkflowEventRow>(
      `SELECT * FROM remote_agent_workflow_events
       WHERE workflow_run_id = $1 AND event_type IN (${typePlaceholders})${stepClause}
       ORDER BY COALESCE(event_order, 0) ASC, created_at ASC, id ASC`,
      params
    );
    rows = result.rows.map(parseEventRow);
  } catch (error) {
    throw storeFailure(
      error,
      'db.provider_events_list_failed',
      'Failed to list provider events',
      { runId: workflowRunId },
      { log: getLog() }
    );
  }

  return readProviderEventRows(workflowRunId, rows, query);
}

interface NodeActivityEventRow {
  id: string;
  workflow_run_id: string;
  step_name: string | null;
  event_type: NodeStateEventType | typeof PROVIDER_SLOT_WAIT_EVENT_TYPE;
  data: unknown;
}

/** Which nodes of a run are active, and which of those wait for a provider slot. */
export interface RunNodeActivity {
  active: string[];
  queued: QueuedNode[];
}

const NODE_ACTIVITY_EVENT_TYPES = [
  ...NODE_STATE_EVENT_TYPES,
  PROVIDER_SLOT_WAIT_EVENT_TYPE,
] as const;

export async function listRunNodeActivity(
  workflowRunIds: readonly string[]
): Promise<Map<string, RunNodeActivity>> {
  if (workflowRunIds.length === 0) return new Map();

  const byRun = new Map(
    workflowRunIds.map(id => [id, { active: new Set<string>(), queued: new Map<string, string>() }])
  );
  const params: unknown[] = [];
  const result = await pool.query<NodeActivityEventRow>(
    runEventsSql(
      'id, workflow_run_id, step_name, event_type, data',
      params,
      workflowRunIds,
      NODE_ACTIVITY_EVENT_TYPES
    ),
    params
  );

  for (const row of result.rows) {
    const run = byRun.get(row.workflow_run_id);
    if (!run) continue;
    if (row.event_type === PROVIDER_SLOT_WAIT_EVENT_TYPE) {
      foldQueuedNodes(run.queued, row.step_name, row.event_type, parseEventData(row));
      continue;
    }
    foldActiveNodeIds(run.active, row.step_name, row.event_type);
    foldQueuedNodes(run.queued, row.step_name, row.event_type, undefined);
  }

  return new Map(
    [...byRun].map(([runId, run]) => [
      runId,
      { active: [...run.active], queued: queuedNodesOf(run.queued, run.active) },
    ])
  );
}

/** `parseEventRow`, except that data which is not JSON fails the read. */
function parseEventDataStrict(row: WorkflowEventRow): WorkflowEventRow {
  const created_at = toIsoTimestamp(row.created_at);
  if (typeof row.data !== 'string') return { ...row, created_at };
  try {
    return { ...row, created_at, data: JSON.parse(row.data) as Record<string, unknown> };
  } catch {
    getLog().error(
      { runId: row.workflow_run_id, eventId: row.id },
      'db.workflow_event_data_unreadable'
    );
    throw new UnreadableEventDataError(row.workflow_run_id, row.id);
  }
}

/**
 * Through `query`, which may be a transaction's: the rows of `runIds` with one of
 * `eventTypes`, each run's in durable order (`runEventsSql`), parsed as
 * `listEventsForRuns` parses them.
 */
export async function readEventRowsIn(
  query: TransactionQuery,
  runIds: readonly string[],
  eventTypes: readonly WorkflowEventType[],
  options: Parameters<IWorkflowStore['listEventsForRuns']>[2] = {}
): Promise<WorkflowEventRow[]> {
  if (runIds.length === 0 || eventTypes.length === 0) return [];
  const params: unknown[] = [];
  const result = await query<WorkflowEventRow>(
    runEventsSql('*', params, runIds, eventTypes),
    params
  );
  return result.rows.map(row => (options.strict ? parseEventDataStrict(row) : parseEventRow(row)));
}

/**
 * Rows of the given event types, data included, for several runs in one query: each
 * run's rows in durable event order, and an entry (possibly empty) for every requested run.
 * Legacy rows without a sequence precede sequenced rows, ordered by timestamp then id. A
 * run list uses it to report per-node state without one query per run, fetching only the
 * types its fold reads so high-volume rows such as provider events never leave the
 * database. Strict reads reject malformed JSON; default reads retain the polling fallback.
 */
export async function listEventsForRuns(
  workflowRunIds: readonly string[],
  eventTypes: readonly WorkflowEventType[],
  options: Parameters<IWorkflowStore['listEventsForRuns']>[2] = {}
): Promise<Map<string, WorkflowEventRow[]>> {
  const byRun = new Map<string, WorkflowEventRow[]>(workflowRunIds.map(id => [id, []]));
  if (workflowRunIds.length === 0 || eventTypes.length === 0) return byRun;

  try {
    for (const row of await readEventRowsIn(
      pool.query.bind(pool),
      workflowRunIds,
      eventTypes,
      options
    ))
      byRun.get(row.workflow_run_id)?.push(row);
    return byRun;
  } catch (error) {
    throw storeFailure(
      error,
      'db.events_for_runs_list_failed',
      'Failed to list events for runs',
      {},
      { log: getLog() }
    );
  }
}

/**
 * When each run's newest event of any type was stored; null for a run with none. One
 * aggregate, so a run list learns how recently a run recorded anything without reading
 * its events.
 */
export async function listLatestEventTimes(
  workflowRunIds: readonly string[]
): Promise<Map<string, Date | null>> {
  const latest = new Map<string, Date | null>(workflowRunIds.map(id => [id, null]));
  if (workflowRunIds.length === 0) return latest;
  const params: unknown[] = [];
  const result = await pool.query<{ workflow_run_id: string; latest: Date | string }>(
    `SELECT workflow_run_id, MAX(created_at) AS latest FROM remote_agent_workflow_events
     WHERE workflow_run_id IN (${sqlInList(params, workflowRunIds)})
     GROUP BY workflow_run_id`,
    params
  );
  for (const row of result.rows) latest.set(row.workflow_run_id, toHydratedTimestamp(row.latest));
  return latest;
}

export interface LatestAgentMessage {
  stepName: string;
  observedAt: string;
  text: string;
}

/**
 * The agent message chunk each run stored last; null for a run that has stored none. The
 * database picks the row by store order, one query per run, so a list never loads a run's
 * provider events to show its last message. It is one chunk as stored: a provider that
 * flushes a reply block early continues it in later chunks, and this returns only the
 * last of them.
 *
 * A run whose provider events cannot be read (SQLite's `json_extract` rejects a malformed
 * row, or the chunk fails the provider-event reader) is logged with its id and reads as
 * null, so one damaged run costs only its own message, not every listed run's.
 */
export async function listLatestAgentMessages(
  workflowRunIds: readonly string[]
): Promise<Map<string, LatestAgentMessage | null>> {
  const entries = await Promise.all(
    workflowRunIds.map(async (runId): Promise<[string, LatestAgentMessage | null]> => {
      try {
        return [runId, await readLatestAgentMessage(runId)];
      } catch (error) {
        getLog().error({ err: error as Error, runId }, 'db.latest_agent_message_read_failed');
        tellOperator(
          `The latest message of run ${runId} could not be read: ${(error as Error).message}`
        );
        return [runId, null];
      }
    })
  );
  return new Map(entries);
}

async function readLatestAgentMessage(runId: string): Promise<LatestAgentMessage | null> {
  const eventType = getDialect().jsonText('data', 'event.type');
  const result = await pool.query<WorkflowEventRow>(
    `SELECT * FROM remote_agent_workflow_events
     WHERE workflow_run_id = $1 AND event_type = 'provider_event'
       AND ${eventType} = 'agent_message_chunk'
     ORDER BY COALESCE(event_order, 0) DESC, created_at DESC, id DESC
     LIMIT 1`,
    [runId]
  );
  const [record] = readProviderEventRows(runId, result.rows.map(parseEventRow));
  return record?.event.type === 'agent_message_chunk'
    ? { stepName: record.stepName, observedAt: record.observedAt, text: record.event.text }
    : null;
}

/**
 * Rows for a usage fold, with `data` as the backend stored it: text the fold cannot parse
 * reaches the fold, which names the row unreadable, instead of failing or blanking the read.
 */
export async function listUsageHistories(
  workflowRunIds: readonly string[],
  eventTypes: readonly WorkflowEventType[]
): Promise<Map<string, DagUsageEventRow[]>> {
  const byRun = new Map<string, DagUsageEventRow[]>(workflowRunIds.map(id => [id, []]));
  if (workflowRunIds.length === 0 || eventTypes.length === 0) return byRun;
  const params: unknown[] = [];
  const result = await pool.query<DagUsageEventRow & { workflow_run_id: string }>(
    runEventsSql(
      `workflow_run_id, step_name, event_type, ${EVENT_DATA_AS_TEXT}`,
      params,
      workflowRunIds,
      eventTypes
    ),
    params
  );
  for (const { workflow_run_id, ...row } of result.rows) byRun.get(workflow_run_id)?.push(row);
  return byRun;
}

export async function getDagResumeSnapshot(workflowRunId: string): Promise<DagResumeSnapshot> {
  const params: unknown[] = [];
  const result = await pool.query<{
    step_name: string | null;
    event_type: (typeof DAG_RESUME_EVENT_TYPES)[number];
    data: string;
  }>(
    runEventsSql(
      `step_name, event_type, ${EVENT_DATA_AS_TEXT}`,
      params,
      [workflowRunId],
      DAG_RESUME_EVENT_TYPES
    ),
    params
  );
  return foldDagResumeSnapshot(result.rows, workflowRunId);
}

export interface AttentionNoticeRecord {
  runId: string;
  data: AttentionNoticeData;
}

export async function listAttentionNotices(
  runIds: readonly string[],
  query: IDatabase['query'] = pool.query
): Promise<AttentionNoticeRecord[]> {
  if (runIds.length === 0) return [];
  const params: unknown[] = [];
  const result = await query<WorkflowEventRow>(
    `SELECT * FROM remote_agent_workflow_events
    WHERE event_type = 'attention_notice_sent' AND workflow_run_id IN (${sqlInList(params, runIds)})
    ORDER BY COALESCE(event_order, 0) ASC, created_at ASC, id ASC`,
    params
  );
  return result.rows.map(row => ({
    runId: row.workflow_run_id,
    data: attentionNoticeDataSchema.parse(parseEventRow(row).data),
  }));
}

/**
 * Pauses whose inline chat notice the executor could not post, as `undeliveredNoticeKey`s.
 * Events from before the pause occurrence was recorded carry none and are not reported.
 */
export async function listUndeliveredPauseNotices(
  runIds: readonly string[],
  query: IDatabase['query'] = pool.query
): Promise<Set<string>> {
  if (runIds.length === 0) return new Set();
  const params: unknown[] = [];
  const result = await query<WorkflowEventRow>(
    `SELECT * FROM remote_agent_workflow_events
    WHERE event_type = 'pause_notice_undelivered' AND workflow_run_id IN (${sqlInList(params, runIds)})`,
    params
  );
  const keys = new Set<string>();
  for (const row of result.rows) {
    const { occurrence } = parseEventRow(row).data;
    if (typeof occurrence === 'string')
      keys.add(undeliveredNoticeKey(row.workflow_run_id, occurrence));
  }
  return keys;
}

export function undeliveredNoticeKey(runId: string, occurrence: string): string {
  return `${runId}:${occurrence}`;
}

export async function hasAnyAttentionNotice(
  destination: string,
  query: IDatabase['query'] = pool.query
): Promise<boolean> {
  const extract = getDialect().jsonText('data', 'destination');
  const result = await query(
    `SELECT id FROM remote_agent_workflow_events WHERE event_type = 'attention_notice_sent' AND ${extract} = $1 LIMIT 1`,
    [destination]
  );
  return result.rows.length > 0;
}

export async function attentionConversationPlatforms(
  runIds: readonly string[],
  query: IDatabase['query'] = pool.query
): Promise<Map<string, string>> {
  if (runIds.length === 0) return new Map();
  const params: unknown[] = [];
  const result = await query<{ run_id: string; platform_type: string }>(
    `
    WITH RECURSIVE ancestors AS (
      SELECT id AS run_id, id, parent_run_id, COALESCE(parent_conversation_id, NULLIF(conversation_id, '${WORKFLOW_ORIGIN_ANCHOR_ID}')) AS conversation_id
      FROM remote_agent_workflow_runs WHERE id IN (${sqlInList(params, runIds)})
      UNION
      SELECT a.run_id, r.id, r.parent_run_id, COALESCE(r.parent_conversation_id, NULLIF(r.conversation_id, '${WORKFLOW_ORIGIN_ANCHOR_ID}'))
      FROM ancestors a JOIN remote_agent_workflow_runs r ON r.id = a.parent_run_id
      WHERE a.conversation_id IS NULL
    )
    SELECT a.run_id, c.platform_type FROM ancestors a
    JOIN remote_agent_conversations c ON c.id = a.conversation_id`,
    params
  );
  return new Map(result.rows.map(row => [row.run_id, row.platform_type]));
}

export async function getWorkflowEventHead(): Promise<string> {
  const result = await pool.query<{ head: string | number | null }>(
    `SELECT MAX(head) AS head FROM (
       SELECT value AS head FROM remote_agent_workflow_event_sequence WHERE id = 1
       UNION ALL
       SELECT MAX(event_order) AS head FROM remote_agent_workflow_events
       UNION ALL
       SELECT MAX(event_order) AS head FROM remote_agent_workflow_event_archive
     ) committed`
  );
  const row = result.rows[0];
  if (row?.head == null) throw new Error('Workflow event head is missing');
  return String(row.head);
}

export async function readWorkflowEventsAfter(
  after: string,
  limit: number
): Promise<WorkflowEventRow[]> {
  const result = await pool.query<WorkflowEventRow>(
    `SELECT * FROM (
       SELECT * FROM remote_agent_workflow_events WHERE event_order > $1
       UNION ALL
       SELECT * FROM remote_agent_workflow_event_archive WHERE event_order > $1
     ) feed ORDER BY event_order LIMIT $2`,
    [after, limit]
  );
  return result.rows.map(parseEventRow);
}
