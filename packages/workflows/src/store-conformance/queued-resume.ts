import { resourceStartFixtures } from '../resource-start-conformance';
import type { ResourceStartIntent } from '../schemas/resource-start';
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  QueuedResumeWithdrawError,
  WorkflowResourceBusyError,
  type IWorkflowStore,
} from '../store';
import type { WorkflowStoreHarness } from '../store-conformance';
import { CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID, rejection } from './fixtures';

/**
 * A failed run an operator resumes while its resource cannot take it: its own request is
 * queued again in its host's queue, at its first place, and the run waits paused until a
 * drain admits that request and a continuation host resumes it.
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

    test('on a full slot its request is queued again, in place at its checkout, and a drain admits it in order', async () => {
      const id = await failedAt(start(), '/conformance/full');
      const holder = start();
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      const refused = await rejection(store.resumeWorkflowRun(id));
      expect(refused).toBeInstanceOf(WorkflowResourceBusyError);
      expect(refused).toMatchObject({
        blocker: { kind: 'run', id: holder.launch.run.id },
        refusal: 'waiting',
      });
      const run = await store.getWorkflowRun(id);
      expect(run?.status).toBe('paused');
      expect(run?.metadata).toMatchObject({ pause_cause: 'queued_resume', error: 'boom' });
      const request = await store.getResourceStartRequest(id);
      expect(request).toMatchObject({ status: 'queued', hostId: 'host' });
      expect(request?.launch.execution).toMatchObject({
        cwd: '/conformance/full',
        isolation: { kind: 'in-place' },
      });
      // Its place is its first one: a start queued after it waits behind it.
      const later = start();
      expect(await store.admitResourceStart(later)).toMatchObject({ status: 'queued' });
      expect(await rejection(store.resumeWorkflowRun(id, cursor))).toMatchObject({
        refusal: 'waiting',
      });
      await end(holder.launch.run.id);
      // The drain admits it, and hands no executor a run that already exists.
      expect(await drain()).toEqual([]);
      expect((await store.getResourceStartRequest(id))?.status).toBe('admitted');
      expect((await store.getResourceStartRequest(later.launch.run.id))?.status).toBe('queued');
      const resumed = await store.resumeWorkflowRun(id, cursor);
      expect(resumed.status).toBe('running');
      expect(resumed.metadata.error ?? null).toBeNull();
      expect(
        (await store.listWorkflowEvents(id)).find(event => event.event_type === 'workflow_resumed')
          ?.data
      ).toEqual({ error: 'boom' });
      await store.failWorkflowRun(id, 'again');
      expect(await drain()).toEqual([
        { status: 'admitted', requestId: later.launch.run.id, runId: later.launch.run.id },
      ]);
    });

    test('its own claim admits it when a drain would, without waiting for one', async () => {
      const id = await failedAt(start(), '/conformance/claim');
      const holder = start();
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      expect(await rejection(store.resumeWorkflowRun(id))).toMatchObject({ refusal: 'waiting' });
      await end(holder.launch.run.id);
      expect((await store.resumeWorkflowRun(id, cursor)).status).toBe('running');
      expect((await store.getResourceStartRequest(id))?.status).toBe('admitted');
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
      expect(await rejection(store.resumeWorkflowRun(id, cursor))).toMatchObject({
        refusal: 'waiting',
      });
      expect((await store.getWorkflowRun(id))?.status).toBe('paused');
      await store.completeWorkflowRun(other.launch.run.id, { duration_ms: 1 });
      expect((await store.resumeWorkflowRun(id, cursor)).status).toBe('running');
    });

    test('ending it withdraws its request, and its request cannot be withdrawn alone', async () => {
      const id = await failedAt(start(), '/conformance/end');
      const holder = start();
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      expect(await rejection(store.resumeWorkflowRun(id))).toMatchObject({ refusal: 'waiting' });
      expect(await rejection(store.withdrawQueuedResourceStart(id))).toBeInstanceOf(
        QueuedResumeWithdrawError
      );
      expect(await store.cancelWorkflowRun(id)).toEqual({ cancelled: true });
      expect((await store.getResourceStartRequest(id))?.status).toBe('withdrawn');
      await end(holder.launch.run.id);
      expect(await drain()).toEqual([]);
      expect(await store.admitResourceStart(start())).toMatchObject({ status: 'admitted' });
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
