import { resourceStartFixtures } from '../resource-start-conformance';
import type { ResourceStartIntent } from '../schemas/resource-start';
import { beforeEach, describe, expect, test } from 'bun:test';
import { WorkflowResourceBusyError, type IWorkflowStore } from '../store';
import type { WorkflowStoreHarness } from '../store-conformance';
import { CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID, rejection } from './fixtures';

/**
 * A failed run an operator resumes while its resource cannot take it: the run stays failed and
 * holds nothing, its own request is queued again at the tail of its host's queue, and only a
 * drain promotes it, into a paused run holding its slot that a continuation host resumes.
 */
export function describeQueuedResumeConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('queued resume', () => {
    let store: IWorkflowStore;
    beforeEach(() => {
      store = getHarness().store;
    });
    const { start } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
    const cursor = { kind: 'queued_resume' } as const;
    const end = async (id: string): Promise<void> => {
      await store.claimPendingWorkflowRun(id);
      await store.completeWorkflowRun(id, { duration_ms: 1 });
    };
    const drain = () => store.drainResourceStarts({ resource: 'resource', hostId: 'host' });
    const admitted = (intent: ResourceStartIntent) => [
      { status: 'admitted' as const, requestId: intent.launch.run.id, runId: intent.launch.run.id },
    ];
    /** A run admitted by `intent` that failed in the checkout at `path`. */
    const failedAt = async (intent: ResourceStartIntent, path: string): Promise<string> => {
      const id = intent.launch.run.id;
      expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'admitted' });
      await store.claimPendingWorkflowRun(id, path);
      await store.failWorkflowRun(id, 'boom');
      return id;
    };

    test('with a free slot a failed run resumes at once and its request stays admitted', async () => {
      const id = await failedAt(start(), '/conformance/free');
      expect((await store.resumeWorkflowRun(id)).status).toBe('running');
      expect((await store.getResourceStartRequest(id))?.status).toBe('admitted');
    });

    test('on a full slot the run stays failed and its request waits at the tail of the queue', async () => {
      const id = await failedAt(start(), '/conformance/full');
      const holder = start();
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      const earlier = start();
      expect(await store.admitResourceStart(earlier)).toMatchObject({ status: 'queued' });
      const refused = await rejection(store.resumeWorkflowRun(id));
      expect(refused).toBeInstanceOf(WorkflowResourceBusyError);
      expect(refused).toMatchObject({ refusal: 'waiting' });
      const run = await store.getWorkflowRun(id);
      expect(run?.status).toBe('failed');
      expect(run?.metadata.error).toBe('boom');
      const request = await store.getResourceStartRequest(id);
      expect(request).toMatchObject({ status: 'queued', hostId: 'host' });
      expect(request?.launch.execution).toMatchObject({
        cwd: '/conformance/full',
        isolation: { kind: 'in-place' },
      });
      // A repeated resume waits too and changes nothing.
      expect(await rejection(store.resumeWorkflowRun(id))).toMatchObject({ refusal: 'waiting' });
      expect((await store.getWorkflowRun(id))?.status).toBe('failed');
      // The start queued before the resume goes first.
      await end(holder.launch.run.id);
      expect(await drain()).toEqual(admitted(earlier));
      expect((await store.getResourceStartRequest(id))?.status).toBe('queued');
      await end(earlier.launch.run.id);
      // The drain promotes it and hands no executor anything: the continuation resumes it.
      expect(await drain()).toEqual([]);
      const promoted = await store.getWorkflowRun(id);
      expect(promoted?.status).toBe('paused');
      expect(promoted?.metadata.pause_cause).toBe('queued_resume');
      expect((await store.getResourceStartRequest(id))?.status).toBe('admitted');
      expect(await store.admitResourceStart(start())).toMatchObject({ status: 'queued' });
      const resumed = await store.resumeWorkflowRun(id, cursor);
      expect(resumed.status).toBe('running');
      expect(resumed.metadata.error ?? null).toBeNull();
      expect(resumed.metadata.pause_cause ?? null).toBeNull();
      expect(
        (await store.listWorkflowEvents(id)).find(event => event.event_type === 'workflow_resumed')
          ?.data
      ).toEqual({ error: 'boom' });
    });

    test('it is decided on the checkout it recorded, not on the lane it started in', async () => {
      const path = '/conformance/generated-worktree';
      const id = await failedAt(
        start('queue', 'host', 1, { isolation: { kind: 'worktree' } }),
        path
      );
      // Another resource's run works in the checkout the failed run recorded.
      const other = { ...start('queue', 'host', 1, { cwd: path }), resource: 'other' };
      expect(await store.admitResourceStart(other)).toMatchObject({ status: 'admitted' });
      await store.claimPendingWorkflowRun(other.launch.run.id, path);
      expect(await rejection(store.resumeWorkflowRun(id))).toMatchObject({
        blocker: { kind: 'run', id: other.launch.run.id },
        refusal: 'waiting',
      });
      expect(await drain()).toEqual([]);
      expect((await store.getWorkflowRun(id))?.status).toBe('failed');
      await store.completeWorkflowRun(other.launch.run.id, { duration_ms: 1 });
      expect(await drain()).toEqual([]);
      expect((await store.getWorkflowRun(id))?.status).toBe('paused');
    });

    test('cancelling the waiting run withdraws its request; withdrawing the request leaves it failed', async () => {
      const holder = start();
      const cancelled = await failedAt(start('queue', 'host', 2), '/conformance/cancel');
      const withdrawn = await failedAt(start('queue', 'host', 2), '/conformance/withdraw');
      expect(await store.admitResourceStart({ ...holder, capacity: 2 })).toMatchObject({
        status: 'admitted',
      });
      expect(await store.admitResourceStart(start('queue', 'host', 2))).toMatchObject({
        status: 'admitted',
      });
      for (const id of [cancelled, withdrawn])
        expect(await rejection(store.resumeWorkflowRun(id))).toMatchObject({ refusal: 'waiting' });
      expect(await store.cancelWorkflowRun(cancelled)).toEqual({ cancelled: true });
      expect((await store.getResourceStartRequest(cancelled))?.status).toBe('withdrawn');
      expect(await store.withdrawQueuedResourceStart(withdrawn)).not.toBeNull();
      expect((await store.getWorkflowRun(withdrawn))?.status).toBe('failed');
    });

    test('a failed run resumed by itself on a full slot stays failed and is not queued', async () => {
      const id = await failedAt(start(), '/conformance/redrive');
      expect(await store.admitResourceStart(start())).toMatchObject({ status: 'admitted' });
      expect(await rejection(store.resumeWorkflowRun(id, { kind: 'redrive' }))).toMatchObject({
        refusal: 'failed',
      });
      expect((await store.getWorkflowRun(id))?.status).toBe('failed');
      expect((await store.getResourceStartRequest(id))?.status).toBe('admitted');
    });
  });
}
