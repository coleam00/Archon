import { resourceStartFixtures } from '../resource-start-conformance';
import { DIRECT_START_HOST_ID } from '../resource-start-store';
import { type ResourceStartIntent } from '../schemas/resource-start';
import { START_PROVIDERS_METADATA_KEY } from '../schemas/prepared-launch';
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  WorkflowNotResumableError,
  WorkflowResourceBusyError,
  deadlineWaitCursor,
  ownerlessResumeCursor,
  type PauseCursor,
  type IWorkflowStore,
} from '../store';
import {
  readCapacityWait,
  type WorkflowWaitContext,
  type WorkflowRun,
} from '../schemas/workflow-run';
import type { WorkflowStoreHarness } from '../store-conformance';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  attentionAnswer,
  pauseAtAttention,
  questionDue,
  wait,
  schedule,
  running,
  rejection,
  testRunOwnerLease,
} from './fixtures';

export function describeAdmissionConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('admission and capacity', () => {
    let harness: WorkflowStoreHarness;
    let store: IWorkflowStore;
    beforeEach(() => {
      harness = getHarness();
      store = harness.store;
    });

    const { launch, start } = resourceStartFixtures(
      CONFORMANCE_CODEBASE_ID,
      CONFORMANCE_CONVERSATION_ID
    );
    test('admission races keep capacity and persist only admitted runs', async () => {
      const intents = Array.from({ length: 8 }, () => start());
      const decisions = await Promise.all(
        intents.map(intent => harness.store.admitResourceStart(intent))
      );
      expect(decisions.filter(row => row.status === 'admitted')).toHaveLength(1);
      expect(decisions.filter(row => row.status === 'queued')).toHaveLength(7);
      for (const [index, intent] of intents.entries()) {
        expect((await harness.store.getWorkflowRun(intent.launch.run.id))?.status ?? null).toBe(
          decisions[index]?.status === 'admitted' ? 'pending' : null
        );
        expect(await harness.store.admitResourceStart(intent)).toEqual(decisions[index]);
      }
    });
    test('an admitted running run resumed without its owner keeps exactly its one slot', async () => {
      const intent = start('queue', 'host', 2);
      const id = intent.launch.run.id;
      await store.admitResourceStart(intent);
      await store.updateWorkflowRun(id, { status: 'running' });
      const before = await store.getWorkflowRun(id);
      if (!before) throw new Error('run missing');
      // Without a cursor, a running run is never resumable, however old its activity.
      await harness.backdate(id, { last_activity_at: null });
      expect(await rejection(store.resumeWorkflowRun(id))).toBeInstanceOf(
        WorkflowNotResumableError
      );
      expect(
        (
          await store.resumeWorkflowRun(
            id,
            ownerlessResumeCursor(before, testRunOwnerLease(before.id))
          )
        ).status
      ).toBe('running');
      // Capacity two: the resumed run holds one slot, so one more start fits and the next queues.
      expect(await store.admitResourceStart(start('queue', 'host', 2))).toMatchObject({
        status: 'admitted',
      });
      expect(await store.admitResourceStart(start('queue', 'host', 2))).toMatchObject({
        status: 'queued',
      });
    });
    test('a failed admitted run cannot resume past a new holder or a queued promise', async () => {
      const first = start(),
        holder = start(),
        queued = start();
      const id = first.launch.run.id;
      await store.admitResourceStart(first);
      await store.updateWorkflowRun(id, { status: 'running' });
      await store.failWorkflowRun(id, 'failed');
      // The failed run released its slot; a queued promise is ahead of its resume.
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      expect(await store.admitResourceStart(queued)).toMatchObject({ status: 'queued' });
      expect(await rejection(store.resumeWorkflowRun(id))).toMatchObject({
        blocker: { kind: 'run', id: holder.launch.run.id },
      });
      await store.updateWorkflowRun(holder.launch.run.id, { status: 'running' });
      await store.failWorkflowRun(holder.launch.run.id, 'failed');
      expect(await rejection(store.resumeWorkflowRun(id))).toMatchObject({
        blocker: { kind: 'request', id: queued.launch.run.id },
      });
      expect((await store.getWorkflowRun(id))?.status).toBe('failed');
    });
    const gateCursor: PauseCursor = { kind: 'pause', nodeId: 'ask', pauseId: 'ask-1' };
    const admitPaused = async (
      intent: ResourceStartIntent,
      question?: ReturnType<typeof questionDue>
    ): Promise<string> => {
      expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'admitted' });
      const id = intent.launch.run.id;
      await store.claimPendingWorkflowRun(id);
      await pauseAtAttention(store, id, question);
      return id;
    };
    const end = async (id: string): Promise<void> => {
      await store.claimPendingWorkflowRun(id);
      await store.completeWorkflowRun(id, { duration_ms: 1 });
    };
    const drain = (): ReturnType<IWorkflowStore['drainResourceStarts']> =>
      store.drainResourceStarts({ resource: 'resource', hostId: 'host' });
    const answeredCursor = { kind: 'answered' as const, nodeId: 'ask', pauseId: 'ask-1' };
    /** Answers the wait and makes the continuation host's claim of the answered pause. */
    const claimAnswered = async (id: string): Promise<WorkflowRun> => {
      await store.answerAttentionWait(id, attentionAnswer('use-main'));
      return store.resumeWorkflowRun(id, answeredCursor);
    };
    test('capacity is read at each admission and a lower one ends no holder', async () => {
      const [a, b] = [start('queue', 'host', 2), start('queue', 'host', 2)];
      for (const intent of [a, b])
        expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'admitted' });
      const c = start('queue', 'host', 3);
      expect(await store.admitResourceStart(c)).toMatchObject({ status: 'admitted' });
      await end(c.launch.run.id);
      const d = start('queue', 'host', 1);
      expect(await store.admitResourceStart(d)).toMatchObject({ status: 'queued' });
      expect(await drain()).toEqual([]);
      for (const { launch } of [a, b])
        expect((await store.getWorkflowRun(launch.run.id))?.status).toBe('pending');
      await end(a.launch.run.id);
      expect(await drain()).toEqual([]);
      await end(b.launch.run.id);
      expect(await drain()).toEqual([
        { status: 'admitted', requestId: d.launch.run.id, runId: d.launch.run.id },
      ]);
    });
    test('a direct start admits its pending run when a slot frees and records no refusal', async () => {
      const holder = start();
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      const direct = launch();
      const id = direct.run.id;
      // The pending row holds its own checkout; that must not block its admission.
      await store.createWorkflowRun({ ...direct.run, working_path: direct.execution.cwd });
      const admit = () =>
        store.admitPendingRun({ resource: 'resource', capacity: 1, launch: direct });
      // A store may always answer false; it must never call a free slot full.
      const full = () => store.pendingRunSlotFull({ resource: 'resource', capacity: 1, runId: id });
      expect(await admit()).toEqual({ kind: 'run', id: holder.launch.run.id, holds: 'slot' });
      expect(await store.getResourceStartRequest(id)).toBeNull();
      await end(holder.launch.run.id);
      expect(await full()).toBe(false);
      expect(await admit()).toBeNull();
      expect(await admit()).toBeNull();
      expect(await store.getResourceStartRequest(id)).toMatchObject({
        status: 'admitted',
        hostId: DIRECT_START_HOST_ID,
      });
      expect(await store.claimPendingWorkflowRun(id)).toMatchObject({ status: 'running' });
      expect(await store.admitResourceStart(start())).toMatchObject({
        status: 'queued',
        blocker: { kind: 'run', id },
      });
      // The slot is full again, but the run is no longer pending.
      expect(await full()).toBe(false);
    });
    test("a direct start is checked against its own capacity, not the slot's recorded one", async () => {
      const holder = start('queue', 'host', 1);
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      const direct = launch();
      await store.createWorkflowRun({ ...direct.run, working_path: direct.execution.cwd });
      expect(
        await store.admitPendingRun({ resource: 'resource', capacity: 2, launch: direct })
      ).toBeNull();
      // The declaration is not recorded: a binding start still sees the slot's capacity 1.
      expect(await store.admitResourceStart(start())).toMatchObject({ status: 'queued' });
    });
    test('a released paused run waits for capacity ahead of queued new starts', async () => {
      const a = await admitPaused(start());
      const b = start(),
        c = start();
      expect(await store.admitResourceStart(b)).toMatchObject({
        status: 'queued',
        blocker: { kind: 'run', id: a },
      });
      expect(await store.releasePausedRunSlot(a, gateCursor)).toEqual({ released: true });
      expect(await store.releasePausedRunSlot(a, gateCursor)).toEqual({ released: false });
      expect(await drain()).toEqual([
        { status: 'admitted', requestId: b.launch.run.id, runId: b.launch.run.id },
      ]);
      const refusal = await rejection(claimAnswered(a));
      expect(refusal).toBeInstanceOf(WorkflowResourceBusyError);
      expect(refusal).toMatchObject({
        blocker: { kind: 'run', id: b.launch.run.id },
        refusal: 'waiting',
      });
      const waiting = await store.getWorkflowRun(a);
      expect(waiting?.status).toBe('paused');
      const since = readCapacityWait(waiting?.metadata);
      expect(since).toBeDefined();
      await rejection(store.resumeWorkflowRun(a, answeredCursor));
      expect((await store.getWorkflowRun(a))?.started_at).toEqual(waiting?.started_at);
      expect((await store.getWorkflowRun(a))?.active_phase_started_at).toEqual(
        waiting?.active_phase_started_at
      );
      expect(readCapacityWait((await store.getWorkflowRun(a))?.metadata)).toEqual(since);
      // A release that removes nothing leaves the waiter's place intact.
      expect(await store.releasePausedRunSlot(a, gateCursor)).toEqual({ released: false });
      expect(readCapacityWait((await store.getWorkflowRun(a))?.metadata)).toEqual(since);
      // The waiter counts against capacity, so the new start queues behind the holder.
      expect(await store.admitResourceStart(c)).toMatchObject({ status: 'queued' });
      await end(b.launch.run.id);
      expect(await drain()).toEqual([]);
      expect((await store.resumeWorkflowRun(a, answeredCursor)).status).toBe('running');
      expect(readCapacityWait((await store.getWorkflowRun(a))?.metadata)).toBeUndefined();
      expect(await drain()).toEqual([]);
      expect(await store.releasePausedRunSlot(a, gateCursor)).toEqual({ released: false });
      expect(await store.listQueuedResourceStartsForHost('host')).toMatchObject([
        { id: c.launch.run.id },
      ]);
    });
    test('an early resume of a released pause does not hold capacity', async () => {
      const a = await admitPaused(start());
      expect(await store.releasePausedRunSlot(a, gateCursor)).toEqual({ released: true });
      const holder = start();
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      expect(await rejection(store.resumeWorkflowRun(a))).toMatchObject({
        blocker: { kind: 'run', id: holder.launch.run.id },
        refusal: 'paused',
      });
      const refused = await store.getWorkflowRun(a);
      expect(refused?.status).toBe('paused');
      expect(readCapacityWait(refused?.metadata)).toBeUndefined();
      await end(holder.launch.run.id);
      expect(await store.admitResourceStart(start())).toMatchObject({ status: 'admitted' });
      expect(await drain()).toEqual([]);
    });
    test('a refused resume of a ready pause keeps its place without a cursor', async () => {
      const notDue = { ...wait, resumeAt: '2999-01-01T00:00:00.000Z' };
      const event: Extract<WorkflowWaitContext, { kind: 'event' }> = {
        ...notDue,
        kind: 'event',
        event: 'ready',
        pauseId: 'ready-1',
      };
      const pauseAt = async (
        pause: 'answered' | 'due' | 'signaled' | 'not-due'
      ): Promise<string> => {
        const intent = start();
        expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'admitted' });
        const id = intent.launch.run.id;
        await store.claimPendingWorkflowRun(id);
        if (pause === 'answered') {
          await pauseAtAttention(store, id);
          await store.releasePausedRunSlot(id, gateCursor);
          await store.answerAttentionWait(id, attentionAnswer('use-main'));
          return id;
        }
        const pending = pause === 'due' ? wait : pause === 'signaled' ? event : notDue;
        await store.pauseWorkflowRunForWait(id, pending, { kind: 'started', stepName: 'wait' });
        await store.releasePausedRunSlot(id, {
          kind: 'wait',
          nodeId: pending.nodeId,
          resumeAt: pending.resumeAt,
          ...(pending.pauseId !== undefined ? { pauseId: pending.pauseId } : {}),
        });
        // A signal leaves the deadline in the future; the run is ready all the same.
        if (pause === 'signaled')
          expect(await store.signalWorkflowWait(id, event, {})).toEqual({ signaled: true });
        return id;
      };
      for (const pause of ['answered', 'due', 'signaled', 'not-due'] as const) {
        const a = await pauseAt(pause);
        const holder = start();
        expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
        const ready = pause !== 'not-due';
        // Answer surfaces (API, CLI, chat) resume without the host's cursor.
        expect(await rejection(store.resumeWorkflowRun(a))).toMatchObject({
          refusal: ready ? 'waiting' : 'paused',
        });
        expect(readCapacityWait((await store.getWorkflowRun(a))?.metadata) !== undefined).toBe(
          ready
        );
        const later = start();
        expect(await store.admitResourceStart(later)).toMatchObject({ status: 'queued' });
        await end(holder.launch.run.id);
        expect(await drain()).toHaveLength(ready ? 0 : 1);
        if (ready) {
          expect((await store.resumeWorkflowRun(a)).status).toBe('running');
          await store.completeWorkflowRun(a, { duration_ms: 1 });
          expect(await drain()).toHaveLength(1);
        } else await store.cancelWorkflowRun(a);
        await end(later.launch.run.id);
      }
    });
    test('a cancelled capacity waiter stops counting against capacity', async () => {
      const a = await admitPaused(start());
      expect(await store.releasePausedRunSlot(a, gateCursor)).toEqual({ released: true });
      const holder = start();
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      expect(await rejection(claimAnswered(a))).toMatchObject({ refusal: 'waiting' });
      await end(holder.launch.run.id);
      expect(await store.cancelWorkflowRun(a)).toEqual({ cancelled: true });
      expect(await store.admitResourceStart(start())).toMatchObject({ status: 'admitted' });
      expect(await drain()).toEqual([]);
    });
    test('a start on a checkout a paused run that may mutate holds keeps its place while the slot goes on', async () => {
      const shared = { cwd: '/conformance/shared' };
      const paused = await admitPaused(start('queue', 'host', 1, shared));
      const first = start('queue', 'host', 1, shared),
        other = start(),
        later = start('queue', 'host', 1, shared);
      for (const intent of [first, other, later])
        expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'queued' });
      expect(await store.releasePausedRunSlot(paused, gateCursor)).toEqual({ released: true });
      expect(await drain()).toEqual([
        { status: 'admitted', requestId: other.launch.run.id, runId: other.launch.run.id },
      ]);
      expect(await store.getWorkflowRun(first.launch.run.id)).toBeNull();
      await end(other.launch.run.id);
      // A new start that would be refused the checkout is skipped behind the paused run.
      expect(await store.admitResourceStart(start('skip', 'host', 1, shared))).toMatchObject({
        status: 'skipped',
        blocker: { kind: 'run', id: paused },
      });
      // The free slot still passes over the held checkout.
      expect(await drain()).toEqual([]);
      expect(await store.cancelWorkflowRun(paused)).toEqual({ cancelled: true });
      expect(await drain()).toEqual([
        { status: 'admitted', requestId: first.launch.run.id, runId: first.launch.run.id },
      ]);
      expect(await store.listQueuedResourceStartsForHost('host')).toMatchObject([
        { id: later.launch.run.id },
      ]);
    });
    test('a paused read-only run holds its checkout only against starts that may mutate', async () => {
      const shared = { cwd: '/conformance/shared' };
      const readOnly = (overlap: 'queue' | 'skip'): ResourceStartIntent => {
        const intent = start(overlap, 'host', 1, shared);
        intent.launch.run.metadata.admission_checkout_guard = false;
        return intent;
      };
      const paused = await admitPaused(readOnly('queue'));
      expect(await store.releasePausedRunSlot(paused, gateCursor)).toEqual({ released: true });
      // A start that may mutate is skipped behind the paused run, though the slot is free.
      expect(await store.admitResourceStart(start('skip', 'host', 1, shared))).toMatchObject({
        status: 'skipped',
        blocker: { kind: 'run', id: paused },
      });
      // A read-only start takes the free slot beside the paused run.
      const next = readOnly('skip');
      expect(await store.admitResourceStart(next)).toMatchObject({ status: 'admitted' });
      const queued = readOnly('queue');
      expect(await store.admitResourceStart(queued)).toMatchObject({
        status: 'queued',
        blocker: { kind: 'run', id: next.launch.run.id },
      });
      await end(next.launch.run.id);
      // The paused run still holds the checkout; the queued read-only start takes the slot.
      expect(await drain()).toEqual([
        { status: 'admitted', requestId: queued.launch.run.id, runId: queued.launch.run.id },
      ]);
    });
    test('a start waits for its checkout until the run holding it ends, at any capacity', async () => {
      const shared = { cwd: '/conformance/shared' };
      const paused = await admitPaused(start('queue', 'host', 2, shared));
      expect(await store.releasePausedRunSlot(paused, gateCursor)).toEqual({ released: true });
      const first = start('queue', 'host', 2, shared);
      expect(await store.admitResourceStart(first)).toMatchObject({
        status: 'queued',
        blocker: { kind: 'run', id: paused },
      });
      expect((await claimAnswered(paused)).status).toBe('running');
      const second = start('queue', 'host', 2, shared);
      expect(await store.admitResourceStart(second)).toMatchObject({ status: 'queued' });
      // A slot is free, but the continued run still holds the checkout.
      expect(await drain()).toEqual([]);
      await end(paused);
      // One drain admits one start per checkout.
      expect(await drain()).toEqual([
        { status: 'admitted', requestId: first.launch.run.id, runId: first.launch.run.id },
      ]);
      await end(first.launch.run.id);
      expect(await drain()).toEqual([
        { status: 'admitted', requestId: second.launch.run.id, runId: second.launch.run.id },
      ]);
    });
    test('an explicit worktree branch is one checkout; a lane without one never shares', async () => {
      const lane = { isolation: { kind: 'worktree' as const, branch: 'lane' } };
      const paused = await admitPaused(start('queue', 'host', 1, lane));
      expect(await store.releasePausedRunSlot(paused, gateCursor)).toEqual({ released: true });
      expect(await store.admitResourceStart(start('queue', 'host', 1, lane))).toMatchObject({
        status: 'queued',
        blocker: { kind: 'run', id: paused },
      });
      expect(
        await store.admitResourceStart(
          start('queue', 'host', 1, { isolation: { kind: 'worktree' } })
        )
      ).toMatchObject({ status: 'admitted' });
    });
    test('capacity waiters keep their refusal order and block a failed run resume', async () => {
      const first = await admitPaused(start());
      await claimAnswered(first);
      await pauseAtAttention(store, first);
      await harness.backdate(first, {
        started_at: new Date('2020-01-01'),
        active_phase_started_at: new Date('2022-01-01'),
      });
      await store.releasePausedRunSlot(first, gateCursor);
      const second = await admitPaused(start());
      await harness.backdate(second, {
        started_at: new Date('2019-01-01'),
        active_phase_started_at: new Date('2021-01-01'),
      });
      await store.releasePausedRunSlot(second, gateCursor);
      const holder = start();
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      const holderId = holder.launch.run.id;
      for (const id of [first, second]) {
        expect(await rejection(claimAnswered(id))).toMatchObject({
          blocker: { kind: 'run', id: holderId },
        });
        await Bun.sleep(2);
      }
      await store.claimPendingWorkflowRun(holderId);
      await store.failWorkflowRun(holderId, 'failed');
      expect(await rejection(store.resumeWorkflowRun(second, answeredCursor))).toMatchObject({
        blocker: { kind: 'run', id: first },
      });
      expect(await rejection(store.resumeWorkflowRun(holderId))).toMatchObject({
        blocker: { kind: 'run', id: first },
        refusal: 'failed',
      });
      expect((await store.resumeWorkflowRun(first, answeredCursor)).status).toBe('running');
      expect(await rejection(store.resumeWorkflowRun(second, answeredCursor))).toMatchObject({
        blocker: { kind: 'run', id: first },
      });
    });
    describe('a run refused for capacity is due once its slot has room', () => {
      const due = async (limit = 50): Promise<string[]> =>
        (await store.listDueWorkflowContinuations(new Date(), limit)).map(run => run.id);
      /** An admitted run paused at its question, which gave its slot back. */
      const released = async (question?: ReturnType<typeof questionDue>): Promise<string> => {
        const id = await admitPaused(start(), question);
        expect(await store.releasePausedRunSlot(id, gateCursor)).toEqual({ released: true });
        return id;
      };
      /** Admit a run that fills the slot. */
      const hold = async (): Promise<string> => {
        const holder = start();
        expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
        await store.claimPendingWorkflowRun(holder.launch.run.id);
        return holder.launch.run.id;
      };
      /** Answer the run and refuse its continuation, as a wake pass that finds the slot full. */
      const refuse = async (id: string): Promise<void> => {
        expect(await rejection(claimAnswered(id))).toMatchObject({ refusal: 'waiting' });
        await store.deferWorkflowContinuation(id, new Date().toISOString(), answeredCursor);
        // The next refusal is recorded at a later time, so it goes behind this one.
        await Bun.sleep(2);
      };

      test.each<[string, (holder: string) => Promise<unknown>]>([
        ['the holder ends', holder => end(holder)],
        [
          'the holder pauses and gives its slot back',
          async holder => {
            await pauseAtAttention(store, holder);
            await store.releasePausedRunSlot(holder, gateCursor);
          },
        ],
        ['the capacity is raised', () => harness.setResourceCapacity('resource', 2)],
      ])('%s', async (_case, free) => {
        const waiter = await released();
        const holder = await hold();
        await refuse(waiter);
        expect(await due()).toEqual([]);
        await free(holder);
        expect(await due()).toEqual([waiter]);
      });

      test('a full slot holds back the continuation of an overdue question, not its expiry', async () => {
        const overdue = await released(questionDue());
        const holder = await hold();
        expect(await due()).toEqual([overdue]);
        expect(await store.expireAttentionWait(overdue, 'ask-1', new Date())).toEqual({
          expired: true,
        });
        expect(await rejection(store.resumeWorkflowRun(overdue, answeredCursor))).toMatchObject({
          refusal: 'waiting',
        });
        expect(await due()).toEqual([]);
        await end(holder);
        expect(await due()).toEqual([overdue]);
        expect((await store.resumeWorkflowRun(overdue, answeredCursor)).status).toBe('running');
      });

      test('two waiting runs are due one after the other, ahead of a queued start', async () => {
        const first = await released();
        const second = await released();
        const holder = await hold();
        const queued = start();
        expect(await store.admitResourceStart(queued)).toMatchObject({ status: 'queued' });
        await refuse(first);
        await refuse(second);
        await end(holder);
        expect(await due()).toEqual([first]);
        expect(await drain()).toEqual([]);
        // Two passes that meet on the freed slot: one of them continues the run.
        const passes = await Promise.allSettled([
          store.resumeWorkflowRun(first, answeredCursor),
          store.resumeWorkflowRun(first, answeredCursor),
        ]);
        expect(passes.map(pass => pass.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(await due()).toEqual([]);
        await store.completeWorkflowRun(first, { duration_ms: 1 });
        expect(await due()).toEqual([second]);
        expect(await drain()).toEqual([]);
        expect((await store.resumeWorkflowRun(second, answeredCursor)).status).toBe('running');
        await store.completeWorkflowRun(second, { duration_ms: 1 });
        expect(await drain()).toHaveLength(1);
      });

      test('a later retry time still holds a run whose slot has room', async () => {
        const waiter = await released();
        const holder = await hold();
        await refuse(waiter);
        await end(holder);
        const later = new Date(Date.now() + 60_000);
        await store.deferWorkflowContinuation(waiter, later.toISOString(), answeredCursor);
        expect(await due()).toEqual([]);
        expect((await store.listDueWorkflowContinuations(later, 50)).map(run => run.id)).toEqual([
          waiter,
        ]);
      });

      test('a waiting run takes no place in the page of another due run', async () => {
        const waiter = await released();
        await hold();
        await refuse(waiter);
        // An answered pause has no time of its own, so it sorts after the waiting run.
        const other = await running(store);
        await pauseAtAttention(store, other.id);
        await store.answerAttentionWait(other.id, attentionAnswer('use-main'));
        expect(await due(1)).toEqual([other.id]);
      });
    });
    test('a failed run resumes beside a capacity waiter while a slot is free', async () => {
      const failed = start('queue', 'host', 3);
      const failedId = failed.launch.run.id;
      await store.admitResourceStart(failed);
      await store.updateWorkflowRun(failedId, { status: 'running' });
      await store.failWorkflowRun(failedId, 'failed');
      const waiter = await admitPaused(start('queue', 'host', 3));
      await store.releasePausedRunSlot(waiter, gateCursor);
      const holders = Array.from({ length: 3 }, () => start('queue', 'host', 3));
      for (const holder of holders)
        expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      expect(await rejection(claimAnswered(waiter))).toMatchObject({ refusal: 'waiting' });
      for (const holder of holders) await end(holder.launch.run.id);
      // No holders and one waiter leave two of three slots free.
      expect((await store.resumeWorkflowRun(failedId)).status).toBe('running');
      expect(await store.admitResourceStart(start('queue', 'host', 3))).toMatchObject({
        status: 'admitted',
      });
    });
    test('a failed run does not resume into the slot a capacity waiter fills', async () => {
      const failed = start();
      const failedId = failed.launch.run.id;
      await store.admitResourceStart(failed);
      await store.updateWorkflowRun(failedId, { status: 'running' });
      await store.failWorkflowRun(failedId, 'failed');
      const waiter = await admitPaused(start());
      await store.releasePausedRunSlot(waiter, gateCursor);
      const holder = start();
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      expect(await rejection(claimAnswered(waiter))).toMatchObject({ refusal: 'waiting' });
      await end(holder.launch.run.id);
      // No holders and one waiter fill the only slot.
      expect(await rejection(store.resumeWorkflowRun(failedId))).toMatchObject({
        blocker: { kind: 'run', id: waiter },
        refusal: 'failed',
      });
      expect((await claimAnswered(waiter)).status).toBe('running');
    });
    for (const kind of ['time', 'event'] as const) {
      for (const owner of ['node', 'loop_group'] as const) {
        // Only a time wait continues without a pause id; an event wait without one is
        // reported for the operator and never continued.
        for (const legacy of kind === 'time' ? [false, true] : [false]) {
          test(`a delayed deadline release cannot remove a later occurrence with the same deadline (${kind}, ${owner}, legacy=${legacy})`, async () => {
            const intent = start();
            expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'admitted' });
            const id = intent.launch.run.id;
            await store.claimPendingWorkflowRun(id);
            const owned =
              owner === 'loop_group'
                ? {
                    ...wait,
                    owner,
                    bodyWaitId: 'body-wait',
                    iteration: 1,
                    sessionId: null,
                    sessionProvider: null,
                  }
                : wait;
            const context = kind === 'event' ? { ...owned, kind, event: 'ready' } : owned;
            const first = { ...context, ...(legacy ? {} : { pauseId: 'first-wait' }) };
            const second = { ...context, pauseId: 'second-wait' };
            const cursor = {
              kind: 'wait' as const,
              nodeId: first.nodeId,
              resumeAt: first.resumeAt,
              pauseId: first.pauseId,
            };
            await store.pauseWorkflowRunForWait(id, first, { kind: 'started', stepName: 'wait' });
            expect(await store.releasePausedRunSlot(id, cursor)).toEqual({ released: true });
            await store.resumeWorkflowRun(id, cursor);
            await store.clearWorkflowWaitContext(id, first, {
              stepName: 'wait',
              result: { status: 'satisfied', waited_ms: 0 },
            });
            await store.pauseWorkflowRunForWait(id, second, { kind: 'started', stepName: 'wait' });
            expect(await store.releasePausedRunSlot(id, cursor)).toEqual({ released: false });
            expect(await rejection(store.resumeWorkflowRun(id, cursor))).toBeInstanceOf(
              WorkflowNotResumableError
            );
            const legacyCursor = {
              kind: 'wait' as const,
              nodeId: wait.nodeId,
              resumeAt: wait.resumeAt,
            };
            expect(await store.releasePausedRunSlot(id, legacyCursor)).toEqual({ released: false });
            expect(await rejection(store.resumeWorkflowRun(id, legacyCursor))).toBeInstanceOf(
              WorkflowNotResumableError
            );
            await store.deferWorkflowContinuation(id, schedule.deadlineAt, cursor);
            expect(
              (await store.getWorkflowRun(id))?.metadata.continuation_retry_at
            ).toBeUndefined();
            expect(await store.admitResourceStart(start())).toMatchObject({
              status: 'queued',
              blocker: { kind: 'run', id },
            });
            const secondCursor = { ...cursor, pauseId: second.pauseId };
            await store.deferWorkflowContinuation(id, schedule.deadlineAt, secondCursor);
            expect((await store.getWorkflowRun(id))?.metadata.continuation_retry_at).toBe(
              schedule.deadlineAt
            );
            await store.resumeWorkflowRun(id, secondCursor);
            const completion = {
              stepName: 'wait',
              result: { status: 'satisfied' as const, waited_ms: 0 },
            };
            expect(await store.clearWorkflowWaitContext(id, first, completion)).toEqual({
              cleared: false,
            });
            expect(await store.clearWorkflowWaitContext(id, wait, completion)).toEqual({
              cleared: false,
            });
            expect(await store.clearWorkflowWaitContext(id, second, completion)).toMatchObject({
              cleared: true,
            });
            await store.pauseWorkflowRunForWait(id, second, { kind: 'continued' });
            expect(await store.releasePausedRunSlot(id, secondCursor)).toEqual({ released: true });
          });
        }
      }
    }
    test('a delayed release cannot remove a later usage-limit wait with the same reset', async () => {
      const intent = start();
      expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'admitted' });
      const id = intent.launch.run.id;
      await store.claimPendingWorkflowRun(id);
      const limit: Extract<WorkflowWaitContext, { kind: 'quota' }> = {
        owner: 'node',
        nodeId: 'implement',
        kind: 'quota',
        pauseId: 'first-limit',
        waitingSince: wait.waitingSince,
        resumeAt: wait.resumeAt,
      };
      const cursor = deadlineWaitCursor(limit);
      await store.pauseWorkflowRunForWait(id, limit, { kind: 'started', stepName: limit.nodeId });
      expect(await store.releasePausedRunSlot(id, cursor)).toEqual({ released: true });
      await store.resumeWorkflowRun(id, cursor);
      const again = { ...limit, pauseId: 'second-limit' };
      await store.pauseWorkflowRunForWait(id, again, { kind: 'started', stepName: again.nodeId });
      expect(await store.releasePausedRunSlot(id, cursor)).toEqual({ released: false });
      expect(await rejection(store.resumeWorkflowRun(id, cursor))).toBeInstanceOf(
        WorkflowNotResumableError
      );
      expect(await store.releasePausedRunSlot(id, deadlineWaitCursor(again))).toEqual({
        released: true,
      });
    });
    test('a start whose provider waits for a usage limit is held before it has a run, and admitted in order after the reset', async () => {
      // Capacity is never what holds a start here. Each start asks for a worktree of its own,
      // the lane a held start must not get.
      const on = (provider: string | undefined, overlap: 'queue' | 'skip' = 'queue') => {
        const intent = start(overlap, 'host', 8, { isolation: { kind: 'worktree' } });
        if (provider) intent.launch.run.metadata[START_PROVIDERS_METADATA_KEY] = [provider];
        return intent;
      };
      /** A run on its own resource, paused on a usage limit its node's failure records. */
      const pausedOnLimit = async (failure: Record<string, string>) => {
        const intent = { ...on(undefined), resource: 'elsewhere' };
        const id = intent.launch.run.id;
        expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'admitted' });
        await store.claimPendingWorkflowRun(id);
        await store.persistWorkflowEvent({
          workflow_run_id: id,
          event_type: 'node_failed',
          step_name: 'implement',
          data: failure,
        });
        const limit: Extract<WorkflowWaitContext, { kind: 'quota' }> = {
          owner: 'node',
          nodeId: 'implement',
          kind: 'quota',
          pauseId: 'limit',
          waitingSince: new Date().toISOString(),
          resumeAt: new Date(Date.now() + 3_600_000).toISOString(),
        };
        await store.pauseWorkflowRunForWait(id, limit, { kind: 'started', stepName: 'implement' });
        expect(await store.releasePausedRunSlot(id, deadlineWaitCursor(limit))).toEqual({
          released: true,
        });
        return { id, limit };
      };
      // The wait records no provider: the waiting node's failure does.
      const { id, limit } = await pausedOnLimit({ provider: 'claude', error: 'usage limit' });
      // A failure that names no provider holds nothing, whatever its text says.
      await pausedOnLimit({ error: 'codex usage limit reached; resets in 1 hour' });

      // A skip binding held only by the limit keeps its place in the queue too.
      const [first, second, third] = [on('claude'), on('claude', 'skip'), on('claude')];
      for (const intent of [first, second, third])
        expect(await store.admitResourceStart(intent)).toMatchObject({
          status: 'queued',
          blocker: { kind: 'run', id },
        });
      for (const intent of [first, second, third])
        expect(await store.getWorkflowRun(intent.launch.run.id)).toBeNull();
      // The report says which starts are held, by request; its order promises nothing.
      expect(
        new Map(
          (await store.listUsageLimitedStarts()).map(held => {
            const { provider, runId, resumeAt } = held.usageLimit;
            return [held.requestId, { provider, runId, resumeAt }];
          })
        )
      ).toEqual(
        new Map(
          [first, second, third].map(intent => [
            intent.launch.run.id,
            { provider: 'claude', runId: id, resumeAt: limit.resumeAt },
          ])
        )
      );
      // Another provider, or none recorded, is admitted at once, past the held starts of its host.
      expect(await store.admitResourceStart(on('codex'))).toMatchObject({ status: 'admitted' });
      expect(await store.admitResourceStart(on(undefined))).toMatchObject({
        status: 'admitted',
      });
      expect(await drain()).toEqual([]);

      // The reset passes: the held starts are admitted in queue order.
      await store.updateWorkflowRun(id, {
        metadata: { wait: { ...limit, resumeAt: new Date(Date.now() - 1000).toISOString() } },
      });
      expect(await store.listUsageLimitedStarts()).toEqual([]);
      expect(await drain()).toEqual(
        [first, second, third].map(intent => ({
          status: 'admitted',
          requestId: intent.launch.run.id,
          runId: intent.launch.run.id,
        }))
      );

      // A loop group's failure names the provider of the body failure it forwarded.
      const forwarded = await pausedOnLimit({ failure_provider: 'pi', error: 'group failed' });
      expect(await store.admitResourceStart(on('pi'))).toMatchObject({
        status: 'queued',
        blocker: { kind: 'run', id: forwarded.id },
      });
    });
    test('release refuses another pause and a run that holds no slot', async () => {
      const id = await admitPaused(start());
      for (const cursor of [
        { ...gateCursor, pauseId: 'other' },
        { ...gateCursor, nodeId: 'other' },
        { kind: 'wait' as const, nodeId: 'review', resumeAt: wait.resumeAt },
      ])
        expect(await store.releasePausedRunSlot(id, cursor)).toEqual({ released: false });
      expect(await store.admitResourceStart(start())).toMatchObject({
        status: 'queued',
        blocker: { kind: 'run', id },
      });
      const plain = await running(store);
      await pauseAtAttention(store, plain.id);
      expect(await store.releasePausedRunSlot(plain.id, gateCursor)).toEqual({ released: false });
      expect((await store.getWorkflowRun(plain.id))?.status).toBe('paused');
    });
    test('a paused run that kept its slot resumes ahead of queued new starts', async () => {
      const id = await admitPaused(start());
      const queued = start();
      expect(await store.admitResourceStart(queued)).toMatchObject({ status: 'queued' });
      expect((await store.resumeWorkflowRun(id)).status).toBe('running');
      expect(await drain()).toEqual([]);
      expect(await store.listQueuedResourceStartsForHost('host')).toMatchObject([
        { id: queued.launch.run.id },
      ]);
    });
    test('capacity admits multiple holders and drain fills every released slot in FIFO order', async () => {
      const intents = Array.from({ length: 5 }, () => start('queue', 'host', 2));
      const decisions = [];
      for (const intent of intents) decisions.push(await store.admitResourceStart(intent));
      expect(decisions.map(row => row.status)).toEqual([
        'admitted',
        'admitted',
        'queued',
        'queued',
        'queued',
      ]);
      for (const input of intents.slice(0, 2)) await store.cancelWorkflowRun(input.launch.run.id);
      expect(await store.drainResourceStarts({ resource: 'resource', hostId: 'host' })).toEqual(
        intents.slice(2, 4).map(input => ({
          status: 'admitted',
          requestId: input.launch.run.id,
          runId: input.launch.run.id,
        }))
      );
      expect(await store.drainResourceStarts({ resource: 'resource', hostId: 'host' })).toEqual([]);
      expect(await store.listQueuedResourceStartsForHost('host')).toMatchObject([
        { id: intents[4].launch.run.id },
      ]);
    });
    test('admission keeps FIFO per host, passes over another host, skips overlap and withdraws queued work', async () => {
      const store = harness.store;
      const owner = start(),
        queued = start('queue', 'other'),
        later = start(),
        last = start(),
        skipped = start('skip');
      await store.admitResourceStart(owner);
      expect(await store.admitResourceStart(queued)).toMatchObject({
        status: 'queued',
        blocker: { kind: 'run', id: owner.launch.run.id },
      });
      // Another host's queued start does not block this host; the full slot does.
      expect(await store.admitResourceStart(later)).toMatchObject({
        status: 'queued',
        blocker: { kind: 'run', id: owner.launch.run.id },
      });
      // This host's own queue does.
      expect(await store.admitResourceStart(skipped)).toMatchObject({
        status: 'skipped',
        blocker: { kind: 'request', id: later.launch.run.id },
      });
      expect(await store.getWorkflowRun(skipped.launch.run.id)).toBeNull();
      await store.claimPendingWorkflowRun(owner.launch.run.id);
      await store.completeWorkflowRun(owner.launch.run.id, { duration_ms: 1 });
      // The slot is free. The other host's older start waits only for its own drain, so
      // it blocks neither this host's queue nor its new starts; this host's queue keeps
      // its own order.
      expect(await store.admitResourceStart(last)).toMatchObject({
        status: 'queued',
        blocker: { kind: 'request', id: later.launch.run.id },
      });
      expect(await store.drainResourceStarts({ resource: 'resource', hostId: 'host' })).toEqual([
        { status: 'admitted', requestId: later.launch.run.id, runId: later.launch.run.id },
      ]);
      expect(await store.listQueuedResourceStartsForHost('other')).toMatchObject([
        { id: queued.launch.run.id },
      ]);
      expect(await store.withdrawQueuedResourceStart(queued.launch.run.id)).toEqual({
        launch: queued.launch,
      });
      expect(await store.withdrawQueuedResourceStart(queued.launch.run.id)).toEqual({
        status: 'withdrawn',
        origin: null,
      });
      expect(await store.withdrawQueuedResourceStart(owner.launch.run.id)).toEqual({
        status: 'admitted',
        origin: null,
      });
      expect(await store.withdrawQueuedResourceStart(crypto.randomUUID())).toBeNull();
      expect(await store.withdrawQueuedResourceStart('not-a-uuid')).toBeNull();
      expect(await store.listQueuedResourceStartsForHost('host')).toMatchObject([
        { id: last.launch.run.id },
      ]);
    });
  });
}
