/** The stored starts with no run that are still open (`listStoredStartsWithoutRun`). */
import type { StartWithoutRun } from '@archon/workflows/resource-start-store';
import { OWED_START_BINDING_STATUSES } from '@archon/workflows/schemas/resource-start';
import { startOverridesSchema } from '@archon/workflows/schemas/start-overrides';
import { getDatabase } from './connection';
import { heldIntent } from './install-hold';
import { PRIORITY_ITEMS_CTE, queueOrderSql } from './item-priorities';
import { runCausing } from './refused-starts';
import {
  OPEN_REFUSAL,
  REFUSAL_COLUMNS,
  type RefusedStartRow,
  replacedByStart,
} from './replaced-starts';
import type { TransactionQuery } from './resource-slots';
import { sqlInList } from './sql-in-list';
import { startBindingsFrom } from './start-bindings-sql';
import { parseStoredJson, storedWorkflowName } from './stored-intent';
import { toIsoTimestamp } from './timestamps';
import { readableLaunch } from './unreadable-queue';

/** A start without a run as stored, with what places it and its message, for a search. */
export interface StoredStartWithoutRun extends StartWithoutRun {
  cwd: string | null;
  /** The project of the run that caused it, for a refused one that gives no other. */
  causeCodebaseId: string | null;
  message: string | null;
  /** The row of a refused one, for the question whether a run on its item answers it; else null. */
  refusal: RefusedStartRow | null;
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

type BindingStartRow = RefusedStartRow & { start_overrides: unknown };

/** The binding starts `where` selects, in order `by`; the last columns make the order total. */
async function bindingStarts(
  params: unknown[],
  where: string,
  by: string
): Promise<readonly BindingStartRow[]> {
  const { rows } = await getDatabase().query<BindingStartRow>(
    `SELECT ${REFUSAL_COLUMNS}, b.start_overrides
       ${startBindingsFrom([], undefined)} ${where} ORDER BY ${by}, b.binding_id, b.receipt_id`,
    params
  );
  return rows;
}

function storedStart(row: BindingStartRow): StoredStartWithoutRun {
  const intent = heldIntent(row.intent);
  return {
    startId: row.start_id,
    origin: { receiptId: String(row.receipt_id), bindingId: row.binding_id },
    codebaseId: row.codebase_id,
    cwd: intent?.cwd ?? null,
    causeCodebaseId: null,
    workflow: intent?.workflow ?? null,
    itemKey: row.item_key,
    message: startMessage(row.start_overrides),
    refusal: null,
    refusedAt: null,
  };
}

/**
 * The open refusals no later start replaced. Whether a run answers one is asked once it is placed on
 * its item.
 */
async function refusedStarts(): Promise<StoredStartWithoutRun[]> {
  const db = getDatabase();
  const query: TransactionQuery = (sql, params) => db.query(sql, params);
  const starts: StoredStartWithoutRun[] = [];
  for (const row of await bindingStarts([], OPEN_REFUSAL, 'b.updated_at DESC')) {
    if (await replacedByStart(query, row)) continue;
    starts.push({
      ...storedStart(row),
      causeCodebaseId: (await runCausing(query, row))?.codebaseId ?? null,
      refusal: row,
      refusedAt: toIsoTimestamp(row.updated_at),
    });
  }
  return starts;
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
      causeCodebaseId: null,
      workflow: storedWorkflowName(row.launch),
      itemKey: row.item_key,
      message: launch?.run.user_message ?? null,
      refusal: null,
      refusedAt: null,
    };
  });
}

/**
 * See `IResourceStartStore.listStartsWithoutRun`; `store-adapter` places each in its project and on
 * its item, and drops a refused one that a run there answered. The bindings are read
 * before the queue: a start moves forward from one to the other, so one that moves between the two
 * reads is in both, which the last of them drops, and never in neither.
 */
export async function listStoredStartsWithoutRun(): Promise<StoredStartWithoutRun[]> {
  const params: unknown[] = [];
  const owed = `b.preparation_status IN (${sqlInList(params, OWED_START_BINDING_STATUSES)})`;
  const unprepared = (await bindingStarts(params, owed, 'b.created_at')).map(storedStart);
  const queued = await queuedStarts();
  const moved = new Set(queued.map(({ origin }) => JSON.stringify(origin)));
  return [
    ...unprepared.filter(({ origin }) => !moved.has(JSON.stringify(origin))),
    ...queued,
    ...(await refusedStarts()),
  ];
}
