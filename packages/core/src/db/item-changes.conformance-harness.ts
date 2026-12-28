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
}
