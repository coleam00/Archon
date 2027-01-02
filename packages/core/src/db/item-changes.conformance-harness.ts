/**
 * An item's change, on both SQL stores. Called from each backend's conformance test with its
 * harness factory, after `makeSqlConformanceHarness` has routed the store to that backend's
 * database.
 */
import { expect, test } from 'bun:test';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import type { WorkflowStoreHarness } from '@archon/workflows/store-conformance';
import type { IDatabase } from './adapters/types';

export function describeItemChangeConformance(
  makeHarness: () => Promise<WorkflowStoreHarness & { db: IDatabase }>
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
        number: 1,
        fromRun,
      });
      expect(first).toMatchObject({ change: 'https://forge.test/o/r/pull/1', fromRun });
      const item = (await store.getItemRuns(projectKey, 'order'))?.item;
      expect(item?.key).toBe('order');
      const replaced = await store.recordItemChange({
        projectKey,
        key: 'order',
        change: 'https://forge.test/o/r/pull/2',
        number: 2,
        fromRun: null,
      });
      expect(replaced).toMatchObject({ change: 'https://forge.test/o/r/pull/2', fromRun: null });
      expect(await store.getItemChange(item?.id ?? '')).toEqual(replaced);
      await store.recordItemChange({
        projectKey,
        key: 'other',
        change: 'x',
        number: null,
        fromRun: null,
      });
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
        await store.recordItemChange({ projectKey, key, change, number: null, fromRun: null });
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

  test("an item's pull request is its recorded change, merged once a merge of that same change is reported", async () => {
    const harness = await makeHarness();
    try {
      const { db, store } = harness;
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance', storage_key: null },
        ''
      );
      const url = (number: number): string => `https://forge.test/o/r/pull/${String(number)}`;
      const record = (key: string, change: string, number: number | null) =>
        store.recordItemChange({ projectKey, key, change, number, fromRun: null });
      const merge = (key: string, change: string) =>
        store.recordItemMerge({
          projectKey,
          key,
          change,
          commit: null,
          at: '2026-12-01T10:00:00Z',
          via: 'cli',
          fromRun: null,
        });
      const idOf = async (key: string) => (await store.getItemRuns(projectKey, key))?.item.id ?? '';
      const pullRequest = async (key: string) => {
        const id = await idOf(key);
        return (await store.listItemPullRequests([id])).get(id);
      };

      await record('order', url(1), 1);
      expect(await pullRequest('order')).toEqual({ url: url(1), number: 1, merged: false });
      await record('order', url(2), null);
      expect(await pullRequest('order')).toEqual({ url: url(2), number: null, merged: false });

      // An older binary replaces the change and knows no number: the stored one is another's.
      await record('order', url(3), 3);
      await db.query('UPDATE remote_agent_item_changes SET change = $1 WHERE item_id = $2', [
        url(4),
        await idOf('order'),
      ]);
      expect(await pullRequest('order')).toEqual({ url: url(4), number: null, merged: false });

      await record('order', url(5), 5);
      await merge('order', url(5));
      expect(await pullRequest('order')).toEqual({ url: url(5), number: 5, merged: true });
      await record('order', url(6), 6);
      expect(await pullRequest('order')).toEqual({ url: url(6), number: 6, merged: false });
      // The item keeps its first merge, and its second pull request still reads as merged.
      expect(await merge('order', url(6))).toMatchObject({
        recorded: false,
        merge: { change: url(5) },
      });
      expect(await pullRequest('order')).toEqual({ url: url(6), number: 6, merged: true });
      await record('order', url(8), 8);
      expect(await pullRequest('order')).toEqual({ url: url(8), number: 8, merged: false });

      // A merge recorded on an item whose change never was, and an item with neither.
      for (const key of ['merged-only', 'neither'])
        await store.recordItemTitle({ projectKey, key, title: key });
      await merge('merged-only', url(7));
      expect(await pullRequest('merged-only')).toEqual({ url: url(7), number: null, merged: true });
      expect(await pullRequest('neither')).toBeUndefined();
    } finally {
      await harness.close();
    }
  });
}
