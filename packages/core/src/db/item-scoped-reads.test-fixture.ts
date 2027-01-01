import { randomUUID } from 'node:crypto';
import { heldStartsQuery, preparingBindingsSql, unpreparedStartsSql } from './install-hold';
import { openItemAsksSql } from './item-asks';
import { openItemWaitsSql } from './item-waits';
import { refusedStartBindingsSql } from './refused-starts';
import { unfinishedRunsSql } from './unfinished-runs';
import { attentionQueueRowsSql } from './workflow-run-lists';

/** Both indexes a start is found by when it names an item (`startBindingsFrom`). */
const BY_ITEM_KEY = ['idx_start_binding_item_key', 'idx_start_receipts_item_key'];

/**
 * The statements one item's read of the attention queue issues where the whole read scans a
 * status, each with the indexes it must be answered from. The SQLite and PostgreSQL plan tests
 * explain them.
 */
export function itemScopedReads(): { sql: string; params: unknown[]; indexes: string[] }[] {
  const key = 'issue-1';
  const runs = Array.from({ length: 20 }, () => randomUUID());
  const read = (indexes: string[], build: (params: unknown[]) => string) => {
    const params: unknown[] = [];
    return { sql: build(params), params, indexes };
  };
  const held = heldStartsQuery({ itemKey: key });
  return [
    read(BY_ITEM_KEY, params => refusedStartBindingsSql(params, key)),
    read(BY_ITEM_KEY, params => preparingBindingsSql(params, key)),
    read(BY_ITEM_KEY, params => unpreparedStartsSql(params, key)),
    { ...held, indexes: BY_ITEM_KEY },
    { sql: openItemAsksSql(key), params: [randomUUID()], indexes: ['idx_item_asks_open'] },
    { sql: openItemWaitsSql(key), params: [randomUUID()], indexes: ['idx_item_waits_open_item'] },
    read([], params => attentionQueueRowsSql(params, runs)),
    read([], params => unfinishedRunsSql(params, runs)),
  ];
}
