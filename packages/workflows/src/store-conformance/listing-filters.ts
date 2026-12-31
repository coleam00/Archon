import { beforeEach, describe, expect, test } from 'bun:test';
import type { IWorkflowStore } from '../store';
import type { ListDashboardRunsOptions } from '../schemas/workflow-run-listing';
import type { WorkflowStoreHarness } from '../store-conformance';
import { CONFORMANCE_CODEBASE_ID, create, running } from './fixtures';

export function describeListingFilterConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('run list status, time and search filters', () => {
    let harness: WorkflowStoreHarness;
    let store: IWorkflowStore;
    beforeEach(() => {
      harness = getHarness();
      store = harness.store;
    });

    /** The ids a filter lists, after checking that the total and the counts describe the same set. */
    const listedIds = async (
      filter: Pick<ListDashboardRunsOptions, 'search' | 'after' | 'before' | 'endedAfter'>
    ): Promise<string[]> => {
      const { runs, total, counts } = await store.listWorkflowRuns(filter);
      expect({ total, all: counts.all }).toEqual({ total: runs.length, all: runs.length });
      return runs.map(run => run.id).sort();
    };

    test('a status filter lists and counts the same runs', async () => {
      const inProject = { codebase_id: CONFORMANCE_CODEBASE_ID };
      const live = await running(store, inProject);
      const elsewhere = await running(store);
      const pending = await create(store, inProject);
      const failed = await create(store, inProject);
      await store.failWorkflowRun(failed.id, 'boom');
      for (const [status, codebaseId, expected] of [
        [['running'], undefined, [live, elsewhere]],
        [['failed'], undefined, [failed]],
        [['failed', 'pending'], undefined, [failed, pending]],
        [['running', 'failed'], undefined, [live, elsewhere, failed]],
        [['running', 'failed'], CONFORMANCE_CODEBASE_ID, [live, failed]],
      ] as const) {
        const filters: ListDashboardRunsOptions['status'][] = [[...status]];
        if (status.length === 1) filters.push(status[0]);
        for (const filter of filters) {
          const { runs, total, counts } = await store.listWorkflowRuns({
            status: filter,
            codebaseId,
          });
          expect(runs.map(run => run.id).sort()).toEqual(expected.map(run => run.id).sort());
          expect(total).toBe(runs.length);
          // The counts cover every status, so each selected one is compared with its own rows.
          for (const selected of status)
            expect(counts[selected]).toBe(runs.filter(run => run.status === selected).length);
        }
      }
    });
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
    test('search finds a run by its project name and by the start of its id', async () => {
      const inProject = await create(store, {
        workflow_name: 'build',
        codebase_id: CONFORMANCE_CODEBASE_ID,
      });
      const elsewhere = await create(store, { workflow_name: 'build' });
      const project = (await store.getCodebase(CONFORMANCE_CODEBASE_ID))?.name ?? '';
      expect(project).not.toBe('');
      expect(await listedIds({ search: project.slice(1).toUpperCase() })).toEqual([inProject.id]);
      expect(await listedIds({ search: elsewhere.id.slice(0, 13).toUpperCase() })).toEqual([
        elsewhere.id,
      ]);
      // An id matches from its start only.
      expect(await listedIds({ search: elsewhere.id.slice(1) })).toEqual([]);
    });
    test('endedAfter keeps the runs that ended at or after a time, and no live run', async () => {
      const at = new Date('2026-01-01T12:00:00Z');
      const ended: string[] = [];
      for (const end of ['complete', 'fail', 'cancel'] as const) {
        const run = await create(store);
        await store.claimPendingWorkflowRun(run.id);
        if (end === 'complete') await store.completeWorkflowRun(run.id, { duration_ms: 1 });
        else if (end === 'fail') await store.failWorkflowRun(run.id, 'boom');
        else await store.cancelWorkflowRun(run.id);
        await harness.backdate(run.id, { completed_at: at });
        ended.push(run.id);
      }
      // Started later than the time, and still live.
      await create(store);
      expect(await listedIds({ endedAfter: at })).toEqual(ended.sort());
      expect(await listedIds({ endedAfter: new Date('2026-01-01T12:00:01Z') })).toEqual([]);
    });
    test('pages over runs that started together list each once', async () => {
      const ids: string[] = [];
      for (let n = 0; n < 5; n++) {
        const { id } = await create(store);
        await harness.backdate(id, { started_at: new Date('2026-01-01T12:00:00Z') });
        ids.push(id);
      }
      const paged: string[] = [];
      for (let offset = 0; offset < ids.length; offset += 2)
        paged.push(...(await store.listWorkflowRuns({ limit: 2, offset })).runs.map(run => run.id));
      expect(paged.sort()).toEqual(ids.sort());
    });
  });
}
