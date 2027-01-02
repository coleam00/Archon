import { tellOperator } from '@archon/paths/operator-warning';
import { workflowRunOriginSchema, type WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { WORKFLOW_ORIGIN_ANCHOR_ID } from './workflow-origin-anchor';

import {
  checkoutObservationSchema,
  type CheckoutObservation,
} from '@archon/workflows/schemas/checkout-observation';
import { createLogger } from '@archon/paths';
import { getDatabaseType } from './connection';
import type { SettledEndColumn } from './settled-ends';
import { toHydratedTimestamp } from './timestamps';
import { readWorkflowRunStatus } from './workflow-run-status';

/** Columns whose database value differs from the public `WorkflowRun` value. */
type RawRunColumn =
  | 'status'
  | 'origin'
  | 'metadata'
  | 'started_at'
  | 'active_phase_started_at'
  | 'completed_at'
  | 'last_activity_at'
  | 'checkout_baseline'
  | 'files_retired_at'
  | 'owner_seen_at'
  | SettledEndColumn;

/**
 * A workflow-run row as either dialect returns it, before `normalizeWorkflowRun`.
 * SQLite stores JSON as text and timestamps as text datetimes; PostgreSQL returns
 * parsed JSONB and Dates. Queries select `CAST(origin AS TEXT) AS origin` because
 * PostgreSQL otherwise decodes JSONB null and SQL NULL identically. The conversation
 * columns are physical and may hold the reserved compatibility anchor.
 */
export type WorkflowRunRow = Omit<WorkflowRun, RawRunColumn> & {
  status: string;
  origin: unknown;
  metadata: string | Record<string, unknown> | null;
  started_at: string | Date;
  active_phase_started_at: string | Date | null;
  completed_at: string | Date | null;
  last_activity_at: string | Date | null;
  checkout_baseline: unknown;
  files_retired_at: string | Date | null;
  owner_seen_at?: string | Date | null;
} & Partial<Record<SettledEndColumn, unknown>>;

/** A JSON object column as either dialect returns it (text or parsed); null otherwise. */
export function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  cachedLog ??= createLogger('db.workflow-run-normalization');
  return cachedLog;
}

/** The JSON object stored in a metadata column, or null for any other value. This is the
 * one object test: reads (`normalizeMetadata`) and the replacing writes
 * (`warnMetadataReplaced`) share it, so they cannot disagree about a value.
 * SQLite stores the column as text, so a string there is the JSON document; PostgreSQL
 * decodes JSONB, so a string there is a JSON string value, never an object. */
function storedMetadataObject(raw: unknown): Record<string, unknown> | null {
  const decoded = typeof raw === 'string' && getDatabaseType() === 'postgresql';
  return decoded ? null : parseJsonObject(raw);
}

/**
 * A stored metadata column (runs, isolation environments, messages) as the object its
 * readers index. Every value that is not a JSON object reads as {}: a reader that finds
 * no key behaves as for a row that never stored one, and no caller indexes into null or
 * an array. Reading never rewrites what is stored.
 * A null reads as {} quietly: it is SQL NULL, or on PostgreSQL also JSONB null, which the
 * driver decodes to the same value. Anything else is logged with `row` (the row's id)
 * only, never the value: a parse error can quote it.
 */
export function normalizeMetadata(
  raw: unknown,
  row: Record<string, string>
): Record<string, unknown> {
  if (raw === null || raw === undefined) return {};
  const metadata = storedMetadataObject(raw);
  if (metadata !== null) return metadata;
  getLog().warn(row, 'db.metadata_not_object');
  tellOperator(
    `Stored metadata cannot be read and is shown as empty (${Object.values(row).join(', ')}).`
  );
  return {};
}

/**
 * Log that a write which landed replaced the unreadable metadata `raw` read under the
 * row's lock. It is the write-side twin of `normalizeMetadata`: the same object test and
 * the same quiet null, with `action: 'replaced'` so a replacement is told apart from a
 * read of the same value. Call it only for a write that changed the row.
 */
export function warnMetadataReplaced(raw: unknown, row: Record<string, string>): void {
  if (raw === null || raw === undefined || storedMetadataObject(raw) !== null) return;
  getLog().warn({ ...row, action: 'replaced' }, 'db.metadata_not_object');
  tellOperator(
    `Stored metadata could not be read and was replaced (${Object.values(row).join(', ')}).`
  );
}

/**
 * Normalize a workflow-run row from the database into a public `WorkflowRun`, keeping
 * any extra projected columns but the settled marks (`settled-ends.ts`), which only the background
 * passes read, without rewriting stored values. Metadata that is not a
 * JSON object (malformed text, JSON null or SQL NULL) reads as {}. Timestamp hydration
 * prevents raw SQLite strings reaching Date readers such as resolveWorkflowAdoption (#2845). The public conversation columns are projected from
 * the origin, so the compatibility anchor never leaves this module.
 */
export function normalizeWorkflowRun<T extends WorkflowRunRow>(
  row: T
): Omit<T, RawRunColumn | 'conversation_id' | 'parent_conversation_id' | 'user_id'> & WorkflowRun {
  const status = readWorkflowRunStatus(row.id, row.status);
  const origin = readWorkflowRunOrigin(row);
  const run = {
    ...row,
    status,
    metadata: normalizeMetadata(row.metadata, { workflowRunId: row.id }),
    checkout_baseline: readCheckoutBaseline(row),
    started_at: toHydratedTimestamp(row.started_at),
    active_phase_started_at:
      row.active_phase_started_at == null ? null : toHydratedTimestamp(row.active_phase_started_at),
    completed_at: row.completed_at === null ? null : toHydratedTimestamp(row.completed_at),
    last_activity_at:
      row.last_activity_at === null ? null : toHydratedTimestamp(row.last_activity_at),
    files_retired_at:
      row.files_retired_at === null ? null : toHydratedTimestamp(row.files_retired_at),
    owner_seen_at: row.owner_seen_at == null ? null : toHydratedTimestamp(row.owner_seen_at),
    origin,
    conversation_id: origin?.conversationId ?? null,
    parent_conversation_id: origin?.parentConversationId ?? null,
    user_id: origin?.userId ?? null,
  };
  delete run.tracker_settled_end;
  delete run.push_settled_end;
  return run;
}

export function readWorkflowRunOrigin(
  row: Pick<WorkflowRunRow, 'origin' | 'conversation_id' | 'parent_conversation_id' | 'user_id'>
): WorkflowRun['origin'] {
  const rawOrigin = row.origin;
  const origin = workflowRunOriginSchema.parse(
    rawOrigin === null || rawOrigin === undefined
      ? {
          ...(row.conversation_id && row.conversation_id !== WORKFLOW_ORIGIN_ANCHOR_ID
            ? { conversationId: row.conversation_id }
            : {}),
          ...(row.parent_conversation_id
            ? { parentConversationId: row.parent_conversation_id }
            : {}),
          ...(row.user_id ? { userId: row.user_id } : {}),
        }
      : typeof rawOrigin === 'string'
        ? JSON.parse(rawOrigin)
        : rawOrigin
  );
  if (
    origin.conversationId === WORKFLOW_ORIGIN_ANCHOR_ID ||
    origin.parentConversationId === WORKFLOW_ORIGIN_ANCHOR_ID
  ) {
    throw new Error('Workflow origin references the reserved compatibility anchor');
  }
  return Object.keys(origin).length === 0 ? null : origin;
}

/**
 * SQLite stores the baseline as JSON text and PostgreSQL as JSONB. A value this build
 * cannot parse (corrupt, or written by a newer shape) reads as not recorded and is logged,
 * rather than reaching readers as an untyped object.
 */
function readCheckoutBaseline(row: WorkflowRunRow): CheckoutObservation | null {
  const raw = row.checkout_baseline;
  if (raw === null || raw === undefined) return null;
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      value = undefined;
    }
  }
  const parsed = checkoutObservationSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  getLog().warn({ workflowRunId: row.id }, 'db.workflow_run_checkout_baseline_unreadable');
  tellOperator(`What the checkout of run ${row.id} held at its start cannot be read.`);
  return null;
}
