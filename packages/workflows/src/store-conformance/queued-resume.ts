import { resourceStartFixtures } from '../resource-start-conformance';
import type { ResourceStartIntent } from '../schemas/resource-start';
import { beforeEach, describe, expect, test } from 'bun:test';
import { WorkflowResourceBusyError, type IWorkflowStore } from '../store';
import { readCapacityWait } from '../schemas/workflow-run';
import type { WorkflowStoreHarness } from '../store-conformance';
import { CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID, rejection } from './fixtures';

/**
 * A failed run an operator resumes while its resource is full: it waits queued in the
 * resource's queue (`queued_resume`), holds nothing until its resume is admitted, and a
 * continuation host resumes it with its cursor.
 */
export function describeQueuedResumeConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('queued resume', () => {
    let store: IWorkflowStore;
    beforeEach(() => {
      store = getHarness().store;
    });
    const { start } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
    const end = async (id: string): Promise<void> => {
      await store.claimPendingWorkflowRun(id);
      await store.completeWorkflowRun(id, { duration_ms: 1 });
    };
    const drain = (): ReturnType<IWorkflowStore['drainResourceStarts']> =>
      store.drainResourceStarts({ resource: 'resource', hostId: 'host' });
    /** A failed run admitted on `resource`, whose slot is free again. */
    const admitFailed = async (intent: ResourceStartIntent): Promise<string> => {
      const id = intent.launch.run.id;
      expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'admitted' });
      await store.updateWorkflowRun(id, { status: 'running' });
      await store.failWorkflowRun(id, 'boom');
      return id;
    };
    /** The cursor a continuation host claims a queued resume by. */
    const queuedCursor = async (id: string) => {
      const since = readCapacityWait((await store.getWorkflowRun(id))?.metadata)?.since;
      if (since === undefined) throw new Error(`run ${id} is not waiting`);
      return { kind: 'queued_resume' as const, since };
    };
    test('a failed run resumed on a full resource is queued behind the work queued before it', async () => {
      const id = await admitFailed(start());
      const holder = start(),
        before = start();
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      expect(await store.admitResourceStart(before)).toMatchObject({ status: 'queued' });
      const refused = await rejection(store.resumeWorkflowRun(id));
      expect(refused).toBeInstanceOf(WorkflowResourceBusyError);
      expect(refused).toMatchObject({
        blocker: { kind: 'run', id: holder.launch.run.id },
        refusal: 'waiting',
      });
      const queued = await store.getWorkflowRun(id);
      expect(queued?.status).toBe('paused');
      expect(queued?.metadata).toMatchObject({ pause_cause: 'queued_resume', error: 'boom' });
      expect(readCapacityWait(queued?.metadata)).toMatchObject({ resource: 'resource' });
      expect(
        (await store.listWorkflowEvents(id)).filter(event => event.event_type === 'resume_queued')
      ).toHaveLength(1);
      // A second resume while it waits keeps its place and writes nothing more.
      const cursor = await queuedCursor(id);
      expect(await rejection(store.resumeWorkflowRun(id))).toMatchObject({ refusal: 'waiting' });
      expect(await queuedCursor(id)).toEqual(cursor);
      const after = start();
      expect(await store.admitResourceStart(after)).toMatchObject({ status: 'queued' });
      await end(holder.launch.run.id);
      // The request queued before it goes first; the queued resume waits for it.
      expect(await rejection(store.resumeWorkflowRun(id, cursor))).toMatchObject({
        blocker: { kind: 'request', id: before.launch.run.id },
        refusal: 'waiting',
      });
      expect(await drain()).toEqual([
        { status: 'admitted', requestId: before.launch.run.id, runId: before.launch.run.id },
      ]);
      await end(before.launch.run.id);
      // The request queued after it waits behind it, and so does a new start.
      expect(await drain()).toEqual([]);
      expect(await store.admitResourceStart(start())).toMatchObject({ status: 'queued' });
      const resumed = await store.resumeWorkflowRun(id, cursor);
      expect(resumed.status).toBe('running');
      expect(readCapacityWait(resumed.metadata)).toBeUndefined();
      expect(resumed.metadata.error ?? null).toBeNull();
      const events = await store.listWorkflowEvents(id);
      expect(events.find(event => event.event_type === 'workflow_resumed')?.data).toEqual({
        error: 'boom',
      });
      expect(await drain()).toEqual([]);
      await store.failWorkflowRun(id, 'again');
      expect(await drain()).toEqual([
        { status: 'admitted', requestId: after.launch.run.id, runId: after.launch.run.id },
      ]);
    });
    test('a queued resume is a due continuation that its cursor defers', async () => {
      const id = await admitFailed(start());
      expect(await store.admitResourceStart(start())).toMatchObject({ status: 'admitted' });
      const due = async (at = new Date()): Promise<string[]> =>
        (await store.listDueWorkflowContinuations(at, 50)).map(run => run.id);
      expect(await due()).not.toContain(id);
      expect(await rejection(store.resumeWorkflowRun(id))).toMatchObject({ refusal: 'waiting' });
      expect(await due()).toContain(id);
      const cursor = await queuedCursor(id);
      const retryAt = new Date(Date.now() + 60_000).toISOString();
      await store.deferWorkflowContinuation(id, retryAt, { ...cursor, since: 'another wait' });
      expect(await due()).toContain(id);
      await store.deferWorkflowContinuation(id, retryAt, cursor);
      expect(await due()).not.toContain(id);
      expect(await due(new Date(Date.now() + 120_000))).toContain(id);
    });
    test('a queued resume never takes more than the capacity left beside its holders', async () => {
      const x = await admitFailed(start('queue', 'host', 2));
      const y = await admitFailed(start('queue', 'host', 2));
      const [first, second] = [start('queue', 'host', 2), start('queue', 'host', 2)];
      for (const holder of [first, second])
        expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      for (const id of [x, y])
        expect(await rejection(store.resumeWorkflowRun(id))).toMatchObject({ refusal: 'waiting' });
      await end(first.launch.run.id);
      // One slot is free: whichever of the two is first in queue order takes it.
      for (const id of [x, y])
        await store.resumeWorkflowRun(id, await queuedCursor(id)).catch((error: unknown) => {
          expect(error).toMatchObject({ refusal: 'waiting' });
        });
      const statuses = [
        (await store.getWorkflowRun(x))?.status,
        (await store.getWorkflowRun(y))?.status,
      ];
      expect(statuses.sort()).toEqual(['paused', 'running']);
    });
    test('a queued resume holds no checkout, so a start queued before it on that checkout goes first', async () => {
      const shared = { cwd: '/conformance/queued-resume-checkout' };
      const id = await admitFailed(start('queue', 'host', 1, shared));
      const holder = start();
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      const before = start('queue', 'host', 1, shared);
      expect(await store.admitResourceStart(before)).toMatchObject({ status: 'queued' });
      expect(await rejection(store.resumeWorkflowRun(id))).toMatchObject({ refusal: 'waiting' });
      await end(holder.launch.run.id);
      // The parked resume does not hold the checkout, so the earlier start can run in it.
      expect(await drain()).toEqual([
        { status: 'admitted', requestId: before.launch.run.id, runId: before.launch.run.id },
      ]);
      expect(await rejection(store.resumeWorkflowRun(id, await queuedCursor(id)))).toMatchObject({
        blocker: { kind: 'run', id: before.launch.run.id },
        refusal: 'waiting',
      });
      await end(before.launch.run.id);
      expect((await store.resumeWorkflowRun(id, await queuedCursor(id))).status).toBe('running');
    });
    test('a queued resume whose checkout another resource takes waits for that run and keeps no slot', async () => {
      const shared = { cwd: '/conformance/queued-resume-taken' };
      const id = await admitFailed(start('queue', 'host', 1, shared));
      const holder = start();
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      expect(await rejection(store.resumeWorkflowRun(id))).toMatchObject({ refusal: 'waiting' });
      // A run admitted on another resource takes the checkout the parked resume resumes in.
      const other = { ...start('queue', 'host', 1, shared), resource: 'other' };
      expect(await store.admitResourceStart(other)).toMatchObject({ status: 'admitted' });
      await store.claimPendingWorkflowRun(other.launch.run.id);
      const later = start();
      expect(await store.admitResourceStart(later)).toMatchObject({ status: 'queued' });
      await end(holder.launch.run.id);
      // The parked resume cannot run, so it keeps no slot from the start queued behind it.
      expect(await drain()).toEqual([
        { status: 'admitted', requestId: later.launch.run.id, runId: later.launch.run.id },
      ]);
      await end(later.launch.run.id);
      // With its slot free, its claim still waits for the run in its checkout.
      const cursor = await queuedCursor(id);
      expect(await rejection(store.resumeWorkflowRun(id, cursor))).toMatchObject({
        blocker: { kind: 'run', id: other.launch.run.id },
        refusal: 'waiting',
      });
      expect((await store.getWorkflowRun(id))?.status).toBe('paused');
      await store.completeWorkflowRun(other.launch.run.id, { duration_ms: 1 });
      expect((await store.resumeWorkflowRun(id, cursor)).status).toBe('running');
    });
    test('a queued resume can be ended while it waits, and stops counting against capacity', async () => {
      const id = await admitFailed(start());
      const holder = start();
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      expect(await rejection(store.resumeWorkflowRun(id))).toMatchObject({ refusal: 'waiting' });
      await end(holder.launch.run.id);
      expect(await store.cancelWorkflowRun(id)).toEqual({ cancelled: true });
      expect(await store.admitResourceStart(start())).toMatchObject({ status: 'admitted' });
    });
    test('a failed run resumed by itself on a full resource stays failed and keeps no place', async () => {
      const id = await admitFailed(start());
      const holder = start();
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      expect(await rejection(store.resumeWorkflowRun(id, { kind: 'redrive' }))).toMatchObject({
        refusal: 'failed',
      });
      const run = await store.getWorkflowRun(id);
      expect(run?.status).toBe('failed');
      expect(readCapacityWait(run?.metadata)).toBeUndefined();
    });
  });
}
