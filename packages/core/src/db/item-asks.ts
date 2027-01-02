/**
 * Asks on an item (`remote_agent_item_asks`): the decisions a completed run left for an
 * operator. A row opens in the write that completes its run and closes once, as answered,
 * withdrawn or replaced; an expiry is an answer the engine gives at the ask's deadline. The asks
 * one run left are a set; the write that closes the last
 * open one of a set records `asks_settled` on that run, and writes the starts that settlement
 * causes (asks-settled bindings) in the same transaction. The rows are the item's record of its
 * asks and outlive the run; the events are notices for readers of the run's event tail.
 * Nothing here logs an ask's text.
 */
import { isDeepStrictEqual } from 'node:util';
import {
  isAskDue,
  storedItemAskSchema,
  type AskClosedEventData,
  type AsksSettledData,
  type ItemAsk,
  type ItemAskAct,
  type ItemAskActInput,
  type ItemAskCloseResult,
  type ItemAsksExpiry,
  type StoredItemAsk,
} from '@archon/workflows/schemas/item-ask';
import type { AttentionRead } from '@archon/workflows/schemas/attention-degraded';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import { ENGINE_RECORD_SURFACE } from '@archon/workflows/schemas/record-surface';
import {
  EXPIRED_ATTENTION_ANSWER,
  isAttentionExpiry,
  storedAttentionAnswerSchema,
  type AttentionAnswer,
} from '@archon/workflows/schemas/run-wait';
import { getDatabase, getDatabaseType, pool } from './connection';
import type { TransactionQuery } from './resource-slots';
import { toIsoTimestamp } from './timestamps';
import { insertStartReceipt } from './start-receipt-writes';
import { changeHandOffIncomplete, recordRefusedHandoffStops } from './item-stops';
import { insertWorkflowEvent, readEventRowsIn } from './workflow-events';
import { descendantRunIds } from './items';
import { ITEM_ANSWER_EVENT_TYPES, type ItemAnswerRows } from '@archon/workflows/item-answers';
import { readItemRulingsIn } from './item-rulings';
import { getLog } from './workflow-run-shared';
import { claimBlockingIn } from './attention-claims';
import { answererColumns, answererRead } from './item-act';
import { askItemRef } from '@archon/workflows/attention-item-refs';

interface AskRow {
  id: string;
  item_id: string;
  run_id: string;
  workflow_name: string;
  position: number | string;
  ask: unknown;
  created_at: string | Date;
  closed_as: string | null;
  answer: unknown;
  closed_at: string | Date | null;
  closed_via: string | null;
  closed_by_declared: string | null;
  closed_by_user_id: string | null;
  closed_by_proof: string | null;
  closed_from_run_id: string | null;
  closed_from_node_path: string | null;
  replaced_by_run_id: string | null;
}

/** SQLite returns a JSON column as text, PostgreSQL as the parsed value. */
function jsonColumn(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

class UnreadableAskError extends Error {
  constructor(readonly askId: string) {
    super(`Ask '${askId}' is stored in a form this binary cannot read.`);
    this.name = 'UnreadableAskError';
  }
}

function closeAct(row: AskRow): ItemAskAct {
  return {
    at: toIsoTimestamp(row.closed_at ?? ''),
    // NOT NULL whenever the row is answered or withdrawn; a missing value fails the read.
    via: (row.closed_via ?? '') as ItemAskAct['via'],
    ...answererRead(row.closed_by_declared, row.closed_by_user_id, row.closed_by_proof),
    fromRun:
      row.closed_from_run_id === null
        ? null
        : { runId: row.closed_from_run_id, nodePath: row.closed_from_node_path ?? '' },
  };
}

function closure(row: AskRow): StoredItemAsk['closed'] | undefined {
  switch (row.closed_as) {
    case null:
      return null;
    case 'answered': {
      const answer = storedAttentionAnswerSchema.safeParse(jsonColumn(row.answer));
      return answer.success
        ? { as: 'answered', answer: answer.data, act: closeAct(row) }
        : undefined;
    }
    case 'withdrawn':
      return { as: 'withdrawn', act: closeAct(row) };
    case 'replaced':
      return row.replaced_by_run_id === null || row.closed_at === null
        ? undefined
        : { as: 'replaced', at: toIsoTimestamp(row.closed_at), byRunId: row.replaced_by_run_id };
    default:
      return undefined;
  }
}

/** The row as an ask, or undefined when it does not read; the caller reports which. */
function readAsk(row: AskRow): StoredItemAsk | undefined {
  const ask = storedItemAskSchema.safeParse(jsonColumn(row.ask));
  const closed = closure(row);
  if (!ask.success || closed === undefined) return undefined;
  return {
    id: row.id,
    itemId: String(row.item_id),
    runId: row.run_id,
    workflowName: row.workflow_name,
    position: Number(row.position),
    ask: ask.data,
    openedAt: toIsoTimestamp(row.created_at),
    closed,
  };
}

function readAskOrThrow(row: AskRow): StoredItemAsk {
  const read = readAsk(row);
  if (read !== undefined) return read;
  // The parse error can quote the stored text.
  getLog().error({ askId: row.id }, 'item_ask_unreadable');
  throw new UnreadableAskError(row.id);
}

/**
 * Open the asks a completed run left, inside the transaction that completes it, after
 * closing as `replaced` the asks still open from the same workflow on the same item.
 * Called only when that transaction won the run's change to `completed`, and holds the item's
 * turn (`takeItemTurn`): the later of two completions then sees the earlier set committed and
 * closes it, so an item has at most one open set per workflow, the last committed.
 */
export async function openItemAsksForCompletedRun(
  query: TransactionQuery,
  runId: string,
  asks: readonly ItemAsk[]
): Promise<void> {
  const found = await query<{ item_id: string | null; workflow_name: string }>(
    'SELECT item_id, workflow_name FROM remote_agent_workflow_runs WHERE id = $1',
    [runId]
  );
  const run = found.rows[0];
  if (run === undefined) throw new Error(`Run '${runId}' was not found while opening its asks`);
  if (run.item_id === null) {
    if (asks.length > 0)
      throw new Error(`Run '${runId}' left asks but has no item; an ask belongs to an item`);
    return;
  }
  const now = new Date().toISOString();
  await query(
    `UPDATE remote_agent_item_asks
     SET closed_as = 'replaced', closed_at = $1, replaced_by_run_id = $2
     WHERE item_id = $3 AND workflow_name = $4 AND closed_as IS NULL`,
    [now, runId, run.item_id, run.workflow_name]
  );
  for (const [position, ask] of asks.entries())
    await query(
      `INSERT INTO remote_agent_item_asks (item_id, run_id, workflow_name, position, ask, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [run.item_id, runId, run.workflow_name, position, JSON.stringify(ask), now]
    );
}

function readAsks(rows: readonly AskRow[]): AttentionRead<StoredItemAsk>[] {
  return rows.map(row => {
    const read = readAsk(row);
    if (read !== undefined) return read;
    getLog().error({ askId: row.id }, 'item_ask_unreadable');
    // The queue names an unreadable entry by run: the run that left the ask.
    return { type: 'degraded', reason: 'run_unreadable', runId: row.run_id };
  });
}

/** The read behind `listOpenItemAsks`, named so a test can explain it. */
export const openItemAsksSql = (
  itemId?: string
): string => `SELECT * FROM remote_agent_item_asks WHERE closed_as IS NULL${itemId === undefined ? '' : ' AND item_id = $1'}
     ORDER BY created_at, run_id, position`;

export async function listOpenItemAsks(itemId?: string): Promise<AttentionRead<StoredItemAsk>[]> {
  const result = await pool.query<AskRow>(
    openItemAsksSql(itemId),
    itemId === undefined ? [] : [itemId]
  );
  return readAsks(result.rows);
}

export async function listItemAsks(itemId: string): Promise<AttentionRead<StoredItemAsk>[]> {
  const result = await pool.query<AskRow>(
    `SELECT * FROM remote_agent_item_asks WHERE item_id = $1
     ORDER BY created_at, run_id, position`,
    [itemId]
  );
  return readAsks(result.rows);
}

export async function getItemAsk(id: string): Promise<StoredItemAsk | null> {
  const result = await pool.query<AskRow>('SELECT * FROM remote_agent_item_asks WHERE id = $1', [
    id,
  ]);
  const row = result.rows[0];
  return row === undefined ? null : readAskOrThrow(row);
}

/**
 * Record that the set `runId` left is settled, and write the starts the settlement causes:
 * they commit with it, so they exist exactly when it does, and a set settles once, so each
 * is written once.
 */
async function recordSettlement(
  query: TransactionQuery,
  runId: string,
  startsOnSettle: StartsOnSettle | undefined
): Promise<readonly SourceReceiptAcceptance[]> {
  // Read after this close, so the closing asks carry their answers.
  const settledSet = await query<AskRow>(
    'SELECT * FROM remote_agent_item_asks WHERE run_id = $1 ORDER BY position',
    [runId]
  );
  const answered = settledSet.rows.filter(row => row.closed_as === 'answered');
  const expired = answered.filter(row =>
    isAttentionExpiry({
      answer: storedAttentionAnswerSchema.safeParse(jsonColumn(row.answer)).data,
      answeredVia: row.closed_via,
    })
  ).length;
  const data: AsksSettledData = {
    answered: answered.length,
    withdrawn: settledSet.rows.filter(row => row.closed_as === 'withdrawn').length,
    ...(expired === 0 ? {} : { expired }),
  };
  await insertWorkflowEvent(query, { workflow_run_id: runId, event_type: 'asks_settled', data });
  if (startsOnSettle === undefined) return [];
  const itemId = settledSet.rows[0]?.item_id;
  const { receipts, unread, read } = startsOnSettle(
    settledSet.rows.map(readAskOrThrow),
    await readRunMetadataIn(query, runId),
    itemId === undefined
      ? { events: [], asks: [], rulings: [] }
      : await readItemAnswerRowsIn(query, itemId)
  );
  for (const receipt of receipts) await insertStartReceipt(query, receipt);
  await recordRefusedHandoffStops(query, receipts);
  // The settlement is the hand-off of the asks-settled files it read, and is incomplete for
  // the files that did not read: the asking run's stop says so, as its completion's does.
  await changeHandOffIncomplete(query, runId, new Set(read), unread);
  return receipts;
}

/**
 * Inside a transaction: the metadata of the run that left asks or waits, for the start that
 * follows it; null when the run was deleted.
 */
export async function readRunMetadataIn(
  query: TransactionQuery,
  runId: string
): Promise<{ metadata: Record<string, unknown> } | null> {
  const found = await query<{ metadata: unknown }>(
    'SELECT metadata FROM remote_agent_workflow_runs WHERE id = $1',
    [runId]
  );
  const row = found.rows[0];
  if (row === undefined) return null;
  const metadata = jsonColumn(row.metadata);
  return {
    metadata:
      metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)
        ? (metadata as Record<string, unknown>)
        : {},
  };
}

/**
 * Inside a transaction: the rows the item's answers are built from (`itemAnswerTimeline`),
 * so an answer closed in this transaction is in them. The events are read from the item's
 * run tree as the item read reads it: every run on the item, observers included, and every
 * run below those. Degrading, not throwing: an old unreadable row fails only a binding that
 * reads the item's answers.
 */
export async function readItemAnswerRowsIn(
  query: TransactionQuery,
  itemId: string
): Promise<ItemAnswerRows> {
  const found = await query<AskRow>(
    `SELECT * FROM remote_agent_item_asks WHERE item_id = $1
     ORDER BY created_at, run_id, position`,
    [itemId]
  );
  const own = await query<{ id: string }>(
    'SELECT id FROM remote_agent_workflow_runs WHERE item_id = $1',
    [itemId]
  );
  const tree = [...own.rows.map(run => run.id), ...(await descendantRunIds(query, itemId))];
  return {
    events: await readEventRowsIn(query, tree, ITEM_ANSWER_EVENT_TYPES),
    asks: readAsks(found.rows),
    rulings: await readItemRulingsIn(query, itemId),
  };
}

type CloseWrite = { as: 'answered'; answer: AttentionAnswer } | { as: 'withdrawn' };

/** What an earlier close means for this one: the same close changes nothing; another stands. */
function priorClose(ask: StoredItemAsk, write: CloseWrite): ItemAskCloseResult | undefined {
  const { closed } = ask;
  if (closed === null) return undefined;
  const same =
    closed.as === write.as &&
    (write.as !== 'answered' ||
      (closed.as === 'answered' && isDeepStrictEqual(closed.answer, write.answer)));
  return same ? { kind: 'unchanged', ask } : { kind: 'refused', ask };
}

/**
 * What keeps this close from writing: an earlier close of the ask (`priorClose`), or else
 * another operator's live claim on it, read in the close's transaction.
 */
async function keptOut(
  query: TransactionQuery,
  ask: StoredItemAsk,
  write: CloseWrite,
  by: ItemAskActInput['by']
): Promise<ItemAskCloseResult | undefined> {
  const prior = priorClose(ask, write);
  if (prior !== undefined) return prior;
  const heldBy = await claimBlockingIn(query, askItemRef(ask.id), by);
  return heldBy === undefined ? undefined : { kind: 'claim_held', claim: heldBy };
}

/**
 * Builds the starts a settled set causes, inside the settling transaction: the set's rows
 * after this close, the metadata of the run that left them, null when it was deleted, and
 * the rows of the set's item's answers after this close (`readItemAnswerRowsIn`). See
 * `createAsksSettledStarts` in core's workflows.
 */
export type StartsOnSettle = (
  rows: readonly StoredItemAsk[],
  run: { metadata: Record<string, unknown> } | null,
  item: ItemAnswerRows
) => SettledHandOff;

/**
 * What a settlement hands on: the receipts it writes, the asks-settled files it read (`read`,
 * handed on whether or not they bind this set), and the files that did not read and may bind
 * it (`unread`), which the asking run's stop lists until a retry hands the set on to them.
 */
export interface SettledHandOff {
  receipts: readonly SourceReceiptAcceptance[];
  read: readonly string[];
  unread: readonly TriggerFileReport[];
}

/**
 * Inside a transaction: every ask of the set `askId` belongs to, or undefined when no ask has the
 * id. The whole set is locked before it is read, so two closes racing for its last open ask
 * cannot each see the other open and both skip the settle.
 */
async function lockSetOf(
  query: TransactionQuery,
  askId: string
): Promise<{ runId: string; rows: readonly AskRow[] } | undefined> {
  const lock = getDatabaseType() === 'postgresql' ? ' FOR UPDATE' : '';
  const target = await query<{ run_id: string }>(
    'SELECT run_id FROM remote_agent_item_asks WHERE id = $1',
    [askId]
  );
  const runId = target.rows[0]?.run_id;
  if (runId === undefined) return undefined;
  const set = await query<AskRow>(
    `SELECT * FROM remote_agent_item_asks WHERE run_id = $1 ORDER BY position${lock}`,
    [runId]
  );
  return { runId, rows: set.rows };
}

/**
 * Inside the transaction that locked `set`: close its open asks `askIds` with one write each,
 * and settle the set when no other is left open. The one way an ask closes as answered or
 * withdrawn, whoever does it.
 */
async function closeAsksOf(
  query: TransactionQuery,
  set: { runId: string; rows: readonly AskRow[] },
  askIds: readonly string[],
  write: CloseWrite,
  act: ItemAskActInput,
  startsOnSettle: StartsOnSettle | undefined
): Promise<{ settled: boolean; startReceipts: readonly SourceReceiptAcceptance[] }> {
  const at = new Date().toISOString();
  const { via, by, byProof, fromRun } = act;
  for (const askId of askIds) {
    await query(
      `UPDATE remote_agent_item_asks
       SET closed_as = $2, answer = $3, closed_at = $4, closed_via = $5, closed_by_declared = $6,
           closed_by_user_id = $7, closed_by_proof = $8, closed_from_run_id = $9,
           closed_from_node_path = $10
       WHERE id = $1 AND closed_as IS NULL`,
      [
        askId,
        write.as,
        write.as === 'answered' ? JSON.stringify(write.answer) : null,
        at,
        via,
        ...answererColumns(act),
        fromRun?.runId ?? null,
        fromRun?.nodePath ?? null,
      ]
    );
    await insertWorkflowEvent(query, {
      workflow_run_id: set.runId,
      event_type: write.as === 'answered' ? 'ask_answered' : 'ask_withdrawn',
      data: {
        ask: askId,
        via,
        by,
        byProof,
        fromRun: fromRun ?? null,
        ...(write.as === 'answered' ? { answer: write.answer } : {}),
      } satisfies AskClosedEventData,
    });
  }
  const settled = set.rows.every(row => row.closed_as !== null || askIds.includes(row.id));
  return {
    settled,
    startReceipts: settled ? await recordSettlement(query, set.runId, startsOnSettle) : [],
  };
}

async function closeItemAsk(
  input: { askId: string } & ItemAskActInput,
  write: CloseWrite,
  startsOnSettle: StartsOnSettle | undefined
): Promise<ItemAskCloseResult> {
  return getDatabase().withTransaction(async query => {
    const set = await lockSetOf(query, input.askId);
    const row = set?.rows.find(candidate => candidate.id === input.askId);
    if (set === undefined || row === undefined) return { kind: 'not_found' };
    const kept = await keptOut(query, readAskOrThrow(row), write, input.by);
    if (kept !== undefined) return kept;
    const closed = await closeAsksOf(query, set, [input.askId], write, input, startsOnSettle);
    const after = await query<AskRow>('SELECT * FROM remote_agent_item_asks WHERE id = $1', [
      input.askId,
    ]);
    const closedRow = after.rows[0];
    if (closedRow === undefined)
      throw new Error(`Ask '${input.askId}' was closed but does not read back`);
    return { kind: 'closed', ask: readAskOrThrow(closedRow), ...closed };
  });
}

export function answerItemAsk(
  input: { askId: string; answer: AttentionAnswer } & ItemAskActInput,
  startsOnSettle?: StartsOnSettle
): Promise<ItemAskCloseResult> {
  return closeItemAsk(input, { as: 'answered', answer: input.answer }, startsOnSettle);
}

export function withdrawItemAsk(
  input: { askId: string } & ItemAskActInput,
  startsOnSettle?: StartsOnSettle
): Promise<ItemAskCloseResult> {
  return closeItemAsk(input, { as: 'withdrawn' }, startsOnSettle);
}

/** Answer the due asks of a set `expired` (see `IWorkflowStore.expireItemAsks`). */
export async function expireItemAsks(
  { askId, now }: { askId: string; now: Date },
  startsOnSettle?: StartsOnSettle
): Promise<ItemAsksExpiry> {
  return getDatabase().withTransaction(async query => {
    const set = await lockSetOf(query, askId);
    if (set === undefined) throw new Error(`Ask '${askId}' was not found while expiring its set`);
    const due = set.rows.flatMap(row => {
      const ask = row.closed_as === null ? readAsk(row) : undefined;
      return ask !== undefined && isAskDue(ask, now) ? [ask.id] : [];
    });
    const { runId } = set;
    if (due.length === 0) return { runId, expired: 0, settled: false, startReceipts: [] };
    const closed = await closeAsksOf(
      query,
      set,
      due,
      { as: 'answered', answer: EXPIRED_ATTENTION_ANSWER },
      { via: ENGINE_RECORD_SURFACE, by: null, byProof: null, fromRun: null },
      startsOnSettle
    );
    return { runId, expired: due.length, ...closed };
  });
}
