/**
 * Decoding a stored start: a binding row's intent (`readStoredIntent`) and a request row's
 * disposition, which admission and the receipt reads share, and the receipt reads themselves
 * (`archon trigger list` and `start inspect`). Both the receipt read and the host's
 * pending-binding list decode each binding row on its own (`readBindingRow`), so one unreadable
 * row cannot hide its siblings or every pending start on the host.
 */
import { z } from 'zod';
import {
  refusalRedelivers,
  storedBindingRefusalSchema,
} from '@archon/workflows/schemas/binding-refusal';
import {
  startIdOf,
  startWithdrawalSchema,
  startWithdrawn,
  validateStartReceiptLimit,
} from '@archon/workflows/resource-start-store';
import type {
  DamagedStartReceipt,
  PendingStartBindingInspection,
  ResourceStartRequestInspection,
  StartBindingInspection,
  StartReceiptInspection,
} from '@archon/workflows/resource-start-store';
import type { PreparationRetry } from '@archon/workflows/schemas/preparation-retry';
import type {
  ResourceStartBindingIntent,
  ResourceStartDisposition,
  ResourceStartRunMetadata,
} from '@archon/workflows/schemas/resource-start';
import {
  CLAIMABLE_START_BINDING_STATUSES,
  checkoutHandoffSchema,
  checkoutPrSchema,
  forgeRefusalSchema,
  OWED_START_BINDING_STATUSES,
  readResourceStartOrigin,
  resourceStartRequestStatusSchema,
  sourceReceiptInputSchema,
  type ForgeRefusal,
} from '@archon/workflows/schemas/resource-start';
import { bindingSourceSchema } from '@archon/workflows/schemas/run-metadata';
import { startOverridesSchema } from '@archon/workflows/schemas/start-overrides';
import { getDatabase } from './connection';
import { actRead } from './item-act';
import { isMessageKept } from './kept-messages';
import { isNotAUuid } from './not-a-uuid';
import { sqlInList } from './sql-in-list';
import { retryingReceiptSql } from './retry-chain';
import { storedLimitFields } from './start-limits';
import { parseStoredJson, parseStoredResourceStartIntent } from './stored-intent';
import { toIsoTimestamp } from './timestamps';
import { readableLaunch } from './unreadable-queue';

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

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** The start's id from its row, with its request's id when the read joined it (`request_id`). */
const rowStartId = (row: Record<string, unknown>): string | null =>
  startIdOf({ requestId: textOrNull(row.request_id), recordedId: textOrNull(row.start_id) });

function inspectBinding(row: Record<string, unknown>): StartBindingInspection {
  // Null when the join found no request, or one with a status this binary does not know.
  const requestStatus = resourceStartRequestStatusSchema.safeParse(row.request_status).data ?? null;
  const requestId = textOrNull(row.request_id);
  let requestDisposition: ResourceStartDisposition | null = null;
  if (
    requestId !== null &&
    (requestStatus === 'queued' || requestStatus === 'admitted' || requestStatus === 'skipped')
  ) {
    requestDisposition = disposition({
      id: requestId,
      resource_key: '',
      host_id: '',
      overlap_policy: 'queue',
      status: requestStatus,
      blocker_run_id: textOrNull(row.request_blocker_id),
      blocker_kind:
        row.request_blocker_kind === 'run' || row.request_blocker_kind === 'request'
          ? row.request_blocker_kind
          : null,
      launch: null,
    });
  }
  const retriedBy = textOrNull(row.retried_by);
  const replaced =
    row.replaced_at == null
      ? undefined
      : { at: toIsoTimestamp(row.replaced_at as string | Date), by: String(row.replaced_by) };
  return {
    receiptId: String(row.receipt_id),
    bindingId: String(row.binding_id),
    bindingRevision: textOrNull(row.binding_revision),
    hostId: textOrNull(row.host_id),
    // A retry that committed beside the close stands: the start reads as refused and retried.
    status:
      replaced && retriedBy !== null
        ? 'rejected'
        : (row.preparation_status as StartBindingInspection['status']),
    startId: rowStartId(row),
    codebaseId: textOrNull(row.codebase_id),
    ownerId: textOrNull(row.preparation_owner),
    error: textOrNull(row.preparation_error),
    retry: storedRetry(row),
    forgeRefusal: readForgeRefusal(row.forge_refusal),
    intent: row.intent == null ? null : readStoredIntent(row),
    requestId,
    requestStatus,
    disposition: requestDisposition,
    withdrawn: startWithdrawn({ withdrawnAt: row.withdrawn_at, requestStatus }),
    ...withdrawalOf(row),
    ...(replaced && retriedBy === null ? { replaced } : {}),
    retriedBy,
    ...refusalOf(row.refusal),
  };
}

/** When an owed start is prepared again after a preparation that failed; null for any other. */
export function storedRetry(row: {
  preparation_status?: unknown;
  preparation_attempts?: unknown;
  preparation_retry_at?: unknown;
}): PreparationRetry | null {
  const { preparation_status: status, preparation_attempts: attempts } = row;
  if (attempts == null || row.preparation_retry_at == null) return null;
  if (!OWED_START_BINDING_STATUSES.some(owed => owed === status)) return null;
  return {
    attempts: Number(attempts),
    at: toIsoTimestamp(row.preparation_retry_at as string | Date),
  };
}

/** Who withdrew the binding's start; left out when the row names no withdrawal or it does not read. */
function withdrawalOf(row: Record<string, unknown>): Pick<StartBindingInspection, 'withdrawal'> {
  if (row.withdrawn_at == null || row.withdrawn_via == null) return {};
  const withdrawal = startWithdrawalSchema.safeParse(
    actRead({
      created_at: row.withdrawn_at as string | Date,
      via: String(row.withdrawn_via),
      by_declared: textOrNull(row.withdrawn_by_declared),
      by_user_id: textOrNull(row.withdrawn_by_user_id),
      by_proof: textOrNull(row.withdrawn_by_proof),
      from_run_id: textOrNull(row.withdrawn_from_run_id),
      from_node_path: textOrNull(row.withdrawn_from_node_path),
    })
  );
  return withdrawal.success ? { withdrawal: withdrawal.data } : {};
}

/** The typed refusal a refused binding recorded; left out when it does not read. */
function refusalOf(stored: unknown): Pick<StartBindingInspection, 'refusal'> {
  if (stored == null) return {};
  const refusal = storedBindingRefusalSchema.safeParse(parseStoredJson(stored));
  return refusal.success ? { refusal: refusal.data } : {};
}

export const receiptBindingsSql = `SELECT b.*, r.id AS request_id, r.status AS request_status,
            r.blocker_run_id AS request_blocker_id, r.blocker_kind AS request_blocker_kind,
            (${retryingReceiptSql} LIMIT 1) AS retried_by
       FROM remote_agent_start_receipt_bindings b
       LEFT JOIN remote_agent_resource_start_requests r
         ON r.receipt_id = b.receipt_id AND r.binding_id = b.binding_id
      WHERE b.receipt_id = $1 ORDER BY b.binding_id`;

type ReceiptRow = Record<string, unknown> & {
  received_at: string | Date;
  occurred_at: string | Date | null;
};

async function receiptRow(id: string): Promise<ReceiptRow | undefined> {
  try {
    const receipt = await getDatabase().query<ReceiptRow>(
      'SELECT * FROM remote_agent_start_receipts WHERE id = $1',
      [id]
    );
    return receipt.rows[0];
  } catch (error) {
    if (isNotAUuid(error)) return undefined;
    throw error;
  }
}

/** Mark the refusals among `bindings` of receipt `id` that its message starts, while it is kept. */
async function markMessageKept(id: string, bindings: StartBindingInspection[]): Promise<void> {
  const fromMessage = bindings.filter(
    entry => entry.status === 'rejected' && refusalRedelivers(entry.refusal)
  );
  if (fromMessage.length === 0) return;
  if (await isMessageKept((sql, params) => getDatabase().query(sql, params), id))
    for (const entry of fromMessage) entry.messageKept = true;
}

export async function getStartReceipt(id: string): Promise<StartReceiptInspection | null> {
  const row = await receiptRow(id);
  if (!row) return null;
  const bindings = await getDatabase().query<Record<string, unknown>>(receiptBindingsSql, [id]);
  const readable: StartBindingInspection[] = [];
  const damagedBindings: StartReceiptInspection['damagedBindings'] = [];
  for (const entry of bindings.rows.map(readBindingRow)) {
    if ('document' in entry)
      damagedBindings.push({
        bindingId: entry.bindingId,
        startId: entry.startId,
        error: entry.error.message,
      });
    else readable.push(entry);
  }
  await markMessageKept(id, readable);
  return {
    id: String(row.id),
    sourceInstanceId: String(row.source_instance_id),
    deliveryId: typeof row.delivery_id === 'string' ? row.delivery_id : null,
    contentDigest: String(row.content_digest),
    receivedAt: toIsoTimestamp(row.received_at),
    occurredAt: row.occurred_at === null ? null : toIsoTimestamp(row.occurred_at),
    sourceActor: sourceReceiptInputSchema.shape.sourceActor.parse(
      parseStoredJson(row.source_actor)
    ),
    itemKey: typeof row.item_key === 'string' ? row.item_key : null,
    retries: typeof row.retries_receipt_id === 'string' ? row.retries_receipt_id : null,
    firedSource:
      row.fired_source == null
        ? null
        : bindingSourceSchema.parse(parseStoredJson(row.fired_source)),
    outcome: row.outcome as StartReceiptInspection['outcome'],
    reason: typeof row.reason === 'string' ? row.reason : null,
    bindings: readable,
    damagedBindings,
  };
}

/** See `IResourceStartStore.findStart`. */
export async function findStart(id: string): Promise<ResourceStartRunMetadata | null> {
  const db = getDatabase();
  try {
    const recorded = await db.query<{ receipt_id: string; binding_id: string }>(
      `SELECT CAST(receipt_id AS TEXT) AS receipt_id, binding_id
         FROM remote_agent_start_receipt_bindings WHERE start_id = $1`,
      [id]
    );
    const [row] = recorded.rows;
    if (row) return { receiptId: row.receipt_id, bindingId: row.binding_id };
    const requests = await db.query<{
      receipt_id: string | null;
      binding_id: string | null;
      launch: unknown;
    }>(
      `SELECT CAST(receipt_id AS TEXT) AS receipt_id, binding_id, launch
         FROM remote_agent_resource_start_requests WHERE id = $1`,
      [id]
    );
    const [request] = requests.rows;
    if (request === undefined) return null;
    if (request.receipt_id !== null && request.binding_id !== null)
      return { receiptId: request.receipt_id, bindingId: request.binding_id };
    // A request that was sent back is detached from its binding; its launch still names it.
    return readResourceStartOrigin(readableLaunch(request.launch)?.run.metadata) ?? null;
  } catch (error) {
    if (isNotAUuid(error)) return null;
    throw error;
  }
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
    receivedAt: toIsoTimestamp(row.received_at),
  }));
}

/**
 * Each row is decoded on its own, so one unreadable row cannot hide every pending start on the
 * host: it comes back as a damaged entry naming its receipt and binding, and reading goes on
 * until `limit` bindings are found, since damaged entries do not count toward it.
 */
export async function listPendingStartBindings(options: {
  hostId: string;
  limit?: number;
  receiptIds?: readonly string[];
}): Promise<PendingStartBindingInspection[]> {
  const { receiptIds, limit = 100 } = options;
  if (receiptIds?.length === 0) return [];
  const listed: PendingStartBindingInspection[] = [];
  for (let read = 0, bindings = 0; bindings < limit; ) {
    const params: unknown[] = [options.hostId];
    const claimable = sqlInList(params, CLAIMABLE_START_BINDING_STATUSES);
    const receiptFilter = receiptIds
      ? ` AND b.receipt_id IN (${sqlInList(params, receiptIds)})`
      : '';
    const wanted = limit - bindings;
    const page = `LIMIT $${String(params.push(wanted))} OFFSET $${String(params.push(read))}`;
    const { rows } = await getDatabase().query<Record<string, unknown>>(
      `SELECT b.*, (${retryingReceiptSql} LIMIT 1) AS retried_by FROM remote_agent_start_receipt_bindings b WHERE b.host_id = $1 AND b.preparation_status IN (${claimable})${receiptFilter} ORDER BY b.created_at, b.binding_id ${page}`,
      params
    );
    for (const row of rows) {
      const entry = readBindingRow(row);
      if (!('document' in entry)) bindings += 1;
      listed.push(entry);
    }
    read += rows.length;
    if (rows.length < wanted) break;
  }
  return listed;
}

/** One binding row, or the damaged entry naming it when it does not read. */
function readBindingRow(
  row: Record<string, unknown>
): StartBindingInspection | (DamagedStartReceipt & { bindingId: string; startId: string | null }) {
  try {
    return inspectBinding(row);
  } catch (cause) {
    const receiptId = String(row.receipt_id);
    const bindingId = String(row.binding_id);
    // The parse error's text goes in the message: drain reports render only `message`.
    return {
      document: `remote_agent_start_receipt_bindings(${receiptId}, ${bindingId})`,
      receiptId,
      bindingId,
      startId: rowStartId(row),
      error: new Error(
        `Unreadable start binding '${bindingId}' of receipt '${receiptId}': ${cause instanceof Error ? cause.message : String(cause)}; repair or remove that row of remote_agent_start_receipt_bindings`,
        { cause }
      ),
    };
  }
}
