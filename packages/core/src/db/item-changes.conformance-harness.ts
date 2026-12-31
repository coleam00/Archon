/**
 * An item's change, on both SQL stores. Called from each backend's conformance test with its
 * harness factory, after `makeSqlConformanceHarness` has routed the store to that backend's
 * database.
 */
import { expect, test } from 'bun:test';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import type { WorkflowStoreHarness } from '@archon/workflows/store-conformance';

export function describeItemChangeConformance(
  makeHarness: () => Promise<WorkflowStoreHarness>
): void {
  test("an item's change writes the item on first use, and recording again replaces it", async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance', storage_key: null },
        ''
      );
      const fromRun = { runId: 'run-1', nodePath: 'build' };
      const first = await store.recordItemChange({
        projectKey,
        key: 'order',
        change: 'https://forge.test/o/r/pull/1',
        fromRun,
      });
      expect(first).toMatchObject({ change: 'https://forge.test/o/r/pull/1', fromRun });
      const item = (await store.getItemRuns(projectKey, 'order'))?.item;
      expect(item?.key).toBe('order');
      const replaced = await store.recordItemChange({
        projectKey,
        key: 'order',
        change: 'https://forge.test/o/r/pull/2',
        fromRun: null,
      });
      expect(replaced).toMatchObject({ change: 'https://forge.test/o/r/pull/2', fromRun: null });
      expect(await store.getItemChange(item?.id ?? '')).toEqual(replaced);
      await store.recordItemChange({ projectKey, key: 'other', change: 'x', fromRun: null });
      expect(await store.getItemChange(item?.id ?? '')).toEqual(replaced);
    } finally {
      await harness.close();
    }
  });

  test('the items of a recorded change carry their title, null until one is set', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance', storage_key: null },
        ''
      );
      const change = 'https://forge.test/o/r/pull/3';
      for (const key of ['titled', 'untitled'])
        await store.recordItemChange({ projectKey, key, change, fromRun: null });
      await store.recordItemTitle({ projectKey, key: 'titled', title: 'A title' });
      const idOf = async (key: string) => (await store.getItemRuns(projectKey, key))?.item.id ?? '';
      const { items } = await store.recordPullRequestRead(
        change,
        { state: 'open', url: change },
        new Date()
      );
      expect(items).toEqual([
        { id: await idOf('titled'), projectKey, key: 'titled', title: 'A title' },
        { id: await idOf('untitled'), projectKey, key: 'untitled', title: null },
      ]);
    } finally {
      await harness.close();
    }
  });
}
