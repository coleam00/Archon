import { beforeEach, describe, expect, test } from 'bun:test';
import type { IWorkflowStore } from '../store';
import type { ListDashboardRunsOptions } from '../schemas/workflow-run-listing';
import type { WorkflowStoreHarness } from '../store-conformance';
import { create } from './fixtures';

export function describeListingFilterConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('run list time and search filters', () => {
    let harness: WorkflowStoreHarness;
    let store: IWorkflowStore;
    beforeEach(() => {
      harness = getHarness();
      store = harness.store;
    });

    /** The ids a filter lists, after checking that the total and the counts describe the same set. */
    const listedIds = async (
      filter: Pick<ListDashboardRunsOptions, 'search' | 'after' | 'before'>
    ): Promise<string[]> => {
      const { runs, total, counts } = await store.listWorkflowRuns(filter);
      expect({ total, all: counts.all }).toEqual({ total: runs.length, all: runs.length });
      return runs.map(run => run.id).sort();
    };

    test('start-time bounds compare as times: after is inclusive, before is exclusive', async () => {
      const run = await create(store);
      await harness.backdate(run.id, { started_at: new Date('2026-01-01T12:00:00Z') });
      // The same day on purpose: a text comparison gets only bounds on other days right.
      for (const [bound, after, before] of [
        ['2026-01-01T10:00:00Z', [run.id], []],
        ['2026-01-01T12:00:00+02:00', [run.id], []],
        ['2026-01-01T12:00:00Z', [run.id], []],
        ['2026-01-01T14:00:00+02:00', [run.id], []],
        ['2026-01-01T14:00:00Z', [], [run.id]],
      ] as const) {
        expect(await listedIds({ after: new Date(bound) })).toEqual([...after]);
        expect(await listedIds({ before: new Date(bound) })).toEqual([...before]);
      }
    });
    test('search is a literal substring of the name or message, ignoring ASCII case', async () => {
      const named = await create(store, { workflow_name: 'fix-issue', user_message: 'one' });
      const percent = await create(store, { workflow_name: 'other', user_message: 'Is 50% Done' });
      const accented = await create(store, { workflow_name: 'Ünder', user_message: 'a\\b' });
      for (const [search, ids] of [
        ['FIX-ISSUE', [named.id]],
        ['fix_issue', []],
        ['50% dONE', [percent.id]],
        ['%', [percent.id]],
        ['\\', [accented.id]],
        ['ÜNDER', [accented.id]],
        ['ünder', []],
      ] as const)
        expect(await listedIds({ search }), search).toEqual([...ids]);
    });
  });
}
