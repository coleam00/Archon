/**
 * The bulk reads behind what is shown beside a stop (`@archon/workflows/store/stop-marks`). Each is one statement: the
 * windows or the starts go in as one JSON parameter that leads the join, so each of them is a
 * search of an index, and what settled long ago is not read.
 */
import { storedBindingRefusalSchema } from '@archon/workflows/schemas/binding-refusal';
import type { ResourceStartRunMetadata } from '@archon/workflows/schemas/resource-start';
import {
  handedOverInputs,
  type FailedRunMark,
  type RefusedStartMark,
  type StartRecord,
  type StopSpan,
} from '@archon/workflows/store/stop-marks';
import { getDatabase, getDatabaseType, getDialect } from './connection';
import { heldIntent } from './install-hold';
import { storedStartCause } from './item-step';
import { readStoredIntent } from './start-receipt-reads';
import { parseStoredJson } from './stored-intent';
import { toIsoTimestamp } from './timestamps';
import { ENDED_AS, inWindow } from './workflow-run-lists';
import { runEndedAt } from './workflow-run-shared';

/** The entries of JSON list `$1` as rows `w`, and field `key` of one as text. */
const entries = (): string =>
  getDatabaseType() === 'postgresql' ? 'json_array_elements($1::json) w(value)' : 'json_each($1) w';
const field = (key: string): string =>
  getDatabaseType() === 'postgresql' ? `(w.value->>'${key}')` : `json_extract(w.value, '$.${key}')`;
const uuidField = (key: string): string =>
  getDatabaseType() === 'postgresql' ? `${field(key)}::uuid` : field(key);

const spansParam = (spans: readonly StopSpan[]): string =>
  JSON.stringify(
    spans.map(({ codebaseId = null, from, to }) => ({
      codebaseId,
      from: from.toISOString(),
      to: to.toISOString(),
    }))
  );

const within = (at: string): string => inWindow(at, field('from'), field('to'));

/**
 * `FROM` the windows `w`, for each the rows of `table` as `alias` that `predicate` holds for, that
 * stopped within it by `at` and are of its project (`ofProject`), by one search of `index`. SQLite is
 * told the index. PostgreSQL is told to search once for each window, by a subquery it does not
 * flatten (`OFFSET 0`): left to choose, it reads everything the partial index holds and compares
 * each row with every window.
 */
function inEachWindow(
  { table, alias, index }: { table: string; alias: string; index: string },
  { at, predicate, ofProject }: { at: string; predicate: string; ofProject: string }
): string {
  const where = `WHERE ${predicate} AND ${within(at)} AND (${field('codebaseId')} IS NULL OR ${ofProject})`;
  return getDatabaseType() === 'postgresql'
    ? `FROM ${entries()} CROSS JOIN LATERAL (SELECT * FROM ${table} ${alias} ${where} OFFSET 0) ${alias}`
    : `FROM ${entries()} CROSS JOIN ${table} ${alias}${getDialect().indexedBy(index)} ${where}`;
}

/** See `IEndedRunStore.listFailedRunMarks`. */
function failedRunMarksSql(): string {
  const { predicate, index } = ENDED_AS.failed;
  const at = runEndedAt('r');
  return `SELECT DISTINCT CAST(r.id AS TEXT) AS id, r.codebase_id, ${at} AS at ${inEachWindow(
    { table: 'remote_agent_workflow_runs', alias: 'r', index },
    { at, predicate, ofProject: `r.codebase_id = ${uuidField('codebaseId')}` }
  )}`;
}

export async function listFailedRunMarks(spans: readonly StopSpan[]): Promise<FailedRunMark[]> {
  if (spans.length === 0) return [];
  const { rows } = await getDatabase().query<{
    id: string;
    codebase_id: string | null;
    at: string | Date;
  }>(failedRunMarksSql(), [spansParam(spans)]);
  return rows.map(row => ({
    runId: row.id,
    codebaseId: row.codebase_id,
    at: toIsoTimestamp(row.at),
  }));
}

/**
 * When start binding `b` was refused. An older binary stored no `refused_at`: while its refusal is
 * still `rejected`, `updated_at` is when it was refused.
 */
const REFUSED_BY = {
  stored: {
    at: 'b.refused_at',
    predicate: 'b.refused_at IS NOT NULL',
    index: 'idx_start_binding_refused',
  },
  olderBinary: {
    at: 'b.updated_at',
    predicate:
      "b.refused_at IS NULL AND b.preparation_status = 'rejected' AND b.refusal IS NOT NULL",
    index: 'idx_start_binding_status_updated',
  },
} as const;

/** See `listStoredRefusedStartMarks`. */
function refusedStartMarksSql(): string {
  const ofProject = `b.codebase_id IS NULL OR b.codebase_id = ${uuidField('codebaseId')}`;
  return Object.values(REFUSED_BY)
    .map(
      ({ at, predicate, index }) =>
        `SELECT CAST(b.receipt_id AS TEXT) AS receipt_id, b.binding_id, b.codebase_id, ${at} AS at ${inEachWindow(
          { table: 'remote_agent_start_receipt_bindings', alias: 'b', index },
          { at, predicate, ofProject }
        )}`
    )
    .join(' UNION ');
}

/**
 * The starts refused in any of `spans`, each once. One that recorded no project is returned
 * whatever project its window is for: `store-adapter` places it, and leaves out another's.
 */
export async function listStoredRefusedStartMarks(
  spans: readonly StopSpan[]
): Promise<RefusedStartMark[]> {
  if (spans.length === 0) return [];
  const { rows } = await getDatabase().query<{
    receipt_id: string;
    binding_id: string;
    codebase_id: string | null;
    at: string | Date;
  }>(refusedStartMarksSql(), [spansParam(spans)]);
  return rows.map(row => ({
    receiptId: row.receipt_id,
    bindingId: row.binding_id,
    codebaseId: row.codebase_id,
    at: toIsoTimestamp(row.at),
  }));
}

/** A `StartRecord` with the folder it launches in, by which `store-adapter` places it. */
export type StoredStartRecord = StartRecord & { cwd: string | null };

/** See `IStartRecordStore.readStartRecords`. */
export async function readStoredStartRecords(
  starts: readonly ResourceStartRunMetadata[]
): Promise<StoredStartRecord[]> {
  if (starts.length === 0) return [];
  const { rows } = await getDatabase().query<{
    [column: string]: unknown;
    receipt_id: string;
    binding_id: string;
    start_id: string | null;
    item_key: string | null;
    source_instance_id: string;
  }>(
    `SELECT CAST(b.receipt_id AS TEXT) AS receipt_id, b.binding_id, CAST(b.start_id AS TEXT) AS start_id,
            b.intent, b.event_input_names, b.refusal, COALESCE(b.item_key, r.item_key) AS item_key,
            r.source_instance_id, r.source_actor
       FROM ${entries()} CROSS JOIN remote_agent_start_receipt_bindings b
       JOIN remote_agent_start_receipts r ON r.id = b.receipt_id
      WHERE b.receipt_id = ${uuidField('receiptId')} AND b.binding_id = ${field('bindingId')}`,
    [JSON.stringify(starts.map(({ receiptId, bindingId }) => ({ receiptId, bindingId })))]
  );
  return rows.map(row => {
    const cause = storedStartCause({
      id: row.receipt_id,
      sourceInstanceId: row.source_instance_id,
      sourceActor: row.source_actor,
    });
    const intent = heldIntent(row.intent);
    return {
      receiptId: row.receipt_id,
      bindingId: row.binding_id,
      startId: row.start_id,
      workflow: intent?.workflow ?? null,
      cwd: intent?.cwd ?? null,
      itemKey: row.item_key,
      cause,
      inputs: readOrNull(() => handedOverInputs(cause, readStoredIntent(row))),
      refusal: readOrNull(() => storedBindingRefusalSchema.parse(parseStoredJson(row.refusal))),
    };
  });
}

/** What `read` gives, or null when that part of the row does not read: the rest still does. */
function readOrNull<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}
