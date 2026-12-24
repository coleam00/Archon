/**
 * The run config an item carries, on both SQL stores. Called from each backend's conformance
 * test with its harness factory, after `makeSqlConformanceHarness` has routed the store to that
 * backend's database.
 */
import { expect, test } from 'bun:test';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import type { WorkflowStoreHarness } from '@archon/workflows/store-conformance';
import type { IDatabase } from './adapters/types';

type Harness = WorkflowStoreHarness & { db: IDatabase };

const sealed = (label: string) => ({
  version: 1 as const,
  ciphertext: 'sealed',
  source: { kind: 'cli' as const, label },
  keys: ['aliases.reviewer'],
});

export function describeItemRunConfigConformance(makeHarness: () => Promise<Harness>): void {
  test("an item's run config writes the item on first use, records who set it, and replaces on a later set", async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance', storage_key: null },
        ''
      );
      const items = [
        { projectKey, key: 'order' },
        { projectKey, key: 'other' },
      ];
      const [first, other] = await store.recordItemRunConfigs({
        items,
        config: sealed('codex.yaml'),
        via: 'cli',
        by: { declared: 'factory operator' },
        byProof: 'declared',
        fromRun: { runId: 'run-1', nodePath: 'set' },
      });
      expect(first?.item).toMatchObject({ projectKey, key: 'order' });
      expect(first?.record).toEqual({
        config: sealed('codex.yaml'),
        at: expect.any(String),
        via: 'cli',
        by: { declared: 'factory operator' },
        byProof: 'declared',
        fromRun: { runId: 'run-1', nodePath: 'set' },
      });
      expect(other?.item.key).toBe('other');
      const [replaced] = await store.recordItemRunConfigs({
        items: [items[0]],
        config: sealed('claude.yaml'),
        via: 'trigger',
        by: null,
        byProof: null,
        fromRun: null,
      });
      expect(replaced?.record).toMatchObject({
        config: sealed('claude.yaml'),
        via: 'trigger',
        by: null,
        byProof: null,
      });
      expect(await store.getItemRunConfig(first?.item.id ?? '')).toEqual(replaced?.record);
      // Each item has its own record; replacing one leaves the other.
      expect(await store.getItemRunConfig(other?.item.id ?? '')).toEqual(other?.record);
      expect(
        (await store.listProjectItems({ projectKey, afterItemId: null, limit: 10 }))
          .map(item => item.key)
          .sort()
      ).toEqual(['order', 'other']);
    } finally {
      await harness.close();
    }
  });

  test('a run config row that does not read is reported, not thrown', async () => {
    const harness = await makeHarness();
    try {
      const { store, db } = harness;
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance', storage_key: null },
        ''
      );
      const [recorded] = await store.recordItemRunConfigs({
        items: [{ projectKey, key: 'broken' }],
        config: sealed('codex.yaml'),
        via: 'cli',
        by: null,
        byProof: null,
        fromRun: null,
      });
      const itemId = recorded?.item.id ?? '';
      await db.query(
        'UPDATE remote_agent_item_run_configs SET run_config = $1 WHERE item_id = $2',
        [JSON.stringify({ version: 2 }), itemId]
      );
      expect(await store.getItemRunConfig(itemId)).toEqual({
        type: 'degraded',
        reason: 'run_config_unreadable',
        itemId,
      });
    } finally {
      await harness.close();
    }
  });

  test('a run config row whose envelope a newer binary extended still reads', async () => {
    const harness = await makeHarness();
    try {
      const { store, db } = harness;
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance' },
        ''
      );
      const [recorded] = await store.recordItemRunConfigs({
        items: [{ projectKey, key: 'extended' }],
        config: sealed('codex.yaml'),
        via: 'cli',
        by: null,
        byProof: null,
        fromRun: null,
      });
      const itemId = recorded?.item.id ?? '';
      const extended = {
        ...sealed('codex.yaml'),
        laterEnvelope: { added: true },
        source: { kind: 'cli' as const, label: 'codex.yaml', laterSource: 'added' },
      };
      await db.query(
        'UPDATE remote_agent_item_run_configs SET run_config = $1 WHERE item_id = $2',
        [JSON.stringify(extended), itemId]
      );
      expect(await store.getItemRunConfig(itemId)).toEqual(recorded?.record);
    } finally {
      await harness.close();
    }
  });
}
