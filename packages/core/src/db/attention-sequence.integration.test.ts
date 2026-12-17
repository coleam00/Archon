/**
 * The attention signal across two handles on one SQLite file, as two processes hold it: a
 * write through one wakes a feed waiting on the other well inside the backstop, and the
 * waiter reads the list only when it starts and when it is woken.
 */
import { afterEach, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';
import type { AttentionList, AttentionQueueItem } from '@archon/workflows/attention-queue';
import { SqliteAdapter } from './adapters/sqlite';
import { createAttentionSequenceWatcher } from './attention-sequence';
import { waitForAttentionChange } from '../operations/attention-feed-cursor';

const trackTempRoot = trackTempRoots();
const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.close();
});

/** A claimed ask as the feed would list it: one item per claim row. */
function claimed(ref: string): AttentionQueueItem {
  return {
    kind: 'attention',
    ref,
    project: null,
    priority: false,
    revision: 1,
    labels: {},
    pausedAt: '2026-12-01T00:00:00.000Z',
    message: 'Ship it?',
    form: 'approval',
    options: [],
  };
}

test('a write through another handle wakes the waiter at once, after one read', async () => {
  const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'attention-sequence-')));
  try {
    const file = join(root, 'archon.db');
    const waiter = new SqliteAdapter(file);
    const writer = new SqliteAdapter(file);
    open.push(waiter, writer);
    const signal = createAttentionSequenceWatcher(() => ({ db: waiter, listener: null }));
    let reads = 0;
    const read = async (): Promise<AttentionList> => {
      reads += 1;
      const { rows } = await waiter.query<{ ref: string }>(
        'SELECT ref FROM remote_agent_attention_claims ORDER BY ref'
      );
      return {
        items: rows.map(row => claimed(row.ref)),
        degraded: [],
        unreadableRunIds: new Set(),
      };
    };

    const waiting = waitForAttentionChange(read, [], {
      deadlineAt: Date.now() + 60_000,
      backstopMs: 60_000,
      signal,
    });
    await Bun.sleep(600);
    expect(reads).toBe(1);
    const writtenAt = Date.now();
    await writer.query(
      "INSERT INTO remote_agent_attention_claims (ref, by_declared, lease_ends_at) VALUES ('ask:1', 'a', '2099-01-01T00:00:00.000Z')"
    );
    const waited = await waiting;
    expect(Date.now() - writtenAt).toBeLessThan(500);
    expect(waited.kind).toBe('changed');
    expect(waited.batch.changed.map(item => item.ref)).toEqual(['ask:1']);
    expect(reads).toBe(2);
  } finally {
    for (const db of open.splice(0)) await db.close();
    await removeTempTree(root);
  }
});
