import { expect, test } from 'bun:test';
import { refusedForBaseChange } from '../schemas/run-terminal-reason';
import { DETACHED_LAUNCH_METADATA_KEY, executionClaim } from '../store';
import type { WorkflowStoreHarness } from '../store-conformance';
import type { WorkflowRunFailureOptions } from '../workflow-run-failure';
import { pauseAtAttention } from './fixtures';

export function describeExecutionFailureConformance(getHarness: () => WorkflowStoreHarness): void {
  for (const condition of ['detached', 'pending', 'combined'] as const) {
    const options: WorkflowRunFailureOptions = {
      exitReason: 'launch_failed',
      ...(condition !== 'pending' ? { pendingLaunchToken: 'launch-token' } : {}),
      ...(condition !== 'detached' ? { pendingOnly: true } : {}),
    };
    const states = [
      'pending',
      'wrong token',
      'running',
      'paused',
      'completed',
      'failed',
      'cancelled',
      'missing',
    ] as const;
    test.each(states.filter(state => condition !== 'pending' || state !== 'wrong token'))(
      `startup failure preserves ownership (${condition}): %s`,
      async state => {
        const harness = getHarness();
        const { store } = harness;
        const run = await store.createWorkflowRun({
          workflow_name: 'startup',
          user_message: '',
          metadata: { [DETACHED_LAUNCH_METADATA_KEY]: 'launch-token' },
        });
        if (state !== 'pending' && state !== 'wrong token' && state !== 'missing') {
          await store.claimPendingWorkflowRun(run.id);
          if (state === 'paused') await pauseAtAttention(store, run.id);
          if (state === 'completed') await store.completeWorkflowRun(run.id, { duration_ms: 0 });
          if (state === 'failed') await store.failWorkflowRun(run.id, 'first failure');
          if (state === 'cancelled') await store.cancelWorkflowRun(run.id);
        }
        const before = await store.getWorkflowRun(run.id);
        const events = await store.listWorkflowEvents(run.id);
        const reports = harness.terminalReports();
        expect(
          await store.failWorkflowRun(
            state === 'missing' ? crypto.randomUUID() : run.id,
            'startup failed',
            {
              ...options,
              ...(state === 'wrong token' ? { pendingLaunchToken: 'stale-token' } : {}),
            }
          )
        ).toEqual({
          failed: state === 'pending',
        });
        if (state === 'pending') {
          expect(await store.getWorkflowRun(run.id)).toMatchObject({
            status: 'failed',
            metadata: { error: 'startup failed', stop_reason: { reason: 'launch_failed' } },
          });
          expect(
            (await store.listWorkflowEvents(run.id)).filter(
              event => event.event_type === 'workflow_failed'
            )
          ).toHaveLength(1);
          expect(harness.terminalReports()).toEqual([...reports, run.id]);
        } else {
          expect(await store.getWorkflowRun(run.id)).toEqual(before);
          expect(await store.listWorkflowEvents(run.id)).toEqual(events);
          expect(harness.terminalReports()).toEqual(reports);
        }
      }
    );
  }
  test.each([true, false, undefined])(
    'a launch failure records on its row and its event that preflight refused it only when it did: %s',
    async preflightRefusal => {
      const { store } = getHarness();
      const run = await store.createWorkflowRun({ workflow_name: 'refused', user_message: '' });
      await store.failWorkflowRun(run.id, 'the start was refused', {
        pendingOnly: true,
        exitReason: 'launch_failed',
        preflightRefusal,
      });
      const recorded = preflightRefusal ? { preflight_refusal: true } : {};
      expect((await store.getWorkflowRun(run.id))?.metadata.stop_reason).toEqual({
        reason: 'launch_failed',
        ...recorded,
      });
      const failed = (await store.listWorkflowEvents(run.id)).find(
        event => event.event_type === 'workflow_failed'
      );
      expect(failed?.data).toMatchObject({ exit_reason: 'launch_failed', ...recorded });
      if (!preflightRefusal) expect(failed?.data).not.toHaveProperty('preflight_refusal');
    }
  );
  test.each([true, false])(
    'a launch failure records on its row that its base changed only when it did: %s',
    async baseChanged => {
      const { store } = getHarness();
      const run = await store.createWorkflowRun({ workflow_name: 'refused', user_message: '' });
      await store.failWorkflowRun(run.id, 'the base changed', {
        pendingOnly: true,
        exitReason: 'launch_failed',
        preflightRefusal: true,
        baseChanged,
      });
      const metadata = (await store.getWorkflowRun(run.id))?.metadata ?? {};
      expect(refusedForBaseChange(metadata)).toBe(baseChanged);
      expect(metadata.stop_reason).toEqual({ reason: 'launch_failed', preflight_refusal: true });
    }
  );
  for (const claimedBefore of [false, true]) {
    test.each([
      'running',
      'successor',
      'pending',
      'paused',
      'completed',
      'failed',
      'cancelled',
      'missing',
    ] as const)(
      `execution-scoped failure preserves ownership (resumed: ${claimedBefore}): %s`,
      async state => {
        const harness = getHarness();
        const { store } = harness;
        const run = await store.createWorkflowRun({ workflow_name: 'signal', user_message: '' });
        await store.claimPendingWorkflowRun(run.id);
        if (claimedBefore) {
          await pauseAtAttention(store, run.id);
          await store.resumeWorkflowRun(run.id);
        }
        const predecessor = await store.getWorkflowRun(run.id);
        if (!predecessor) throw new Error('Missing predecessor');
        const expectedExecutionClaim = executionClaim(predecessor.metadata);
        if (state === 'successor') {
          await pauseAtAttention(store, run.id);
          await store.resumeWorkflowRun(run.id);
        } else if (state === 'pending') {
          await store.updateWorkflowRun(run.id, { status: 'pending' });
        } else if (state === 'paused') await pauseAtAttention(store, run.id);
        else if (state === 'completed') await store.completeWorkflowRun(run.id, { duration_ms: 0 });
        else if (state === 'failed') await store.failWorkflowRun(run.id, 'earlier failure');
        else if (state === 'cancelled') await store.cancelWorkflowRun(run.id);
        const before = await store.getWorkflowRun(run.id);
        const events = await store.listWorkflowEvents(run.id);
        const reports = harness.terminalReports();
        expect(
          await store.failWorkflowRun(
            state === 'missing' ? crypto.randomUUID() : run.id,
            'signal',
            {
              expectedExecutionClaim,
              exitReason: 'process_terminated',
              signal: 'SIGTERM',
            }
          )
        ).toEqual({ failed: state === 'running' });
        if (state === 'running') {
          expect(await store.getWorkflowRun(run.id)).toMatchObject({
            status: 'failed',
            metadata: { stop_reason: { reason: 'process_terminated', signal: 'SIGTERM' } },
          });
          expect(
            (await store.listWorkflowEvents(run.id)).filter(
              event => event.event_type === 'workflow_failed'
            )
          ).toHaveLength(1);
          expect(harness.terminalReports()).toEqual([...reports, run.id]);
        } else {
          expect(await store.getWorkflowRun(run.id)).toEqual(before);
          expect(await store.listWorkflowEvents(run.id)).toEqual(events);
          expect(harness.terminalReports()).toEqual(reports);
        }
      }
    );
  }
  test.each(['pending', 'running', 'paused'] as const)(
    'a pending-only cancel writes only a pending run: %s',
    async state => {
      const harness = getHarness();
      const { store } = harness;
      const run = await store.createWorkflowRun({ workflow_name: 'refused', user_message: '' });
      if (state !== 'pending') await store.claimPendingWorkflowRun(run.id);
      if (state === 'paused') await pauseAtAttention(store, run.id);
      const before = await store.getWorkflowRun(run.id);
      const events = await store.listWorkflowEvents(run.id);
      expect(
        await store.cancelWorkflowRun(
          run.id,
          { cancel_reason: 'precondition_failed', reason: 'refused on purpose' },
          { pendingOnly: true }
        )
      ).toEqual({ cancelled: state === 'pending' });
      if (state === 'pending') {
        // The refusal's reason is the row's error, so a parent reading the row can name it.
        expect(await store.getWorkflowRun(run.id)).toMatchObject({
          status: 'cancelled',
          metadata: { error: 'refused on purpose' },
        });
      } else {
        expect(await store.getWorkflowRun(run.id)).toEqual(before);
        expect(await store.listWorkflowEvents(run.id)).toEqual(events);
      }
    }
  );
  test('a refusal cancel of a failed run keeps the failure as its error', async () => {
    const { store } = getHarness();
    const run = await store.createWorkflowRun({ workflow_name: 'refused', user_message: '' });
    await store.claimPendingWorkflowRun(run.id);
    await store.failWorkflowRun(run.id, 'first failure');
    expect(
      await store.cancelWorkflowRun(run.id, {
        cancel_reason: 'precondition_failed',
        reason: 'refused later',
      })
    ).toMatchObject({ cancelled: true });
    expect(await store.getWorkflowRun(run.id)).toMatchObject({
      status: 'cancelled',
      metadata: { error: 'first failure' },
    });
  });

  // Its failure stops no item, so attention lists it by this key (`runFailedMetadata`). A
  // child's failure is its parent's to tell.
  test.each(['top-level', 'child'] as const)(
    'a failure on no item records run_failed only on a top-level run, until a resume (%s)',
    async role => {
      const { store } = getHarness();
      const parent =
        role === 'child'
          ? await store.createWorkflowRun({ workflow_name: 'parent', user_message: '' })
          : undefined;
      const run = await store.createWorkflowRun({
        workflow_name: 'inspect',
        user_message: '',
        ...(parent === undefined ? {} : { parent_run_id: parent.id }),
      });
      const expected = role === 'top-level' ? true : undefined;
      const recorded = async (): Promise<unknown> =>
        (await store.getWorkflowRun(run.id))?.metadata.run_failed;
      await store.claimPendingWorkflowRun(run.id);
      expect(await recorded()).toBeUndefined();
      await store.failWorkflowRun(run.id, 'first');
      expect(await recorded()).toBe(expected);
      await store.resumeWorkflowRun(run.id);
      expect(await recorded()).toBeUndefined();
      await store.failWorkflowRun(run.id, 'second');
      expect(await recorded()).toBe(expected);
    }
  );
}
