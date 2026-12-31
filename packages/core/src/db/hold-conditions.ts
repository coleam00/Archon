/**
 * How a stored condition is judged (`readCondition`) from the facts the SQL stores hold: the
 * recorded merges, ends, links and changes, and what the forge last said of an awaited pull
 * request (`pull-request-reads.ts`). The conditions on an item are found by the walk admission
 * reads (`holdItemChains`).
 */
import {
  readCondition,
  type WaitsFor,
  type ConditionFacts,
  type ConditionRead,
  type FailedChangeRead,
} from '@archon/workflows/hold-condition';
import type { Hold, HoldAllow, HoldUntil, UnmetHoldCause } from '@archon/workflows/schemas/hold';
import { itemsOfChange } from './item-changes';
import { partOfClosureCte } from './item-priorities';
import { failureOf, type PullRequestReadColumns } from './pull-request-reads';
import type { TransactionQuery } from './resource-slots';
import { workOrderStoreOnce } from './work-order-store';

/** A hold as stored: a condition says what it waits for, and nothing yet says whether it is so. */
export type StoredHold = Omit<Hold, 'until'> & {
  until: WaitsFor | { kind: 'unreadable'; why: string } | null;
};
export interface StoredHolds {
  holds: StoredHold[];
  allows: HoldAllow[];
}
/** A hold no condition ends: what a scope itself has set. */
export type OwnHold = Hold & { until: null };
export const isOwnHold = (hold: StoredHold): hold is OwnHold => hold.until === null;

/** A hold, and why its condition needs a person, if it does (`ConditionRead`). */
interface Judged {
  hold: Hold;
  cause: UnmetHoldCause | null;
}

/**
 * Judges the conditions among the holds it is given; the others pass through and cost no read.
 * What each waits for is judged once per judge, against every condition in `stored`.
 */
export function conditionJudge(
  query: TransactionQuery,
  stored: StoredHolds,
  chains: HoldItemChains
): (holds: readonly StoredHold[]) => Promise<Judged[]> {
  const facts = conditionFacts(query, stored, chains);
  const reads = new Map<string, Promise<ConditionRead>>();
  const judge = async ({ until, ...hold }: StoredHold): Promise<Judged> => {
    if (until === null) return { hold: { ...hold, until }, cause: null };
    if (until.kind === 'unreadable') {
      const read = { answer: 'not_yet', why: until.why, at: new Date().toISOString() } as const;
      return { hold: { ...hold, until: { kind: until.kind, read } }, cause: null };
    }
    const id = until.kind === 'item_landed' ? until.item.id : until.pullRequest;
    const reading = reads.get(id) ?? readCondition(facts, until);
    reads.set(id, reading);
    const read = await reading;
    return { hold: { ...hold, until: untilRead(until, read) }, cause: read.cause };
  };
  return async holds => {
    const judged: Judged[] = [];
    for (const hold of holds) judged.push(await judge(hold));
    return judged;
  };
}

/**
 * A condition with what a judgement found. Items are read now; a pull request was read when its
 * forge was last asked.
 */
export function untilRead(until: WaitsFor, { answer, why }: ConditionRead): HoldUntil {
  const now = new Date().toISOString();
  return until.kind === 'item_landed'
    ? { ...until, read: { answer, why, at: now } }
    : {
        kind: until.kind,
        pullRequest: until.pullRequest,
        read: { answer, why, at: until.last.at ?? now },
      };
}

/** What a judgement reads; the conditions are those on the chain an admission of the item reads. */
export function conditionFacts(
  query: TransactionQuery,
  { holds }: StoredHolds,
  chains: HoldItemChains
): ConditionFacts {
  let failed: ReturnType<typeof readFailedChangeReads> | undefined;
  return {
    store: workOrderStoreOnce(query),
    conditionsOn: async itemId => {
      const chain = (await chains()).get(itemId);
      return holds.flatMap(({ target, until }) =>
        target.scope === 'item' &&
        until !== null &&
        until.kind !== 'unreadable' &&
        chain?.has(target.item.id)
          ? [{ held: target.item, awaited: until }]
          : []
      );
    },
    itemsOfChange: urls => itemsOfChange(query, urls),
    failedChangeReads: () => (failed ??= readFailedChangeReads(query)),
  };
}

async function readFailedChangeReads(
  query: TransactionQuery
): Promise<Map<string, FailedChangeRead>> {
  const { rows } = await query<
    { item_id: string; change: string } & Pick<
      PullRequestReadColumns,
      'failure_kind' | 'failure' | 'asks_since'
    >
  >(
    `SELECT CAST(c.item_id AS TEXT) AS item_id, c.change, r.failure_kind, r.failure, r.asks_since
       FROM remote_agent_pull_request_reads r
       JOIN remote_agent_item_changes c ON c.change = r.pull_request
      WHERE r.failure IS NOT NULL`
  );
  return new Map(
    rows.flatMap(row => {
      const failure = failureOf(row);
      return failure === null ? [] : [[row.item_id, { change: row.change, failure }] as const];
    })
  );
}

/**
 * For each item on the chain of an item a hold or allow names, the named items on its chain:
 * itself when named, and those it is `part_of` (`partOfClosureCte`, the walk priority reads).
 */
async function readHoldItemChains(query: TransactionQuery): Promise<Map<string, Set<string>>> {
  const rows = await query<{ item_id: string; source_id: string }>(
    `WITH RECURSIVE ${partOfClosureCte(
      'held_items',
      `SELECT item_id FROM remote_agent_holds WHERE scope = 'item'
       UNION SELECT item_id FROM remote_agent_until_holds
       UNION SELECT item_id FROM remote_agent_hold_allows WHERE scope = 'item'`
    )}
     SELECT item_id, source_id FROM held_items`
  );
  const chains = new Map<string, Set<string>>();
  for (const row of rows.rows) {
    const item = String(row.item_id);
    const sources = chains.get(item) ?? new Set<string>();
    sources.add(String(row.source_id));
    chains.set(item, sources);
  }
  return chains;
}

/** `readHoldItemChains`, read on first use and once. */
export type HoldItemChains = () => ReturnType<typeof readHoldItemChains>;
export function holdItemChains(query: TransactionQuery): HoldItemChains {
  let read: ReturnType<HoldItemChains> | undefined;
  return () => (read ??= readHoldItemChains(query));
}
