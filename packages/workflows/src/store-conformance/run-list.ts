import { beforeEach, describe, expect, test } from 'bun:test';
import type { IWorkflowStore } from '../store';
import { splitAttentionRead } from '../schemas/attention-degraded';
import type { WorkflowStoreHarness } from '../store-conformance';
import { CONFORMANCE_CODEBASE_ID, create } from './fixtures';

/** The run list's one order and its pages (`IRunListStore`), the same on every store. */
export function describeRunListConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('run list', () => {
    let harness: WorkflowStoreHarness;
    let store: IWorkflowStore;
    beforeEach(() => {
      harness = getHarness();
      store = harness.store;
    });

    test('the run list pages every run once, whatever starts together or starts meanwhile', async () => {
      const at = (minutes: number) => new Date(Date.UTC(2026, 11, 1, 10, minutes));
      const start = async (minutes: number, input: Parameters<typeof create>[1] = {}) => {
        const run = await create(store, input);
        await harness.backdate(run.id, { started_at: at(minutes) });
        return run.id;
      };
      const project = { codebase_id: CONFORMANCE_CODEBASE_ID };
      const newestIdFirst = (ids: string[]) => ids.sort().reverse();
      const older = newestIdFirst([await start(1), await start(1, project), await start(1)]);
      const together = newestIdFirst([
        await start(2, project),
        await start(2),
        await start(2, project),
        await start(2),
      ]);
      const newest = await start(3);
      const expected = [newest, ...together, ...older];

      type Page = Extract<Parameters<typeof store.listRuns>[0], { limit: number }>;
      const walk = async (query: Omit<Page, 'limit'>, meanwhile?: () => Promise<unknown>) => {
        const ids: string[] = [];
        for (let after: Page['after'], more = true; more; ) {
          const page = await store.listRuns({ ...query, after, limit: 2 });
          ids.push(...page.map(({ position }) => position.id));
          after = page.at(-1)?.position;
          more = page.length > 0;
          await meanwhile?.();
          meanwhile = undefined;
        }
        return ids;
      };
      // A run that starts after the first page is not of this walk, and moves none that is.
      expect(await walk({}, () => start(4))).toEqual(expected);

      const inProject = splitAttentionRead(
        (await store.listRuns({ codebaseId: CONFORMANCE_CODEBASE_ID, limit: 50 })).map(
          ({ run }) => run
        )
      ).values.map(run => run.id);
      expect(inProject).toHaveLength(3);
      expect(await walk({ codebaseId: CONFORMANCE_CODEBASE_ID })).toEqual(inProject);

      const [failed = '', cancelled = ''] = together;
      await store.failWorkflowRun(failed, 'broke');
      await store.cancelWorkflowRun(cancelled);
      expect(await walk({ statuses: ['cancelled', 'failed'] })).toEqual([failed, cancelled]);
      expect(await walk({ statuses: ['pending'] })).toHaveLength(expected.length - 1);

      expect(await store.countRuns({})).toMatchObject({ all: 9, pending: 7, failed: 1 });
      expect(await store.countRuns({ codebaseId: CONFORMANCE_CODEBASE_ID })).toMatchObject({
        all: 3,
      });
      // By id, in the same order whatever order the ids come in.
      expect(
        (await store.listRuns({ ids: [...older, newest] })).map(({ position }) => position.id)
      ).toEqual([newest, ...older]);
      expect(await store.listRuns({ ids: [] })).toEqual([]);
    });
  });
}
