/**
 * Asks on an item (`remote_agent_item_asks`): the decisions a completed run left for an
 * operator. A row opens in the write that completes its run and closes once, as answered,
 * withdrawn or replaced. The asks one run left are a set; the write that closes the last
 * open one of a set records `asks_settled` on that run, and writes the starts that settlement
 * causes (asks-settled bindings) in the same transaction. The rows are the item's record of its
 * asks and outlive the run; the events are notices for readers of the run's event tail.
 * Nothing here logs an ask's text.
 */
import { isDeepStrictEqual } from 'node:util';
import {
  storedItemAskSchema,
  type AskClosedEventData,
  type AsksSettledData,
  type ItemAsk,
  type ItemAskAct,
  type ItemAskActInput,
  type ItemAskCloseResult,
  type StoredItemAsk,
} from '@archon/workflows/schemas/item-ask';
import type { AttentionRead } from '@archon/workflows/schemas/attention-degraded';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import {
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
 * Called only when that transaction won the run's change to `completed`. Completions of
 * one workflow on one item serialize, so an item has at most one open set per workflow:
 * the last committed.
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
  // Completions of one workflow on one item serialize here, so the later one's replace
  // sees the earlier set committed and closes it. Under PostgreSQL READ COMMITTED, two
  // overlapping completions would each miss the other's uncommitted insert and both sets
  // would stay open. SQLite has one writer, taken by the run's status update.
  if (getDatabaseType() === 'postgresql')
    await query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      JSON.stringify(['item-asks', run.item_id, run.workflow_name]),
    ]);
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

export async function listOpenItemAsks(): Promise<AttentionRead<StoredItemAsk>[]> {
  const result = await pool.query<AskRow>(
    `SELECT * FROM remote_agent_item_asks WHERE closed_as IS NULL
     ORDER BY created_at, run_id, position`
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
  closedAs: readonly (string | null)[],
  startsOnSettle: StartsOnSettle | undefined
): Promise<readonly SourceReceiptAcceptance[]> {
  const data: AsksSettledData = {
    answered: closedAs.filter(as => as === 'answered').length,
    withdrawn: closedAs.filter(as => as === 'withdrawn').length,
  };
  await insertWorkflowEvent(query, { workflow_run_id: runId, event_type: 'asks_settled', data });
  if (startsOnSettle === undefined) return [];
  // Read after this close, so the closing ask carries its answer.
  const settledSet = await query<AskRow>(
    'SELECT * FROM remote_agent_item_asks WHERE run_id = $1 ORDER BY position',
    [runId]
  );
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

async function closeItemAsk(
  input: { askId: string } & ItemAskActInput,
  write: CloseWrite,
  startsOnSettle: StartsOnSettle | undefined
): Promise<ItemAskCloseResult> {
  const lock = getDatabaseType() === 'postgresql' ? ' FOR UPDATE' : '';
  return getDatabase().withTransaction(async query => {
    const target = await query<{ run_id: string }>(
      'SELECT run_id FROM remote_agent_item_asks WHERE id = $1',
      [input.askId]
    );
    const runId = target.rows[0]?.run_id;
    if (runId === undefined) return { kind: 'not_found' };
    // Lock the whole set before reading it, so two closes racing for its last open ask
    // cannot each see the other open and both skip the settle.
    const set = await query<AskRow>(
      `SELECT * FROM remote_agent_item_asks WHERE run_id = $1 ORDER BY position${lock}`,
      [runId]
    );
    const row = set.rows.find(candidate => candidate.id === input.askId);
    if (row === undefined) return { kind: 'not_found' };
    const before = readAskOrThrow(row);
    const kept = await keptOut(query, before, write, input.by);
    if (kept !== undefined) return kept;

    const at = new Date().toISOString();
    const { by, byProof } = input;
    await query(
      `UPDATE remote_agent_item_asks
       SET closed_as = $2, answer = $3, closed_at = $4, closed_via = $5, closed_by_declared = $6,
           closed_by_user_id = $7, closed_by_proof = $8, closed_from_run_id = $9,
           closed_from_node_path = $10
       WHERE id = $1 AND closed_as IS NULL`,
      [
        input.askId,
        write.as,
        write.as === 'answered' ? JSON.stringify(write.answer) : null,
        at,
        input.via,
        ...answererColumns(input),
        input.fromRun?.runId ?? null,
        input.fromRun?.nodePath ?? null,
      ]
    );
    await insertWorkflowEvent(query, {
      workflow_run_id: runId,
      event_type: write.as === 'answered' ? 'ask_answered' : 'ask_withdrawn',
      data: {
        ask: input.askId,
        via: input.via,
        by,
        byProof,
        fromRun: input.fromRun ?? null,
        ...(write.as === 'answered' ? { answer: write.answer } : {}),
      } satisfies AskClosedEventData,
    });
    const others = set.rows.filter(candidate => candidate.id !== input.askId);
    const settled = others.every(candidate => candidate.closed_as !== null);
    const startReceipts = settled
      ? await recordSettlement(
          query,
          runId,
          [write.as, ...others.map(candidate => candidate.closed_as)],
          startsOnSettle
        )
      : [];
    const after = await query<AskRow>('SELECT * FROM remote_agent_item_asks WHERE id = $1', [
      input.askId,
    ]);
    const closedRow = after.rows[0];
    if (closedRow === undefined)
      throw new Error(`Ask '${input.askId}' was closed but does not read back`);
    return { kind: 'closed', ask: readAskOrThrow(closedRow), settled, startReceipts };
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
