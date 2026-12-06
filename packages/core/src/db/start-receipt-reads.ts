/**
 * Decoding a stored start: a binding row's intent (`readStoredIntent`) and a request row's
 * disposition, which admission and the receipt reads share, and the receipt reads themselves
 * (`archon trigger list` and `trigger inspect`).
 */
import { z } from 'zod';
import { bindingRefusalSchema } from '@archon/workflows/schemas/binding-refusal';
import { validateStartReceiptLimit } from '@archon/workflows/resource-start-store';
import type {
  ResourceStartRequestInspection,
  StartBindingInspection,
  StartReceiptInspection,
} from '@archon/workflows/resource-start-store';
import type {
  ResourceStartBindingIntent,
  ResourceStartDisposition,
} from '@archon/workflows/schemas/resource-start';
import {
  checkoutHandoffSchema,
  checkoutPrSchema,
  forgeRefusalSchema,
  sourceReceiptInputSchema,
  type ForgeRefusal,
} from '@archon/workflows/schemas/resource-start';
import { startOverridesSchema } from '@archon/workflows/schemas/start-overrides';
import { getDatabase } from './connection';
import { storedLimitFields } from './start-limits';
import { parseStoredJson, parseStoredResourceStartIntent } from './stored-intent';

export interface RequestRow {
  id: string;
  resource_key: string;
  host_id: string;
  overlap_policy: ResourceStartRequestInspection['overlap'];
  status: ResourceStartRequestInspection['status'];
  blocker_run_id: string | null;
  blocker_kind: NonNullable<ResourceStartRequestInspection['blocker']>['kind'] | null;
  launch: unknown;
}

export function disposition(row: RequestRow): ResourceStartDisposition {
  if (row.status === 'admitted') return { status: 'admitted', requestId: row.id, runId: row.id };
  if (row.status === 'skipped' && row.blocker_run_id) {
    return {
      status: 'skipped',
      requestId: row.id,
      blocker: { kind: row.blocker_kind ?? 'run', id: row.blocker_run_id },
    };
  }
  if (row.status === 'queued' && row.blocker_run_id && row.blocker_kind) {
    return {
      status: 'queued',
      requestId: row.id,
      blocker: { kind: row.blocker_kind, id: row.blocker_run_id },
    };
  }
  throw new Error(`Resource start request '${row.id}' has no executable disposition`);
}

/**
 * Reverses `storableIntent` in `./start-receipt-writes`.
 *
 * The row is the argument rather than one parameter per column: the intent and the fields kept
 * beside it are paired by construction, so a reader that gained a column could not be called
 * with the arguments in a different order.
 */
export function readStoredIntent(row: Record<string, unknown>): ResourceStartBindingIntent {
  const parsed = {
    ...parseStoredResourceStartIntent(parseStoredJson(row.intent)),
    ...storedLimitFields(row.start_limit, row.grants_limit),
  };
  const stored = withEventInputs(
    typeof row.item_key === 'string' ? { ...parsed, itemKey: row.item_key } : parsed,
    row.event_input_names
  );
  const withOverrides =
    row.start_overrides == null
      ? stored
      : {
          ...stored,
          startOverrides: startOverridesSchema.parse(parseStoredJson(row.start_overrides)),
        };
  // A malformed field beside the intent throws like a malformed intent: read as absent, the
  // start would run on a config the operator did not choose, with no commit pin, or from the
  // base branch instead of a pull request's head.
  const withHandoff =
    row.checkout_from == null
      ? withOverrides
      : {
          ...withOverrides,
          checkoutFrom: checkoutHandoffSchema.parse(parseStoredJson(row.checkout_from)),
        };
  return row.checkout_pr == null
    ? withHandoff
    : { ...withHandoff, checkoutPr: checkoutPrSchema.parse(parseStoredJson(row.checkout_pr)) };
}

function withEventInputs(
  stored: ResourceStartBindingIntent,
  eventInputNames: unknown
): ResourceStartBindingIntent {
  if (eventInputNames == null) return stored;
  const names = new Set(z.array(z.string()).parse(parseStoredJson(eventInputNames)));
  for (const name of names)
    if (!Object.hasOwn(stored.launch.inputs, name))
      throw new Error(`Stored binding intent lacks its event input '${name}'`);
  const entries = Object.entries(stored.launch.inputs);
  return {
    ...stored,
    launch: {
      ...stored.launch,
      inputs: Object.fromEntries(entries.filter(([name]) => !names.has(name))),
    },
    eventInputs: Object.fromEntries(entries.filter(([name]) => names.has(name))),
  };
}

function readForgeRefusal(stored: unknown): ForgeRefusal | null {
  return stored == null ? null : forgeRefusalSchema.parse(parseStoredJson(stored));
}

function inspectBinding(row: Record<string, unknown>): StartBindingInspection {
  const requestStatus =
    row.request_status === 'queued' ||
    row.request_status === 'admitted' ||
    row.request_status === 'skipped' ||
    row.request_status === 'withdrawn'
      ? row.request_status
      : null;
  let requestDisposition: ResourceStartDisposition | null = null;
  if (
    typeof row.request_id === 'string' &&
    (requestStatus === 'queued' || requestStatus === 'admitted' || requestStatus === 'skipped')
  ) {
    requestDisposition = disposition({
      id: row.request_id,
      resource_key: '',
      host_id: '',
      overlap_policy: 'queue',
      status: requestStatus,
      blocker_run_id: typeof row.request_blocker_id === 'string' ? row.request_blocker_id : null,
      blocker_kind:
        row.request_blocker_kind === 'run' || row.request_blocker_kind === 'request'
          ? row.request_blocker_kind
          : null,
      launch: null,
    });
  }
  return {
    receiptId: String(row.receipt_id),
    bindingId: String(row.binding_id),
    bindingRevision: typeof row.binding_revision === 'string' ? row.binding_revision : null,
    hostId: typeof row.host_id === 'string' ? row.host_id : null,
    status: row.preparation_status as StartBindingInspection['status'],
    ownerId: typeof row.preparation_owner === 'string' ? row.preparation_owner : null,
    error: typeof row.preparation_error === 'string' ? row.preparation_error : null,
    forgeRefusal: readForgeRefusal(row.forge_refusal),
    intent: row.intent == null ? null : readStoredIntent(row),
    requestStatus,
    disposition: requestDisposition,
    ...refusalOf(row.refusal),
  };
}

/**
 * The typed refusal a rejected binding recorded, and the at-limit start a refusal at a start
 * limit requested, when it requested one. A refusal that does not read is left out; its
 * `error` text still says why.
 */
function refusalOf(stored: unknown): Pick<StartBindingInspection, 'refusal' | 'atLimit'> {
  if (stored == null) return {};
  const refusal = bindingRefusalSchema.safeParse(parseStoredJson(stored));
  if (!refusal.success) return {};
  return refusal.data.atLimit
    ? { refusal: refusal.data, atLimit: refusal.data.atLimit }
    : { refusal: refusal.data };
}

export const receiptBindingsSql = `SELECT b.*, r.id AS request_id, r.status AS request_status,
            r.blocker_run_id AS request_blocker_id, r.blocker_kind AS request_blocker_kind
       FROM remote_agent_start_receipt_bindings b
       LEFT JOIN remote_agent_resource_start_requests r
         ON r.receipt_id = b.receipt_id AND r.binding_id = b.binding_id
      WHERE b.receipt_id = $1 ORDER BY b.binding_id`;

export async function getStartReceipt(id: string): Promise<StartReceiptInspection | null> {
  const receipt = await getDatabase().query<Record<string, unknown>>(
    'SELECT * FROM remote_agent_start_receipts WHERE id = $1',
    [id]
  );
  if (!receipt.rows[0]) return null;
  const bindings = await getDatabase().query<Record<string, unknown>>(receiptBindingsSql, [id]);
  const row = receipt.rows[0];
  return {
    id: String(row.id),
    sourceInstanceId: String(row.source_instance_id),
    deliveryId: typeof row.delivery_id === 'string' ? row.delivery_id : null,
    contentDigest: String(row.content_digest),
    receivedAt:
      row.received_at instanceof Date ? row.received_at.toISOString() : String(row.received_at),
    occurredAt:
      row.occurred_at instanceof Date
        ? row.occurred_at.toISOString()
        : typeof row.occurred_at === 'string'
          ? row.occurred_at
          : null,
    sourceActor: sourceReceiptInputSchema.shape.sourceActor.parse(
      parseStoredJson(row.source_actor)
    ),
    itemKey: typeof row.item_key === 'string' ? row.item_key : null,
    outcome: row.outcome as StartReceiptInspection['outcome'],
    reason: typeof row.reason === 'string' ? row.reason : null,
    bindings: bindings.rows.map(inspectBinding),
  };
}

export async function listStartReceipts(
  limit?: number
): Promise<
  Pick<
    StartReceiptInspection,
    'id' | 'sourceInstanceId' | 'deliveryId' | 'itemKey' | 'outcome' | 'reason' | 'receivedAt'
  >[]
> {
  const receiptLimit = validateStartReceiptLimit(limit);
  // SQLite's date functions round fractions to milliseconds. Keep the schema's UTC precision.
  const receivedAtOrder =
    getDatabase().dialect === 'sqlite'
      ? `CASE WHEN length(received_at) = 17 THEN substr(received_at, 1, 16) || ':00'
              ELSE substr(received_at, 1, 19) END || '.' ||
         CASE WHEN instr(received_at, '.') = 0 THEN ''
              ELSE rtrim(substr(received_at, 21, length(received_at) - 21), '0') END`
      : 'received_at';
  const result = await getDatabase().query<{
    id: string;
    source_instance_id: string;
    delivery_id: string | null;
    item_key: string | null;
    outcome: StartReceiptInspection['outcome'];
    reason: string | null;
    received_at: string | Date;
  }>(
    `SELECT id, source_instance_id, delivery_id, item_key, outcome, reason, received_at FROM remote_agent_start_receipts ORDER BY ${receivedAtOrder} DESC, id DESC LIMIT $1`,
    [receiptLimit]
  );
  return result.rows.map(row => ({
    id: row.id,
    sourceInstanceId: row.source_instance_id,
    deliveryId: row.delivery_id,
    itemKey: row.item_key,
    outcome: row.outcome,
    reason: row.reason,
    receivedAt: row.received_at instanceof Date ? row.received_at.toISOString() : row.received_at,
  }));
}

export async function listPendingStartBindings(options: {
  hostId: string;
  limit?: number;
  receiptIds?: readonly string[];
}): Promise<StartBindingInspection[]> {
  const receiptIds = options.receiptIds;
  if (receiptIds?.length === 0) return [];
  const receiptFilter = receiptIds
    ? ` AND receipt_id IN (${receiptIds.map((_, index) => `$${String(index + 3)}`).join(', ')})`
    : '';
  const result = await getDatabase().query<Record<string, unknown>>(
    `SELECT * FROM remote_agent_start_receipt_bindings WHERE host_id = $1 AND preparation_status IN ('pending','failed')${receiptFilter} ORDER BY created_at, binding_id LIMIT $2`,
    [options.hostId, options.limit ?? 100, ...(receiptIds ?? [])]
  );
  return result.rows.map(inspectBinding);
}
