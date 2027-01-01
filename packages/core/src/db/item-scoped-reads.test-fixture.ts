import { randomUUID } from 'node:crypto';
import { heldStartsQuery, preparingBindingsSql, unpreparedStartsSql } from './install-hold';
import { openItemAsksSql } from './item-asks';
import { openItemWaitsSql } from './item-waits';
import { refusedStartBindingsSql } from './refused-starts';
import { unfinishedRunsSql } from './unfinished-runs';
import { attentionQueueRowsSql } from './workflow-run-lists';

/** Indexes a read must be answered from, each with the column it must be sought by. */
type Seeks = Readonly<Record<string, string>>;

/** Both indexes a start is found by when it names an item (`startBindingsFrom`). */
const BY_ITEM_KEY: Seeks = {
  idx_start_binding_item_key: 'item_key',
  idx_start_receipts_item_key: 'item_key',
};

/**
 * The statements one item's read of the attention queue issues where the whole read scans a
 * status, each with the indexes it must be answered from (`seeks`). The SQLite and PostgreSQL plan tests
 * explain them.
 */
export function itemScopedReads(): { sql: string; params: unknown[]; seeks: Seeks }[] {
  const key = 'issue-1';
  const runs = Array.from({ length: 20 }, () => randomUUID());
  const read = (seeks: Seeks, build: (params: unknown[]) => string) => {
    const params: unknown[] = [];
    return { sql: build(params), params, seeks };
  };
  const held = heldStartsQuery({ itemKey: key });
  return [
    read(BY_ITEM_KEY, params => refusedStartBindingsSql(params, key)),
    read(BY_ITEM_KEY, params => preparingBindingsSql(params, key)),
    read(BY_ITEM_KEY, params => unpreparedStartsSql(params, key)),
    { ...held, seeks: BY_ITEM_KEY },
    { sql: openItemAsksSql(key), params: [randomUUID()], seeks: { idx_item_asks_open: 'item_id' } },
    {
      sql: openItemWaitsSql(key),
      params: [randomUUID()],
      seeks: { idx_item_waits_open_item: 'item_id' },
    },
    read({}, params => attentionQueueRowsSql(params, runs)),
    read({}, params => unfinishedRunsSql(params, runs)),
  ];
}
