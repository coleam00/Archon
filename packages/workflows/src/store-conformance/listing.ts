import { beforeEach, describe, expect, test } from 'bun:test';
import type { IWorkflowStore } from '../store';
import type { StopSpan } from '../store/stop-marks';
import { RunFilesRetiredError, type WorkflowRun } from '../schemas/workflow-run';
import type { EndedRunsQuery } from '../run-ended-list';
import type { RunCompletedOutcome } from '../schemas/run-status';
import type { WorkflowStoreHarness } from '../store-conformance';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  pauseAtAttention,
  create,
  running,
  rejection,
} from './fixtures';

/** The ids a cleanup deleted, sorted so stores that delete in any order compare equal. */
const deletedIds = async (deleted: Promise<{ runs: { id: string }[] }>) =>
  (await deleted).runs.map(run => run.id).sort();

/**
 * Delete the runs older than `days`, after checking that `listOldWorkflowRuns` lists exactly
 * those runs first: the listing reads by the delete's own rule. Returns the deleted ids.
 */
async function listedThenDeleted(store: IWorkflowStore, days: number): Promise<string[]> {
  const listed = await deletedIds(store.listOldWorkflowRuns(days));
  const deleted = await deletedIds(store.deleteOldWorkflowRuns(days, { limit: 100 }));
  expect(listed).toEqual(deleted);
  return deleted;
}

export function describeListingConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('listing', () => {
    let harness: WorkflowStoreHarness;
    let store: IWorkflowStore;
    beforeEach(() => {
      harness = getHarness();
      store = harness.store;
    });

    test('a listed run names its active nodes waiting for a provider slot', async () => {
      const run = await running(store);
      const event = (
        step: string,
        event_type: 'node_started' | 'node_completed' | 'provider_slot_wait',
        state?: 'waiting' | 'admitted'
      ) =>
        store.persistWorkflowEvent({
          workflow_run_id: run.id,
          event_type,
          step_name: step,
          data:
            state === undefined
              ? {}
              : { state, nodeId: step, provider: 'codex', attemptId: `${step}-a`, capacity: 1 },
        });
      await event('queued', 'node_started');
      await event('queued', 'provider_slot_wait', 'waiting');
      await event('admitted', 'node_started');
      await event('admitted', 'provider_slot_wait', 'waiting');
      await event('admitted', 'provider_slot_wait', 'admitted');
      await event('ended', 'node_started');
      await event('ended', 'provider_slot_wait', 'waiting');
      await event('ended', 'node_completed');
      const listedRun = (await store.listWorkflowRuns()).runs.find(r => r.id === run.id);
      expect(listedRun?.active_nodes).toEqual(['queued', 'admitted']);
      expect(listedRun?.queued_nodes).toEqual([{ node_id: 'queued', provider: 'codex' }]);
    });

    test('a node in retry backoff is listed active, not queued, until a terminal failure', async () => {
      const run = await running(store);
      const listed = async () => (await store.listWorkflowRuns()).runs.find(r => r.id === run.id);
      const event = (
        event_type: 'node_started' | 'node_failed' | 'node_retry_scheduled' | 'provider_slot_wait',
        data: Record<string, unknown> = {}
      ) =>
        store.persistWorkflowEvent({ workflow_run_id: run.id, event_type, step_name: 'r', data });
      await event('node_started');
      // A wait marker from the failed attempt must not show the backoff as queued.
      await event('provider_slot_wait', {
        state: 'waiting',
        nodeId: 'r',
        provider: 'codex',
        attemptId: 'r-a',
        capacity: 1,
      });
      await event('node_failed', { error: 'x' });
      await event('node_retry_scheduled', {
        nodeId: 'r',
        retry_class: 'transient',
        retry_attempt: 1,
        max_retries: 1,
        delay_ms: 1000,
      });
      const backoff = await listed();
      expect(backoff?.active_nodes).toEqual(['r']);
      expect(backoff?.queued_nodes).toEqual([]);
      await event('node_started');
      await event('node_failed', { error: 'x' });
      expect((await listed())?.active_nodes).toEqual([]);
    });

    test('a resume cache reset removes a node from the listed active nodes', async () => {
      const run = await running(store);
      for (const reset of ['node_always_run_reset', 'node_prior_cache_invalidated'] as const) {
        await store.persistWorkflowEvent({
          workflow_run_id: run.id,
          event_type: 'node_started',
          step_name: reset,
          data: {},
        });
        await store.persistWorkflowEvent({
          workflow_run_id: run.id,
          event_type: reset,
          step_name: reset,
          data: {},
        });
      }
      const listedRun = (await store.listWorkflowRuns()).runs.find(r => r.id === run.id);
      expect(listedRun?.active_nodes).toEqual([]);
    });

    test('a skipped, cached or finished node leaves the listed active nodes, and a restarted one returns', async () => {
      const run = await running(store);
      const active = async (id: string) =>
        (await store.listWorkflowRuns()).runs.find(listed => listed.id === id)?.active_nodes;
      const event = (
        step_name: string,
        event_type:
          | 'node_started'
          | 'node_skipped'
          | 'node_skipped_prior_success'
          | 'node_completed'
          | 'node_failed',
        workflow_run_id = run.id
      ) => store.persistWorkflowEvent({ workflow_run_id, event_type, step_name, data: {} });
      const ends = [
        'node_skipped',
        'node_skipped_prior_success',
        'node_completed',
        'node_failed',
      ] as const;
      for (const end of ends) await event(end, 'node_started');
      expect(await active(run.id)).toEqual([...ends]);
      for (const end of ends) await event(end, end);
      expect(await active(run.id)).toEqual([]);
      await event('node_failed', 'node_started');
      await event('beside', 'node_started');
      const other = await running(store);
      await event('elsewhere', 'node_started', other.id);
      expect(await active(run.id)).toEqual(['node_failed', 'beside']);
      expect(await active(other.id)).toEqual(['elsewhere']);
    });

    test('run tree orders children and caps nearest-first ancestry', async () => {
      const root = await create(store);
      const other = await create(store);
      // Created last and started first, so only the start order returns it first.
      const second = await create(store, { parent_run_id: root.id });
      const first = await create(store, { parent_run_id: root.id });
      await harness.backdate(first.id, { started_at: new Date(Date.now() - 60_000) });
      const otherChild = await create(store, { parent_run_id: other.id });
      expect((await store.findChildRuns(root.id)).map(run => run.id)).toEqual([
        first.id,
        second.id,
      ]);
      expect((await store.findChildRuns(other.id)).map(run => run.id)).toEqual([otherChild.id]);
      let leaf = first;
      const lineage = [root, first];
      for (let index = 0; index < 35; index++) {
        leaf = await create(store, { parent_run_id: leaf.id });
        lineage.push(leaf);
      }
      expect((await store.getRunAncestry(leaf.id)).map(run => run.id)).toEqual(
        lineage
          .slice(0, -1)
          .reverse()
          .slice(0, 32)
          .map(run => run.id)
      );
      expect(await store.getRunAncestry(root.id)).toEqual([]);
    });
    test('ancestry ends at a deleted parent', async () => {
      const root = await running(store);
      const parent = await running(store, { parent_run_id: root.id });
      const child = await running(store, { parent_run_id: parent.id });
      for (const run of [child, parent, root])
        await store.completeWorkflowRun(run.id, { duration_ms: 1 });
      const old = new Date(Date.now() - 10 * 86_400_000);
      await harness.backdate(root.id, {
        started_at: old,
        active_phase_started_at: old,
        completed_at: old,
      });
      const ancestry = async () => (await store.getRunAncestry(child.id)).map(run => run.id);
      expect(await ancestry()).toEqual([parent.id, root.id]);
      expect(await deletedIds(store.deleteOldWorkflowRuns(7, { limit: 100 }))).toEqual([root.id]);
      expect(await ancestry()).toEqual([parent.id]);
    });
    test('listing filters, counts, pagination and UUID prefixes agree', async () => {
      const first = await create(store, {
        id: 'abcdef00-0000-4000-8000-000000000001',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        workflow_name: 'needle',
      });
      await harness.backdate(first.id, { started_at: new Date('2026-01-01T00:00:00.000Z') });
      const second = await running(store, {
        id: 'abcdef00-0000-4000-8000-000000000002',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        workflow_name: 'needle',
      });
      await harness.backdate(second.id, { started_at: new Date('2026-01-02T00:00:00.000Z') });
      await pauseAtAttention(store, second.id);
      await create(store, { workflow_name: 'other' });
      const listed = await store.listWorkflowRuns({
        codebaseId: CONFORMANCE_CODEBASE_ID,
        status: ['paused', 'pending'],
        search: 'needle',
        limit: 1,
      });
      expect(listed.runs.map(run => run.id)).toEqual([second.id]);
      expect(listed.runs[0]?.codebase_name).toBe('conformance');
      expect(listed.total).toBe(2);
      expect(listed.counts).toMatchObject({ all: 2, pending: 1, paused: 1 });
      // A codebase alone scopes the counts too: the pending run outside it is not counted.
      const codebaseOnly = await store.listWorkflowRuns({
        codebaseId: CONFORMANCE_CODEBASE_ID,
        status: 'paused',
      });
      expect(codebaseOnly.total).toBe(1);
      expect(codebaseOnly.counts).toMatchObject({ all: 2, pending: 1, paused: 1 });
      expect(
        (
          await store.listWorkflowRuns({ codebaseId: CONFORMANCE_CODEBASE_ID, limit: 1, offset: 1 })
        ).runs.map(run => run.id)
      ).toEqual([first.id]);
      expect(
        (
          await store.listWorkflowRuns({
            codebaseId: CONFORMANCE_CODEBASE_ID,
            after: new Date('2026-01-01T12:00:00.000Z'),
            before: new Date('2026-01-03T00:00:00.000Z'),
          })
        ).runs.map(run => run.id)
      ).toEqual([second.id]);
      expect(
        (await store.findWorkflowRunsByIdPrefix('ABCDEF00', CONFORMANCE_CODEBASE_ID))
          .map(run => run.id)
          .sort()
      ).toEqual([first.id, second.id]);
      await create(store, {
        id: 'abcdef00-0000-4000-8000-000000000003',
        codebase_id: CONFORMANCE_CODEBASE_ID,
      });
      expect(
        await store.findWorkflowRunsByIdPrefix('abcdef00', CONFORMANCE_CODEBASE_ID)
      ).toHaveLength(3);
      expect(await store.findWorkflowRunsByIdPrefix('abcdef00', crypto.randomUUID())).toEqual([]);
      for (const prefix of ['', '%', '_', 'not-a-uuid'])
        expect(await store.findWorkflowRunsByIdPrefix(prefix, CONFORMANCE_CODEBASE_ID)).toEqual([]);
    });
    test('parent sets scope listing rows, totals and status counts', async () => {
      const first = await create(store);
      const second = await create(store);
      const terminal = await create(store, { parent_run_id: first.id });
      await store.cancelWorkflowRun(terminal.id);
      const leaf = await create(store, { parent_run_id: second.id });
      const grandchild = await create(store, { parent_run_id: terminal.id });
      await create(store);
      const parentRunIds = [first.id, second.id, first.id];
      const listed = await store.listWorkflowRuns({ parentRunIds });
      expect(listed.runs.map(run => run.id).sort()).toEqual([terminal.id, leaf.id].sort());
      expect(listed.total).toBe(2);
      expect(listed.counts).toMatchObject({ all: 2, cancelled: 1, pending: 1 });
      const filtered = await store.listWorkflowRuns({ parentRunIds, status: 'pending', limit: 0 });
      expect(filtered.runs).toEqual([]);
      expect(filtered.total).toBe(1);
      expect(filtered.counts).toMatchObject({ all: 2, cancelled: 1, pending: 1 });
      expect((await store.listWorkflowRuns({ parentRunIds, limit: 0 })).total).toBe(2);
      expect(
        (
          await store.listWorkflowRuns({
            parentRunIds: Array<string>(40_000).fill(first.id),
            limit: 0,
          })
        ).total
      ).toBe(1);
      const empty = await store.listWorkflowRuns({ parentRunIds: [] });
      expect(empty.runs).toEqual([]);
      expect(empty.total).toBe(0);
      expect(empty.counts.all).toBe(0);
      expect((await store.listWorkflowRuns()).total).toBe(6);
      expect(
        (await store.listWorkflowRuns({ parentRunIds: [terminal.id] })).runs.map(run => run.id)
      ).toEqual([grandchild.id]);
    });

    test('frontier counts exclude completed and cancelled leaves but retain unresolved subtrees', async () => {
      const parent = await create(store);
      const expected: string[] = [];
      for (const status of [
        'completed',
        'cancelled',
        'pending',
        'running',
        'failed',
        'paused',
      ] as const) {
        for (const hasChild of [false, true]) {
          const run = await create(store, { parent_run_id: parent.id });
          switch (status) {
            case 'completed':
              await store.updateWorkflowRun(run.id, { status: 'running' });
              await store.completeWorkflowRun(run.id, { duration_ms: 1 });
              break;
            case 'cancelled':
              await store.cancelWorkflowRun(run.id);
              break;
            case 'failed':
              await store.failWorkflowRun(run.id, 'failure');
              break;
            case 'running':
            case 'paused':
              await store.updateWorkflowRun(run.id, { status });
              break;
          }
          if (hasChild) await create(store, { parent_run_id: run.id });
          if (hasChild || (status !== 'completed' && status !== 'cancelled')) expected.push(run.id);
        }
      }
      const options = {
        parentRunIds: [parent.id],
        excludeLeafStatuses: ['completed', 'cancelled'] satisfies WorkflowRun['status'][],
      };
      const result = await store.listWorkflowRuns(options);
      expect(result.runs.map(run => run.id).sort()).toEqual(expected.sort());
      expect(result.total).toBe(10);
      expect(result.counts).toMatchObject({
        all: 10,
        completed: 1,
        cancelled: 1,
        pending: 2,
        running: 2,
        failed: 2,
        paused: 2,
      });
      const probe = await store.listWorkflowRuns({
        ...options,
        limit: 0,
      });
      expect(probe.runs).toEqual([]);
      expect(probe.total).toBe(10);
      const completed = await store.listWorkflowRuns({ ...options, status: 'completed', limit: 0 });
      expect(completed.total).toBe(1);
      expect(completed.counts.all).toBe(10);
      expect(
        (await store.listWorkflowRuns({ parentRunIds: [parent.id], excludeLeafStatuses: [] })).total
      ).toBe(12);
      expect((await store.listWorkflowRuns({ parentRunIds: [parent.id] })).total).toBe(12);
    });

    test('open work excludes adopted failures, adopters are newest first, cleanup keeps a source until its adopters end', async () => {
      const failed = await create(store, { codebase_id: CONFORMANCE_CODEBASE_ID });
      const outputRoot = '/conformance/workspaces/owner/repo';
      await store.updateWorkflowRun(failed.id, { output_root: outputRoot });
      await store.failWorkflowRun(failed.id, 'failed');
      const old = new Date(Date.now() - 4 * 86_400_000);
      await harness.backdate(failed.id, { started_at: old, completed_at: old });
      const open = async (scope: { codebaseId?: string } = {}) =>
        (await store.listOpenRunCandidates(scope)).map(({ position }) => position.id);
      expect(await open({ codebaseId: CONFORMANCE_CODEBASE_ID })).toEqual([failed.id]);
      expect(await open()).toEqual([failed.id]);
      const first = await create(store, { adopted_from_run_id: failed.id });
      await harness.backdate(first.id, { started_at: old });
      const second = await create(store, { adopted_from_run_id: failed.id });
      expect((await store.findAdoptingRuns(failed.id)).map(run => run.id)).toEqual([
        second.id,
        first.id,
      ]);
      expect(await open()).toEqual([]);
      const scope = { workflow_name: 'conformance', scope_key: 'cleanup' };
      await store.upsertWorkflowNodeSession({
        ...scope,
        node_id: 'build',
        provider: 'claude',
        model: null,
        provider_session_id: 'keep',
        last_run_id: failed.id,
      });
      // Pending adopters read the source's artifacts, so it stays until they end.
      expect((await store.deleteOldWorkflowRuns(2, { limit: 100 })).runs).toEqual([]);
      expect(await store.getWorkflowRunStatus(failed.id)).toBe('failed');
      await store.cancelWorkflowRun(first.id);
      await harness.backdate(first.id, { completed_at: old });
      await store.cancelWorkflowRun(second.id);
      // The backdated adopter has now ended long ago too; the recent one stays.
      const { runs: deleted } = await store.deleteOldWorkflowRuns(2, { limit: 100 });
      expect(deleted.find(run => run.id === failed.id)).toEqual({
        id: failed.id,
        output_root: outputRoot,
        codebase_id: CONFORMANCE_CODEBASE_ID,
      });
      expect(deleted.map(run => run.id).sort()).toEqual([failed.id, first.id].sort());
      expect(await store.listWorkflowNodeSessions(scope)).toEqual([
        expect.objectContaining({ provider_session_id: 'keep', last_run_id: null }),
      ]);

      expect(await store.getWorkflowRun(failed.id)).toBeNull();
      expect(await store.listWorkflowEvents(failed.id)).toEqual([]);
      expect(await store.getWorkflowRun(second.id)).toMatchObject({
        status: 'cancelled',
        adopted_from_run_id: null,
      });
      for (const days of [-1, 3.5])
        expect(await rejection(store.deleteOldWorkflowRuns(days, { limit: 100 }))).toBeInstanceOf(
          Error
        );
      expect(await rejection(store.listOldWorkflowRuns(-1))).toBeInstanceOf(Error);
    });
    test('open work is the failed runs no run adopted, of the project asked for', async () => {
      const inProject = { codebase_id: CONFORMANCE_CODEBASE_ID };
      const failed = async (input: Parameters<typeof create>[1] = {}): Promise<string> => {
        const run = await create(store, input);
        await store.failWorkflowRun(run.id, 'failed');
        return run.id;
      };
      const open = await failed(inProject);
      const adopted = await failed(inProject);
      const adopter = await create(store, { ...inProject, adopted_from_run_id: adopted });
      await store.cancelWorkflowRun((await create(store, inProject)).id);
      const completed = await running(store, inProject);
      await store.completeWorkflowRun(completed.id, { duration_ms: 1 });
      await running(store, inProject);
      const openElsewhere = await failed();
      const adoptedElsewhere = await failed();
      const adopterElsewhere = await create(store, { adopted_from_run_id: adoptedElsewhere });

      const listed = async (scope: { codebaseId?: string }): Promise<string[]> =>
        (await store.listOpenRunCandidates(scope)).map(({ position }) => position.id).sort();
      expect(await listed({ codebaseId: CONFORMANCE_CODEBASE_ID })).toEqual([open]);
      expect(await listed({})).toEqual([open, openElsewhere].sort());
      const adopters = async (id: string) => (await store.findAdoptingRuns(id)).map(run => run.id);
      expect(await adopters(adopted)).toEqual([adopter.id]);
      expect(await adopters(adoptedElsewhere)).toEqual([adopterElsewhere.id]);
      expect(await adopters(open)).toEqual([]);
    });
    test('ended runs are listed by when and how they ended, and counted past the limit', async () => {
      const boundary = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_600_000);
      const at = (seconds: number) => new Date(boundary.getTime() + seconds * 1000);
      const complete = (id: string, outcome?: RunCompletedOutcome) =>
        store.completeWorkflowRun(id, { duration_ms: 1 }, undefined, { outcome });
      const fail = (id: string) => store.failWorkflowRun(id, 'broke');
      const ended = async (
        end: (id: string) => Promise<unknown>,
        dates: Parameters<WorkflowStoreHarness['backdate']>[1],
        input: Parameters<typeof running>[1] = {}
      ): Promise<string> => {
        const run = await running(store, input);
        await end(run.id);
        // Every run started long before the window: only its end counts.
        await harness.backdate(run.id, {
          started_at: at(-900_000),
          active_phase_started_at: at(-900_000),
          ...dates,
        });
        return run.id;
      };
      const named = (value: string) => (id: string) => complete(id, { kind: 'enum', value });

      await ended(fail, { completed_at: at(-1) });
      const atBoundary = await ended(fail, { completed_at: at(0) });
      const saidFailed = await ended(id => complete(id, { kind: 'boolean', value: 'failed' }), {
        completed_at: at(10),
      });
      // An older writer's row with no end time is measured from its latest start.
      const noEnd = await ended(fail, { completed_at: null, active_phase_started_at: at(20) });
      const inProject = await ended(
        fail,
        { completed_at: at(30) },
        { codebase_id: CONFORMANCE_CODEBASE_ID }
      );
      const approved = await ended(named('approve'), { completed_at: at(40) });
      const namedFailed = await ended(named('failed'), { completed_at: at(50) });
      await ended(named('approve'), { completed_at: at(-1) });
      await ended(id => complete(id, { kind: 'boolean', value: 'succeeded' }), {
        completed_at: at(60),
      });
      await ended(id => complete(id), { completed_at: at(70) });
      await ended(id => store.cancelWorkflowRun(id), { completed_at: at(80) });

      const list = async (query: Partial<EndedRunsQuery> = {}) => {
        const read = await store.listEndedRuns({
          since: boundary,
          limit: 50,
          ending: { kind: 'failed' },
          ...query,
        });
        return { ...read, runs: read.runs.map(run => ('id' in run ? run.id : run)) };
      };
      const namedOutcomes = [
        { outcome: 'approve', runs: 1 },
        { outcome: 'failed', runs: 1 },
      ];
      const failures = [inProject, noEnd, saidFailed, atBoundary];
      expect(await list()).toEqual({ runs: failures, total: 4, namedOutcomes });
      expect(await list({ limit: 2 })).toEqual({
        runs: failures.slice(0, 2),
        total: 4,
        namedOutcomes,
      });
      expect(await list({ since: at(1) })).toMatchObject({ total: 3 });
      // Both ends of a window are in it, and an end inside two windows is marked once.
      expect(await list({ until: at(10) })).toMatchObject({ runs: [saidFailed, atBoundary] });
      const marks = async (...spans: StopSpan[]) =>
        (await store.listFailedRunMarks(spans)).map(({ runId }) => runId).sort();
      const window = { from: boundary, to: at(10) };
      expect(await marks(window, { from: at(10), to: at(20) })).toEqual(
        [atBoundary, saidFailed, noEnd].sort()
      );
      expect(
        await marks({ from: boundary, to: at(90), codebaseId: CONFORMANCE_CODEBASE_ID })
      ).toEqual([inProject]);
      expect(await list({ codebaseId: CONFORMANCE_CODEBASE_ID })).toEqual({
        runs: [inProject],
        total: 1,
        namedOutcomes: [],
      });
      expect(await list({ ending: { kind: 'named', outcome: 'approve' } })).toEqual({
        runs: [approved],
        total: 1,
        namedOutcomes,
      });
      expect((await list({ ending: { kind: 'named', outcome: 'failed' } })).runs).toEqual([
        namedFailed,
      ]);
      expect((await list({ ending: { kind: 'named', outcome: 'succeeded' } })).total).toBe(0);

      // A resumed run has not ended.
      await store.resumeWorkflowRun(atBoundary);
      expect((await list()).runs).toEqual(failures.slice(0, 3));
    });
    test('cleanup keeps an old tree while a run in it is live and removes it once it ends', async () => {
      const old = new Date(Date.now() - 10 * 86_400_000);
      const finish = (id: string) => store.completeWorkflowRun(id, { duration_ms: 1 });
      const parent = await running(store);
      const child = await running(store, { parent_run_id: parent.id });
      const grandchild = await running(store, { parent_run_id: child.id });
      const endedRoot = await running(store);
      const endedChild = await running(store, { parent_run_id: endedRoot.id });
      for (const run of [child, parent, endedChild, endedRoot]) await finish(run.id);
      for (const run of [parent, child, grandchild, endedRoot, endedChild])
        await harness.backdate(run.id, {
          started_at: old,
          active_phase_started_at: old,
          ...(run === grandchild ? {} : { completed_at: old }),
        });
      const kept = [parent, child];
      const before = await Promise.all(kept.map(run => store.listWorkflowEvents(run.id)));
      expect(before.every(events => events.length > 0)).toBe(true);

      expect(await listedThenDeleted(store, 7)).toEqual([endedRoot.id, endedChild.id].sort());
      for (const run of [endedRoot, endedChild])
        expect(await store.getWorkflowRun(run.id)).toBeNull();
      for (const [index, run] of kept.entries()) {
        expect(await store.getWorkflowRunStatus(run.id)).toBe('completed');
        expect(await store.listWorkflowEvents(run.id)).toEqual(before[index] ?? []);
      }
      expect((await store.getWorkflowRun(grandchild.id))?.parent_run_id).toBe(child.id);

      await finish(grandchild.id);
      await harness.backdate(grandchild.id, { completed_at: old });
      expect(await listedThenDeleted(store, 7)).toEqual(
        [parent.id, child.id, grandchild.id].sort()
      );
      for (const run of [parent, child, grandchild])
        expect(await store.getWorkflowRun(run.id)).toBeNull();
    });
    test.each(['completed', 'failed', 'cancelled'] as const)(
      'cleanup ages %s runs by when they ended, and older writers by their latest start',
      async status => {
        const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
        const finish = async (id: string) => {
          if (status === 'completed') await store.completeWorkflowRun(id, { duration_ms: 1 });
          else if (status === 'failed') await store.failWorkflowRun(id, 'finished');
          else await store.cancelWorkflowRun(id);
        };
        // Each run its own workflow: a deleted run closes an earlier failure of its workflow
        // (`listRunFailures`), which is not what this test is about.
        // A long run: started ten days ago, ended just now.
        const endedNow = await running(store, { workflow_name: 'endedNow' });
        await finish(endedNow.id);
        await harness.backdate(endedNow.id, {
          started_at: daysAgo(10),
          active_phase_started_at: daysAgo(10),
        });

        const endedLongAgo = await running(store, { workflow_name: 'endedLongAgo' });
        await finish(endedLongAgo.id);
        await harness.backdate(endedLongAgo.id, {
          started_at: daysAgo(10),
          active_phase_started_at: daysAgo(10),
          completed_at: daysAgo(8),
        });

        // Resumed inside the window and ended just now.
        const resumed = await running(store, { workflow_name: 'resumed' });
        await harness.backdate(resumed.id, { started_at: daysAgo(10) });
        await store.failWorkflowRun(resumed.id, 'retry');
        await store.resumeWorkflowRun(resumed.id);
        await harness.backdate(resumed.id, { active_phase_started_at: daysAgo(1) });
        await finish(resumed.id);

        // An older writer ended runs without recording `completed_at`.
        const oldLegacy = await running(store, { workflow_name: 'oldLegacy' });
        await finish(oldLegacy.id);
        await harness.backdate(oldLegacy.id, {
          started_at: daysAgo(10),
          active_phase_started_at: daysAgo(10),
          completed_at: null,
        });
        const recentLegacy = await running(store, { workflow_name: 'recentLegacy' });
        await finish(recentLegacy.id);
        await harness.backdate(recentLegacy.id, {
          started_at: daysAgo(10),
          active_phase_started_at: daysAgo(1),
          completed_at: null,
        });
        // An older writer's row whose recorded resume start is earlier than its start: its
        // latest start is still inside the window.
        const invertedLegacy = await running(store, { workflow_name: 'invertedLegacy' });
        await finish(invertedLegacy.id);
        await harness.backdate(invertedLegacy.id, {
          started_at: daysAgo(1),
          active_phase_started_at: daysAgo(10),
          completed_at: null,
        });

        const retained = [endedNow, resumed, recentLegacy, invertedLegacy];
        const before = await Promise.all(
          retained.map(async run => ({
            run: await store.getWorkflowRun(run.id),
            events: await store.listWorkflowEvents(run.id),
          }))
        );
        expect(before.every(snapshot => snapshot.events.length > 0)).toBe(true);
        expect(await listedThenDeleted(store, 7)).toEqual([endedLongAgo.id, oldLegacy.id].sort());
        for (const [index, run] of retained.entries()) {
          expect(await store.getWorkflowRun(run.id)).toEqual(before[index]?.run);
          expect(await store.listWorkflowEvents(run.id)).toEqual(before[index]?.events);
        }
        for (const run of [endedLongAgo, oldLegacy]) {
          expect(await store.getWorkflowRun(run.id)).toBeNull();
          expect(await store.listWorkflowEvents(run.id)).toEqual([]);
        }
      }
    );
    test('run-file retention keeps what cleanup keeps, retires the rest once, and keeps their rows', async () => {
      const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
      // Started three weeks ago; ended ten days ago when it has ended.
      const age = (id: string, ended: boolean) =>
        harness.backdate(id, {
          started_at: daysAgo(21),
          active_phase_started_at: daysAgo(21),
          ...(ended ? { completed_at: daysAgo(10) } : {}),
        });
      const finish = (id: string) => store.completeWorkflowRun(id, { duration_ms: 1 });
      // Its results must survive retirement.
      const ended = await running(store);
      await store.completeWorkflowRun(ended.id, { duration_ms: 1 }, undefined, {
        outcome: { kind: 'boolean', value: 'succeeded' },
      });
      const failed = await running(store);
      await store.failWorkflowRun(failed.id, 'boom');
      const cancelled = await running(store);
      await store.cancelWorkflowRun(cancelled.id);
      // A fan-out child the engine cancelled, which its parent could otherwise recover.
      const fanOut = await running(store);
      await store.cancelFanOutRun(fanOut.id, 'fan_out_orphan');
      const stillRunning = await running(store);
      // A run that has not ended is kept as such, ahead of its own live sub-run.
      await running(store, { parent_run_id: stillRunning.id });
      const parent = await running(store);
      const child = await running(store, { parent_run_id: parent.id });
      const grandchild = await running(store, { parent_run_id: child.id });
      for (const run of [child, parent]) await finish(run.id);
      const source = await running(store);
      await store.failWorkflowRun(source.id, 'boom');
      const adopter = await create(store, { adopted_from_run_id: source.id });
      // `parent` also has a live continuation: the listing names the first guard that keeps it.
      await create(store, { adopted_from_run_id: parent.id });
      for (const run of [ended, failed, cancelled, fanOut, parent, child, source])
        await age(run.id, true);
      for (const run of [stillRunning, grandchild]) await age(run.id, false);
      // A long run that ended just now keeps its files for the whole window after it ends.
      const longRun = await running(store);
      await finish(longRun.id);
      await harness.backdate(longRun.id, {
        started_at: daysAgo(21),
        active_phase_started_at: daysAgo(21),
      });
      const eventsBefore = await store.listWorkflowEvents(ended.id);

      const listed = await store.listRunFilesRetention(7);
      expect(listed.eligible.map(run => run.id).sort()).toEqual(
        [ended.id, failed.id, cancelled.id, fanOut.id].sort()
      );
      expect(listed.eligible.find(run => run.id === ended.id)).toEqual({
        id: ended.id,
        output_root: null,
        codebase_id: null,
      });
      const kept = Object.fromEntries(listed.kept.map(({ run, reason }) => [run.id, reason]));
      expect(kept).toEqual({
        [stillRunning.id]: 'not_ended',
        [grandchild.id]: 'not_ended',
        [parent.id]: 'live_sub_run',
        [child.id]: 'live_sub_run',
        [source.id]: 'live_continuation',
      });

      // The claim re-checks every guard: only runs still eligible are retired.
      const claimed = await store.retireRunFiles(
        [
          ended.id,
          failed.id,
          cancelled.id,
          fanOut.id,
          parent.id,
          child.id,
          source.id,
          longRun.id,
          adopter.id,
          stillRunning.id,
        ],
        7
      );
      expect(claimed.runIds.sort()).toEqual([ended.id, failed.id, cancelled.id, fanOut.id].sort());
      expect((await store.retireRunFiles([ended.id, failed.id], 7)).runIds).toEqual([]);
      const after = await store.listRunFilesRetention(7);
      expect(after.eligible).toEqual([]);
      expect(after.kept.map(({ run }) => run.id)).not.toContain(ended.id);
      for (const run of [source, parent, longRun])
        expect((await store.getWorkflowRun(run.id))?.files_retired_at).toBeNull();

      // The row and its events stay; only the retirement is new.
      const retired = await store.getWorkflowRun(ended.id);
      expect(retired).toMatchObject({
        status: 'completed',
        outcome: 'succeeded',
        completed_outcome: 'succeeded',
      });
      expect(retired?.files_retired_at).toBeInstanceOf(Date);
      expect(await store.listWorkflowEvents(ended.id)).toEqual(eventsBefore);
      expect((await store.listWorkflowRuns()).runs.find(run => run.id === ended.id)).toMatchObject({
        status: 'completed',
        outcome: 'succeeded',
      });

      // A retired run cannot be resumed or recovered, and the refusal names retention.
      expect(await rejection(store.resumeWorkflowRun(failed.id))).toBeInstanceOf(
        RunFilesRetiredError
      );
      expect(await store.getWorkflowRunStatus(failed.id)).toBe('failed');
      expect(await rejection(store.recoverCancelledFanOutRun(fanOut.id))).toBeInstanceOf(
        RunFilesRetiredError
      );
      expect(await store.getWorkflowRunStatus(fanOut.id)).toBe('cancelled');
      expect(await rejection(store.listRunFilesRetention(-1))).toBeInstanceOf(Error);
    });
    test('origin-free and chat runs round-trip the supplied provenance', async () => {
      const free = await create(store);
      expect(await store.getWorkflowRun(free.id)).toMatchObject({
        origin: null,
        conversation_id: null,
        parent_conversation_id: null,
        user_id: null,
      });
      const origin = { conversationId: CONFORMANCE_CONVERSATION_ID };
      const chat = await create(store, { origin });
      expect((await store.getWorkflowRun(chat.id))?.origin).toEqual(origin);
    });
  });
}
