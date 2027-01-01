/** The stored starts with no run that are still open (`listStoredStartsWithoutRun`). */
import type { StartWithoutRun } from '@archon/workflows/resource-start-store';
import { OWED_START_BINDING_STATUSES } from '@archon/workflows/schemas/resource-start';
import { startOverridesSchema } from '@archon/workflows/schemas/start-overrides';
import { getDatabase } from './connection';
import { heldIntent } from './install-hold';
import { PRIORITY_ITEMS_CTE, queueOrderSql } from './item-priorities';
import { OPEN_REFUSAL } from './replaced-starts';
import { sqlInList } from './sql-in-list';
import { startBindingsFrom } from './start-bindings-sql';
import { parseStoredJson, storedWorkflowName } from './stored-intent';
import { toIsoTimestamp } from './timestamps';
import { readableLaunch } from './unreadable-queue';

/** A start without a run as stored, with the folder that places one that records no project. */
export type StoredStartWithoutRun = StartWithoutRun & { cwd: string | null };

interface BindingRow {
  receipt_id: string;
  binding_id: string;
  start_id: string | null;
  codebase_id: string | null;
  intent: unknown;
  start_overrides: unknown;
  item_key: string | null;
  updated_at: string | Date;
}

/** The message the operator who started it gave; null when there is none or it does not read. */
function startMessage(overrides: unknown): string | null {
  if (overrides == null) return null;
  try {
    return startOverridesSchema.safeParse(parseStoredJson(overrides)).data?.message ?? null;
  } catch {
    // Malformed JSON: the read of the start itself says that its record is damaged.
    return null;
  }
}

/** The binding starts `where` selects, in order `by`; the last columns make the order total. */
async function bindingStarts(
  params: unknown[],
  where: string,
  by: string,
  refused: boolean
): Promise<StoredStartWithoutRun[]> {
  const { rows } = await getDatabase().query<BindingRow>(
    `SELECT b.receipt_id, b.binding_id, b.start_id, b.codebase_id, b.intent, b.start_overrides,
            b.updated_at, COALESCE(b.item_key, r.item_key) AS item_key
       ${startBindingsFrom([], undefined)} ${where} ORDER BY ${by}, b.binding_id, b.receipt_id`,
    params
  );
  return rows.map(row => {
    const intent = heldIntent(row.intent);
    return {
      startId: row.start_id,
      origin: { receiptId: String(row.receipt_id), bindingId: row.binding_id },
      codebaseId: row.codebase_id,
      cwd: intent?.cwd ?? null,
      workflow: intent?.workflow ?? null,
      itemKey: row.item_key,
      message: startMessage(row.start_overrides),
      refusedAt: refused ? toIsoTimestamp(row.updated_at) : null,
    };
  });
}

async function queuedStarts(): Promise<StoredStartWithoutRun[]> {
  const { rows } = await getDatabase().query<{
    id: string;
    receipt_id: string | null;
    binding_id: string | null;
    launch: unknown;
    item_key: string | null;
  }>(
    `WITH RECURSIVE ${PRIORITY_ITEMS_CTE}
     SELECT r.id, r.receipt_id, r.binding_id, r.launch, i.key AS item_key
       FROM remote_agent_resource_start_requests r
       LEFT JOIN remote_agent_items i ON i.id = r.item_id
      WHERE r.status = 'queued' ORDER BY ${queueOrderSql('r')}`
  );
  return rows.map(row => {
    const launch = readableLaunch(row.launch);
    return {
      startId: String(row.id),
      origin:
        row.receipt_id === null || row.binding_id === null
          ? null
          : { receiptId: String(row.receipt_id), bindingId: row.binding_id },
      codebaseId: launch?.run.codebase_id ?? null,
      cwd: launch?.execution.cwd ?? null,
      workflow: storedWorkflowName(row.launch),
      itemKey: row.item_key,
      message: launch?.run.user_message ?? null,
      refusedAt: null,
    };
  });
}

/**
 * See `IResourceStartStore.listStartsWithoutRun`; `store-adapter` places each in its project. The
 * bindings are read before the queue: a start moves forward from one to the other, so one that
 * moves between the two reads is in both, which the last of them drops, and never in neither.
 */
export async function listStoredStartsWithoutRun(): Promise<StoredStartWithoutRun[]> {
  const params: unknown[] = [];
  const owed = `b.preparation_status IN (${sqlInList(params, OWED_START_BINDING_STATUSES)})`;
  const unprepared = await bindingStarts(params, owed, 'b.created_at', false);
  const queued = await queuedStarts();
  const moved = new Set(queued.map(({ origin }) => JSON.stringify(origin)));
  const refused = await bindingStarts([], OPEN_REFUSAL, 'b.updated_at DESC', true);
  return [
    ...unprepared.filter(({ origin }) => !moved.has(JSON.stringify(origin))),
    ...queued,
    ...refused,
  ];
}
