/**
 * Durable waits on workflow runs: pausing a run on a persisted wait, the
 * continuations that resume it, and the signal, answer and label writes that
 * satisfy it. Re-exported from the `./workflows` entry.
 */
import {
  answeredPauseContinuation,
  overduePause,
  continuableSourceRelease,
  pendingWorkflowWaitDeadline,
  readCapacityWait,
  SOURCE_RELEASE_METADATA_KEY,
  workflowWaitContextSchema,
  readWorkflowWaitContext,
  workflowWaitDue,
  workflowWaitStepName,
  type WorkflowAttentionWaitContext,
  type WorkflowNodeWaitContext,
  type WorkflowRun,
  type WorkflowWaitContext,
} from '@archon/workflows/schemas/workflow-run';
import { CONTAINER_ISOLATION_MARKER } from '@archon/workflows/schemas/run-metadata';
import {
  CONTINUATION_REFUSED_METADATA_KEY,
  type ContinuationRefusal,
} from '@archon/workflows/schemas/continuation-refusal';
import { CONTINUATION_RETRY_METADATA_KEY } from '@archon/workflows/schemas/continuation-retry';
import { CONTINUATION_GIVEN_UP_METADATA_KEY } from '@archon/workflows/schemas/continuation-give-up';
import { PAUSE_CAUSE_METADATA_KEY, pauseCauseOfWait } from '@archon/workflows/schemas/pause-cause';
import {
  answeredAttentionWait,
  attentionLabeledEvent,
  expiredAttentionWait,
  labeledAttentionWait,
  waitAnsweredEvent,
  waitCompletionEvents,
  waitContinuedEvent,
  waitStartedEvent,
  type AttentionAnswerWrite,
  type AttentionLabelWrite,
  type NodeStateEventInput,
  type WorkflowResumeCursor,
  type WorkflowWaitCompletion,
  type WorkflowWaitPause,
} from '@archon/workflows/store';
import { getDatabase, getDatabaseType, getDialect, pool } from './connection';
import { nodeFailureReader, runsKeptFromSlot, type TransactionQuery } from './resource-slots';
import { readCredentialChoices } from '../credentials/selection';
import { releasedUsageLimitRuns } from '@archon/workflows/provider-usage-limits';
import { insertWorkflowEvent } from './workflow-events';
import { claimBlockingIn } from './attention-claims';
import { runItemRef } from '@archon/workflows/schemas/run-item-ref';
import type { AttentionClaim } from '@archon/workflows/schemas/attention-claim';
import {
  normalizeWorkflowRun,
  parseJsonObject,
  type WorkflowRunRow,
} from './workflow-run-normalization';
import { mergeMetadata } from './metadata-merge';
import { getLog, jsonIntExtract, lockedRunRow, validJson } from './workflow-run-shared';
import { WorkflowStatusReadError } from './workflow-run-status';

/** A read outside any transaction, in the shape the transaction readers take. */
const poolQuery: TransactionQuery = (sql, params) => pool.query(sql, params);

/** Replace the engine-owned wait object. */
function replaceWaitMetadata(paramIndex: number, causeIndex: number): string {
  const value = `$${String(paramIndex)}`;
  const cause = `$${String(causeIndex)}`;
  return getDatabaseType() === 'postgresql'
    ? `jsonb_set(jsonb_set(metadata, '{wait}', ${value}::jsonb, true), '{${PAUSE_CAUSE_METADATA_KEY}}', to_jsonb(${cause}::text), true)`
    : `json_set(metadata, '$.wait', json(${value}), '$.${PAUSE_CAUSE_METADATA_KEY}', ${cause})`;
}

/** Pause a running run on a persisted wait condition. */
export async function pauseWorkflowRunForWait(
  id: string,
  waitContext: WorkflowWaitContext,
  pause: WorkflowWaitPause
): Promise<void> {
  const parsedWaitContext = workflowWaitContextSchema.parse(waitContext);
  try {
    await getDatabase().withTransaction(async query => {
      const result = await query(
        `UPDATE remote_agent_workflow_runs
         SET status = 'paused', metadata = ${replaceWaitMetadata(2, 3)}
         WHERE id = $1 AND status = 'running'`,
        [id, JSON.stringify(parsedWaitContext), pauseCauseOfWait(parsedWaitContext)]
      );
      if ((result.rowCount ?? 0) === 0) {
        throw new Error(`Workflow run not found or not in running state (id: ${id})`);
      }
      if (pause.kind === 'started') {
        await insertWorkflowEvent(query, waitStartedEvent(id, parsedWaitContext, pause.stepName));
        if (pause.nodeEvent) await insertWorkflowEvent(query, pause.nodeEvent);
      } else {
        await insertWorkflowEvent(query, waitContinuedEvent(id, parsedWaitContext));
      }
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Workflow run not found')) throw error;
    const err = error as Error;
    getLog().error({ err, workflowRunId: id }, 'db.workflow_run_wait_pause_failed');
    throw new Error(`Failed to pause workflow run for wait: ${err.message}`);
  }
}

/** Atomically consume one exact wait cursor and persist its completed node snapshot. */
export async function clearWorkflowWaitContext(
  id: string,
  waitContext: WorkflowNodeWaitContext,
  completion: WorkflowWaitCompletion
): Promise<{ cleared: false } | { cleared: true; nodeEvent: NodeStateEventInput }> {
  const dialect = getDialect();
  const nodeExpr = dialect.jsonText('metadata', 'wait.nodeId');
  const cursorExpr = dialect.jsonText(
    'metadata',
    `wait.${waitContext.kind === 'attention' ? 'waitingSince' : 'resumeAt'}`
  );
  const cursor = waitContext.kind === 'attention' ? waitContext.waitingSince : waitContext.resumeAt;
  const pauseIdExpr = dialect.jsonText('metadata', 'wait.pauseId');
  const occurrenceMatches =
    waitContext.pauseId === undefined ? `${pauseIdExpr} IS NULL` : `${pauseIdExpr} = $4`;
  const clearWait = dialect.jsonRemove('metadata', 'wait');
  try {
    return await getDatabase().withTransaction(async query => {
      const result = await query(
        `UPDATE remote_agent_workflow_runs
         SET metadata = ${clearWait}
         WHERE id = $1 AND status = 'running' AND ${nodeExpr} = $2 AND ${cursorExpr} = $3 AND ${occurrenceMatches}`,
        [
          id,
          waitContext.nodeId,
          cursor,
          ...(waitContext.pauseId === undefined ? [] : [waitContext.pauseId]),
        ]
      );
      if ((result.rowCount ?? 0) === 0) return { cleared: false };
      const rows = waitCompletionEvents(id, completion);
      await insertWorkflowEvent(query, rows.outcome);
      await insertWorkflowEvent(query, rows.node);
      return { cleared: true, nodeEvent: rows.node };
    });
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, workflowRunId: id }, 'db.workflow_wait_clear_failed');
    throw new Error(`Failed to clear workflow wait: ${err.message}`);
  }
}

/**
 * The wake pass's candidate query: `$1` is now, `$2` the page size, `$3` its offset.
 */
export function dueWorkflowContinuationsSql(): string {
  const dialect = getDialect();
  // A row whose metadata does not read is no candidate, so it cannot fail every waker's scan
  // and every attention read with it.
  const metadataText = (path: string): string =>
    validJson('metadata', dialect.jsonText('metadata', path));
  const resumeAt = metadataText('wait.resumeAt');
  const signaledAt = metadataText('wait.signaledAt');
  const waitKind = metadataText('wait.kind');
  const scheduledResumeAt = metadataText('scheduled_resume.resumeAt');
  const scheduledTriggeredAt = metadataText('scheduled_resume.triggeredAt');
  const retryAt = metadataText(CONTINUATION_RETRY_METADATA_KEY);
  const answer = metadataText('wait.answer');
  const deadlineAt = metadataText('wait.deadlineAt');
  const dueAttention = `status = 'paused' AND ${waitKind} = 'attention'
               AND COALESCE(${metadataText(CONTAINER_ISOLATION_MARKER.key)}, '') <> '${CONTAINER_ISOLATION_MARKER.value}'
               AND ${metadataText('wait.pauseId')} IS NOT NULL
               AND (${answer} IS NOT NULL OR ${deadlineAt} <= $1)`;
  // Each row sorts by its own kind's time; an answered question has none, whatever its
  // deadline was. A run resumed from a quota schedule keeps the
  // triggered schedule, which must not place a later answered pause among timed rows.
  const dueAt = `COALESCE(${retryAt}, CASE WHEN status = 'paused' THEN ${resumeAt} END,
               CASE WHEN status = 'paused' AND ${answer} IS NULL THEN ${deadlineAt} END,
               CASE WHEN status = 'failed' THEN ${scheduledResumeAt} END)`;
  // Every branch below implies this term, so it changes no result. It is the predicate of
  // `idx_workflow_runs_wake`, which holds paused runs and untriggered quota schedules only, so
  // the 5 s pass never reads terminal history. SQLite matches a partial index by its terms'
  // text and, without statistics, prefers the status index, hence `INDEXED BY`: it fails the
  // query outright if this term and the index ever disagree.
  const candidate = `(status = 'paused' OR (status = 'failed' AND ${scheduledResumeAt} IS NOT NULL AND ${scheduledTriggeredAt} IS NULL))`;
  return `SELECT *, CAST(origin AS TEXT) AS origin
       FROM remote_agent_workflow_runs${dialect.indexedBy('idx_workflow_runs_wake')}
       WHERE ${candidate}
         AND (${retryAt} IS NULL OR ${retryAt} <= $1)
         -- A run whose checkout is gone is no candidate on any host (\`readContinuationGiveUp\`).
         AND COALESCE(${metadataText(`${CONTINUATION_GIVEN_UP_METADATA_KEY}.reason`)}, '') <> 'checkout_gone'
         AND ((status = 'paused' AND ${metadataText(`${SOURCE_RELEASE_METADATA_KEY}.nodeId`)} IS NULL
               AND ${waitKind} IN ('time', 'event', 'quota')
               -- An event wait an older version recorded without a pause id is never continued.
               AND (${waitKind} <> 'event' OR ${metadataText('wait.pauseId')} IS NOT NULL)
               -- A usage-limit wait before its reset is due once a switch released its limit,
               -- which the typed filter decides (\`releasedUsageLimitRuns\`).
               AND (${signaledAt} IS NOT NULL OR ${resumeAt} <= $1 OR ${waitKind} = 'quota'))
          OR (status = 'failed' AND ${scheduledResumeAt} <= $1 AND ${scheduledTriggeredAt} IS NULL)
          OR (${dueAttention})
          OR (status = 'paused' AND ${metadataText(`${SOURCE_RELEASE_METADATA_KEY}.nodeId`)} IS NOT NULL
              AND COALESCE(${metadataText(CONTAINER_ISOLATION_MARKER.key)}, '') <> '${CONTAINER_ISOLATION_MARKER.value}'))
       ORDER BY CASE WHEN ${dueAt} IS NULL THEN 1 ELSE 0 END, ${dueAt} ASC, id ASC
       LIMIT $2 OFFSET $3`;
}

/**
 * Return a bounded set of runs eligible for a resume claim, past runs whose checkout is gone: due time, event and usage-limit
 * waits, usage-limit waits a switch of credential default released before their reset, due
 * quota resumes an older binary scheduled, attention waits answered or past their deadline, and
 * runs released for an unreadable source, but none asked to stop, nor one other runs keep out of
 * its slot (`keptFromSlot`). The deadline clause mirrors `pendingWorkflowWaitDeadline` and the
 * attention clause `continuablePause` and `overduePause`, which the host re-checks when it builds
 * the claim's cursor.
 */
export async function listDueWorkflowContinuations(
  now: Date,
  limit: number
): Promise<WorkflowRun[]> {
  const sql = dueWorkflowContinuationsSql();
  try {
    const due: WorkflowRun[] = [];
    let offset = 0;
    let kept: ReadonlySet<string> | undefined;
    // SQL narrows the candidates; typed readers own the persisted cursor contract.
    // Read past malformed and waiting candidates so they cannot consume the bounded due slots.
    while (true) {
      const result = await pool.query<WorkflowRunRow>(sql, [now.toISOString(), limit, offset]);
      const runs = decodeDueCandidates(result.rows);
      const released = await releasedQuotaWaits(runs, now);
      // Read once per call, and only when a candidate waits for its slot.
      if (runs.some(run => readCapacityWait(run.metadata))) kept ??= await keptFromSlot();
      due.push(...runs.filter(run => !kept?.has(run.id) && continuationDue(run, now, released)));
      if (result.rows.length < limit || due.length >= limit) return due.slice(0, limit);
      offset += result.rows.length;
    }
  } catch (error) {
    const err = error as Error;
    getLog().error({ err }, 'db.workflow_continuation_due_list_failed');
    throw new Error(`Failed to list due workflow continuations: ${err.message}`);
  }
}

/** Whether the typed readers find a due continuation on a candidate. */
function continuationDue(run: WorkflowRun, now: Date, released: ReadonlySet<string>): boolean {
  if (run.status !== 'paused' || continuableSourceRelease(run)) return true;
  const wait = pendingWorkflowWaitDeadline(run);
  if (wait && (workflowWaitDue(wait, now.getTime()) || released.has(run.id))) return true;
  return (answeredPauseContinuation(run) ?? overduePause(run, now)) !== undefined;
}

/**
 * The candidate rows that decode. One row that does not is no candidate, as one whose metadata
 * does not read; the attention queue's own read reports it. Parser errors can quote stored
 * data, so only the id is logged.
 */
function decodeDueCandidates(rows: readonly WorkflowRunRow[]): WorkflowRun[] {
  return rows.flatMap(row => {
    try {
      return [normalizeWorkflowRun(row)];
    } catch {
      getLog().error({ workflowRunId: row.id }, 'db.workflow_continuation_due_row_unreadable');
      return [];
    }
  });
}

/**
 * The runs other runs keep out of their slot now (`runsKeptFromSlot`). When that cannot be read,
 * such as over a broken `config.yaml`, none is: one bad record must not stop every continuation,
 * so the claim decides each run, and one that fails on that record backs off as any failure does.
 */
async function keptFromSlot(): Promise<ReadonlySet<string>> {
  try {
    return await runsKeptFromSlot();
  } catch (error) {
    getLog().warn({ err: error as Error }, 'db.workflow_continuation_slots_unreadable');
    return new Set();
  }
}

/**
 * The usage-limit waits among `runs` that a switch of credential default released before
 * their reset (`releasedUsageLimitRuns`). The limits and defaults are read only when a wait
 * is still before its reset.
 */
async function releasedQuotaWaits(
  runs: readonly WorkflowRun[],
  now: Date
): Promise<ReadonlySet<string>> {
  const early = runs.filter(run => {
    const wait = pendingWorkflowWaitDeadline(run);
    return wait !== undefined && !workflowWaitDue(wait, now.getTime());
  });
  if (early.length === 0) return new Set();
  return releasedUsageLimitRuns(
    early,
    now.getTime(),
    nodeFailureReader(poolQuery),
    await readCredentialChoices(poolQuery)
  );
}

export interface WorkflowEventSignalCandidate {
  runId: string;
  wait: Extract<WorkflowWaitContext, { kind: 'event' }>;
  outputType: string;
  structuredOutput: unknown;
}

export async function listWorkflowEventSignalCandidates(
  event: string,
  now: Date
): Promise<WorkflowEventSignalCandidate[]> {
  const postgres = getDatabaseType() === 'postgresql';
  const dialect = getDialect();
  const runJson = (path: string): string =>
    validJson('r.metadata', dialect.jsonText('r.metadata', `wait.${path}`));
  const eventJson = (path: string): string => validJson('e.data', dialect.jsonText('e.data', path));
  const structuredOutputType = postgres
    ? "CASE WHEN e.data ? 'structured_output' THEN jsonb_typeof(e.data->'structured_output') END"
    : "CASE WHEN json_valid(e.data) THEN json_type(e.data, '$.structured_output') END";

  interface CandidateRow {
    run_id: string;
    run_metadata: unknown;
    event_data: unknown;
  }

  try {
    const result = await pool.query<CandidateRow>(
      `SELECT r.id AS run_id, r.metadata AS run_metadata, e.data AS event_data
       FROM remote_agent_workflow_runs r
       JOIN remote_agent_workflow_events e ON e.workflow_run_id = r.id
       WHERE r.status = 'paused'
         AND ${runJson('kind')} = 'event'
         AND ${runJson('event')} = $1
         AND ${runJson('signaledAt')} IS NULL
         AND ${runJson('resumeAt')} > $2
         AND e.event_type = 'node_completed'
         AND ${eventJson('output_type')} IS NOT NULL
         AND ${eventJson('output_type')} <> ''
         AND ${structuredOutputType} IS NOT NULL
         AND ${structuredOutputType} <> 'null'`,
      [event, now.toISOString()]
    );

    const candidates: WorkflowEventSignalCandidate[] = [];
    for (const row of result.rows) {
      const metadata = parseJsonObject(row.run_metadata);
      const eventData = parseJsonObject(row.event_data);
      if (!metadata || !eventData) continue;

      const parsedWait = readWorkflowWaitContext(metadata.wait);
      const outputType = eventData.output_type;
      if (
        !parsedWait ||
        parsedWait.kind !== 'event' ||
        parsedWait.event !== event ||
        parsedWait.signaledAt !== undefined ||
        Date.parse(parsedWait.resumeAt) <= now.getTime() ||
        typeof outputType !== 'string' ||
        outputType === '' ||
        !Object.hasOwn(eventData, 'structured_output')
      ) {
        continue;
      }

      candidates.push({
        runId: row.run_id,
        wait: parsedWait,
        outputType,
        structuredOutput: eventData.structured_output,
      });
    }
    return candidates;
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, event }, 'db.workflow_event_signal_candidates_list_failed');
    throw new Error(`Failed to list workflow event signal candidates: ${err.message}`);
  }
}

/** Back off a continuation that could not acquire execution prerequisites. */
export type WorkflowContinuationCursor = WorkflowResumeCursor;

export async function deferWorkflowContinuation(
  id: string,
  retryAt: string,
  cursor: WorkflowContinuationCursor,
  refused?: ContinuationRefusal
): Promise<void> {
  const dialect = getDialect();
  const metadataText = (path: string): string => dialect.jsonText('metadata', path);
  const waitResumeAt = metadataText('wait.resumeAt');
  const scheduledResumeAt = metadataText('scheduled_resume.resumeAt');
  const scheduledTriggeredAt = metadataText('scheduled_resume.triggeredAt');
  const waitNodeId = metadataText('wait.nodeId');
  const scheduledAttempt = jsonIntExtract('metadata', 'scheduled_resume.attempt');
  const waitPauseId = metadataText('wait.pauseId');
  const releaseNodeId = metadataText(`${SOURCE_RELEASE_METADATA_KEY}.nodeId`);
  const releasedAt = metadataText(`${SOURCE_RELEASE_METADATA_KEY}.releasedAt`);
  const releaseId = metadataText(`${SOURCE_RELEASE_METADATA_KEY}.releaseId`);
  try {
    await mergeMetadata(
      { table: 'remote_agent_workflow_runs', id },
      `UPDATE remote_agent_workflow_runs
       SET metadata = ${dialect.jsonMerge('metadata', 2)}
       WHERE id = $1 AND ((status = 'paused' AND ${releaseNodeId} IS NULL AND ${waitResumeAt} = $3 AND ${waitNodeId} = $4
           AND (${waitPauseId} = $7 OR (${waitPauseId} IS NULL AND $7 IS NULL)))
         OR (status = 'failed' AND ${scheduledResumeAt} = $3
           AND ${scheduledTriggeredAt} IS NULL AND ${scheduledAttempt} = $5)
         OR (status = 'paused' AND ${releaseNodeId} IS NULL AND ${waitPauseId} = $6 AND ${waitNodeId} = $4)
         OR (status = 'paused' AND ${releaseNodeId} = $4 AND ${releasedAt} = $8
           AND (${releaseId} = $9 OR (${releaseId} IS NULL AND $9 IS NULL))))`,
      [
        id,
        JSON.stringify({
          [CONTINUATION_RETRY_METADATA_KEY]: retryAt,
          [CONTINUATION_REFUSED_METADATA_KEY]: refused ?? null,
        }),
        cursor.kind === 'wait' || cursor.kind === 'quota' ? cursor.resumeAt : null,
        cursor.kind === 'quota' ? null : cursor.nodeId,
        cursor.kind === 'quota' ? cursor.attempt : null,
        cursor.kind === 'answered' ? cursor.pauseId : null,
        cursor.kind === 'wait' ? (cursor.pauseId ?? null) : null,
        cursor.kind === 'source' ? cursor.releasedAt : null,
        cursor.kind === 'source' ? (cursor.releaseId ?? null) : null,
      ]
    );
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, workflowRunId: id }, 'db.workflow_continuation_defer_failed');
    throw new Error(`Failed to defer workflow continuation: ${err.message}`);
  }
}

/** Atomically add one answer to an open attention wait (see `IWorkflowStore.answerAttentionWait`). */
export async function answerAttentionWait(
  id: string,
  write: AttentionAnswerWrite
): Promise<{ answered: true } | { answered: false; heldBy?: AttentionClaim }> {
  try {
    return await getDatabase().withTransaction(async query => {
      const row = await lockedRunRow(query, id);
      const answered =
        row && answeredAttentionWait({ status: row.status, metadata: row.metadata }, write);
      if (!answered) return { answered: false };
      const ref = runItemRef(id, write.pauseId);
      const heldBy = await claimBlockingIn(query, ref, write.answeredBy ?? null);
      if (heldBy !== undefined) return { answered: false, heldBy };
      await writeAnsweredWait(query, id, answered, write.fromRun);
      return { answered: true } as const;
    });
  } catch (error) {
    if (error instanceof WorkflowStatusReadError) throw error;
    const err = error as Error;
    getLog().error({ err, workflowRunId: id }, 'db.workflow_attention_answer_failed');
    throw new Error(`Failed to answer attention wait: ${err.message}`);
  }
}

/** Atomically record the expiry of an overdue question (see `IWorkflowStore.expireAttentionWait`). */
export async function expireAttentionWait(
  id: string,
  pauseId: string,
  now: Date
): Promise<{ expired: boolean }> {
  try {
    return await getDatabase().withTransaction(async query => {
      const row = await lockedRunRow(query, id);
      const expired =
        row && expiredAttentionWait({ status: row.status, metadata: row.metadata }, pauseId, now);
      if (!expired) return { expired: false };
      await writeAnsweredWait(query, id, expired, undefined);
      return { expired: true };
    });
  } catch (error) {
    if (error instanceof WorkflowStatusReadError) throw error;
    const err = error as Error;
    getLog().error({ err, workflowRunId: id }, 'db.workflow_attention_expire_failed');
    throw new Error(`Failed to expire attention wait: ${err.message}`);
  }
}

/** Store an answered wait and its audit row, in the transaction that decided the answer lands. */
async function writeAnsweredWait(
  query: TransactionQuery,
  id: string,
  wait: WorkflowAttentionWaitContext,
  fromRun: AttentionAnswerWrite['fromRun']
): Promise<void> {
  await writeWaitContext(query, id, wait);
  await insertWorkflowEvent(query, waitAnsweredEvent(id, wait, fromRun));
}

/** Atomically apply one label write to an open attention wait (see `IWorkflowStore.labelAttentionWait`). */
export async function labelAttentionWait(
  id: string,
  write: AttentionLabelWrite
): Promise<{ labeled: true; wait: WorkflowAttentionWaitContext } | { labeled: false }> {
  try {
    return await getDatabase().withTransaction(async query => {
      const row = await lockedRunRow(query, id);
      const labeled =
        row && labeledAttentionWait({ status: row.status, metadata: row.metadata }, write);
      if (!labeled) return { labeled: false } as const;
      await writeWaitContext(query, id, labeled);
      await insertWorkflowEvent(query, attentionLabeledEvent(id, labeled, write));
      return { labeled: true, wait: labeled } as const;
    });
  } catch (error) {
    if (error instanceof WorkflowStatusReadError) throw error;
    const err = error as Error;
    getLog().error({ err, workflowRunId: id }, 'db.workflow_attention_label_failed');
    throw new Error(`Failed to label attention wait: ${err.message}`);
  }
}

async function writeWaitContext(
  query: TransactionQuery,
  id: string,
  wait: WorkflowWaitContext
): Promise<void> {
  const writeWait =
    getDatabaseType() === 'postgresql'
      ? "jsonb_set(metadata, '{wait}', $2::jsonb, true)"
      : "json_set(metadata, '$.wait', json($2))";
  await query(`UPDATE remote_agent_workflow_runs SET metadata = ${writeWait} WHERE id = $1`, [
    id,
    JSON.stringify(workflowWaitContextSchema.parse(wait)),
  ]);
}

/** Atomically record the signal for one exact paused event wait. */
export async function signalWorkflowWait(
  id: string,
  waitContext: Extract<WorkflowWaitContext, { kind: 'event' }>,
  payload?: unknown
): Promise<{ signaled: boolean }> {
  const parsedWaitContext = workflowWaitContextSchema.parse(waitContext);
  if (parsedWaitContext.kind !== 'event') {
    throw new Error('Cannot signal a non-event workflow wait');
  }
  const dialect = getDialect();
  const eventExpr = dialect.jsonText('metadata', 'wait.event');
  const nodeExpr = dialect.jsonText('metadata', 'wait.nodeId');
  const signaledExpr = dialect.jsonText('metadata', 'wait.signaledAt');
  const resumeAtExpr = dialect.jsonText('metadata', 'wait.resumeAt');
  const pauseIdExpr = dialect.jsonText('metadata', 'wait.pauseId');
  const pauseIdParam = payload === undefined ? 6 : 7;
  const occurrenceMatch =
    parsedWaitContext.pauseId === undefined
      ? `${pauseIdExpr} IS NULL`
      : `${pauseIdExpr} = $${String(pauseIdParam)}`;
  const signaledAt = new Date().toISOString();
  const metadataWrite =
    payload === undefined
      ? getDatabaseType() === 'postgresql'
        ? "jsonb_set(metadata, '{wait,signaledAt}', to_jsonb($5::text), true)"
        : "json_set(metadata, '$.wait.signaledAt', $5)"
      : getDatabaseType() === 'postgresql'
        ? "jsonb_set(jsonb_set(metadata, '{wait,signaledAt}', to_jsonb($5::text), true), '{wait,payload}', $6::jsonb, true)"
        : "json_set(metadata, '$.wait.signaledAt', $5, '$.wait.payload', json($6))";
  try {
    return await getDatabase().withTransaction(async query => {
      const result = await query(
        `UPDATE remote_agent_workflow_runs
         SET metadata = ${metadataWrite}
         WHERE id = $1 AND status = 'paused' AND ${eventExpr} = $2
           AND ${nodeExpr} = $3 AND ${resumeAtExpr} = $4
           AND ${occurrenceMatch}
           AND ${signaledExpr} IS NULL AND ${resumeAtExpr} > $5`,
        payload === undefined
          ? [
              id,
              parsedWaitContext.event,
              parsedWaitContext.nodeId,
              parsedWaitContext.resumeAt,
              signaledAt,
              ...(parsedWaitContext.pauseId === undefined ? [] : [parsedWaitContext.pauseId]),
            ]
          : [
              id,
              parsedWaitContext.event,
              parsedWaitContext.nodeId,
              parsedWaitContext.resumeAt,
              signaledAt,
              JSON.stringify(payload),
              ...(parsedWaitContext.pauseId === undefined ? [] : [parsedWaitContext.pauseId]),
            ]
      );
      const signaled = (result.rowCount ?? 0) > 0;
      if (signaled) {
        await insertWorkflowEvent(query, {
          workflow_run_id: id,
          event_type: 'wait_signaled',
          step_name: workflowWaitStepName(parsedWaitContext),
          data: {
            event: parsedWaitContext.event,
            ...(payload !== undefined ? { payload } : {}),
          },
        });
      }
      return { signaled };
    });
  } catch (error) {
    const err = error as Error;
    getLog().error(
      { err, workflowRunId: id, event: parsedWaitContext.event },
      'db.workflow_wait_signal_failed'
    );
    throw new Error(`Failed to signal workflow wait: ${err.message}`);
  }
}
