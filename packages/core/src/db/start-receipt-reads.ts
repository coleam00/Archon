/**
 * Decoding a stored start: a binding row's intent (`readStoredIntent`) and a request row's
 * disposition, which admission and the receipt reads share, and the receipt reads themselves
 * (`archon trigger list` and `trigger inspect`). Both the receipt read and the host's
 * pending-binding list decode each binding row on its own (`readBindingRow`), so one unreadable
 * row cannot hide its siblings or every pending start on the host.
 */
import { z } from 'zod';
import { storedBindingRefusalSchema } from '@archon/workflows/schemas/binding-refusal';
import {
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
import type {
  ResourceStartBindingIntent,
  ResourceStartDisposition,
} from '@archon/workflows/schemas/resource-start';
import {
  CLAIMABLE_START_BINDING_STATUSES,
  checkoutHandoffSchema,
  checkoutPrSchema,
  forgeRefusalSchema,
  OWED_START_BINDING_STATUSES,
  RESTART_SOURCE_ACTOR,
  resourceStartRequestStatusSchema,
  sourceReceiptInputSchema,
  type ForgeRefusal,
} from '@archon/workflows/schemas/resource-start';
import { bindingSourceSchema } from '@archon/workflows/schemas/run-metadata';
import type { OpenRestart } from '@archon/workflows/schemas/start-acceptance';
import { startOverridesSchema } from '@archon/workflows/schemas/start-overrides';
import { getDatabase } from './connection';
import { actRead } from './item-act';
import { storedStartCause } from './item-step';
import { isNotAUuid } from './not-a-uuid';
import type { TransactionQuery } from './resource-slots';
import { sqlInList } from './sql-in-list';
import { storedLimitFields } from './start-limits';
import { parseStoredJson, parseStoredResourceStartIntent } from './stored-intent';
import { toIsoTimestamp } from './timestamps';
import { liveRunCondition } from './workflow-run-reads';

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
  return {
    receiptId: String(row.receipt_id),
    bindingId: String(row.binding_id),
    bindingRevision: textOrNull(row.binding_revision),
    hostId: textOrNull(row.host_id),
    status: row.preparation_status as StartBindingInspection['status'],
    ownerId: textOrNull(row.preparation_owner),
    error: textOrNull(row.preparation_error),
    forgeRefusal: readForgeRefusal(row.forge_refusal),
    intent: row.intent == null ? null : readStoredIntent(row),
    requestId,
    requestStatus,
    disposition: requestDisposition,
    withdrawn: startWithdrawn({ withdrawnAt: row.withdrawn_at, requestStatus }),
    ...withdrawalOf(row),
    retriedBy: textOrNull(row.retried_by),
    ...refusalOf(row.refusal),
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

/**
 * The receipt that retries binding `b`'s refusal: one whose `retries` names `b`'s receipt and
 * which carries `b`'s binding. The retry's once-key admits at most one. One text for the
 * receipt reads (`retriedBy`) and the refused-start listing, which lists a retried refusal as
 * its retry.
 */
export const retryingReceiptSql = `SELECT CAST(rr.id AS TEXT) FROM remote_agent_start_receipts rr
                          JOIN remote_agent_start_receipt_bindings rb ON rb.receipt_id = rr.id
                         WHERE rr.retries_receipt_id = b.receipt_id
                           AND rb.binding_id = b.binding_id`;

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

export async function getStartReceipt(id: string): Promise<StartReceiptInspection | null> {
  const row = await receiptRow(id);
  if (!row) return null;
  const bindings = await getDatabase().query<Record<string, unknown>>(receiptBindingsSql, [id]);
  const readable: StartBindingInspection[] = [];
  const damagedBindings: StartReceiptInspection['damagedBindings'] = [];
  for (const entry of bindings.rows.map(readBindingRow)) {
    if ('document' in entry)
      damagedBindings.push({ bindingId: entry.bindingId, error: entry.error.message });
    else readable.push(entry);
  }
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
 * See `IStartAcceptanceStore.openRestarts`. One statement, so a start moving from its binding to
 * a request to a run is seen in one snapshot. A start sent back to preparation left its old
 * request withdrawn and detached, so what is owed is read from the binding first. An acceptance
 * passes its own `query`, to read inside its transaction.
 */
export async function openRestarts(
  runIds: readonly string[],
  query: TransactionQuery = (sql, params) => getDatabase().query(sql, params)
): Promise<ReadonlyMap<string, OpenRestart>> {
  const open = new Map<string, OpenRestart>();
  if (runIds.length === 0) return open;
  const params: unknown[] = [RESTART_SOURCE_ACTOR];
  const owed = `b.preparation_status IN (${sqlInList(params, OWED_START_BINDING_STATUSES)})`;
  const { rows } = await query<{
    id: string;
    source_actor: unknown;
    status: OpenRestart['status'];
    request_id: string | null;
  }>(
    `SELECT CAST(r.id AS TEXT) AS id, r.source_actor, CAST(q.id AS TEXT) AS request_id,
            CASE WHEN ${owed} THEN 'pending' ELSE q.status END AS status
       FROM remote_agent_start_receipts r
       JOIN remote_agent_start_receipt_bindings b ON b.receipt_id = r.id
       LEFT JOIN remote_agent_resource_start_requests q
         ON q.receipt_id = b.receipt_id AND q.binding_id = b.binding_id
       LEFT JOIN remote_agent_workflow_runs w ON w.id = q.id
      WHERE r.source_instance_id = $1
        AND (${owed} OR q.status = 'queued'
          OR (q.status = 'admitted' AND ${liveRunCondition('w')}))
      ORDER BY r.received_at, r.id`,
    params
  );
  for (const row of rows) {
    const cause = storedStartCause({
      id: row.id,
      sourceInstanceId: RESTART_SOURCE_ACTOR,
      sourceActor: row.source_actor,
    });
    if (cause?.kind !== 'restart' || !runIds.includes(cause.runId) || open.has(cause.runId))
      continue;
    open.set(cause.runId, {
      receiptId: row.id,
      status: row.status,
      runId: row.status === 'pending' ? null : row.request_id,
    });
  }
  return open;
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
): StartBindingInspection | (DamagedStartReceipt & { bindingId: string }) {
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
      error: new Error(
        `Unreadable start binding '${bindingId}' of receipt '${receiptId}': ${cause instanceof Error ? cause.message : String(cause)}; repair or remove that row of remote_agent_start_receipt_bindings`,
        { cause }
      ),
    };
  }
}
