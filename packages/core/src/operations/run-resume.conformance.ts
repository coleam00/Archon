/**
 * The resume operation's conformance fixtures: every surface (core called directly, the CLI,
 * HTTP) runs them through its own transport, from `runOperatorConformance`, and must return
 * the same result, or the same refusal, for the same input. Each surface's `continueRun` is the
 * conformance one, which only claims the run, so nothing executes.
 */
import { describe, expect, test } from 'bun:test';
import { executionClaim } from '@archon/workflows/store';
import { startRunLiveOwner } from '../services/run-live-owner';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import { RunActionForbiddenError } from './run-authorization';
import type { RunResumeRefusal } from './run-operations';

/** The resume operation's fixtures, over the install `host` opens. */
export function runResumeConformance(host: ConformanceHost): void {
  describe('run resume', () => {
    const { call } = host;

    let items = 0;
    /** A fresh item key in the conformance project. */
    const newItem = (): string => {
      items += 1;
      return `resume-${String(items)}`;
    };

    let checkouts = 0;
    /**
     * A running run with a checkout of its own, on `item` when given; no process owns it. The
     * checkout is a path only: nothing here reads it.
     */
    async function runningRun(workflow: string, item?: string): Promise<string> {
      checkouts += 1;
      const { id } = await host.store.createWorkflowRun({
        workflow_name: workflow,
        user_message: '',
        codebase_id: host.codebaseId,
        working_path: `${host.home}/checkout-${String(checkouts)}`,
        ...(item === undefined ? {} : { item_key: item }),
      });
      await host.store.claimPendingWorkflowRun(id);
      return id;
    }

    async function failedRun(workflow: string, item?: string): Promise<string> {
      const runId = await runningRun(workflow, item);
      await host.store.failWorkflowRun(runId, 'failed');
      return runId;
    }

    /** A run an operator paused, through the request and pause the engine writes. */
    async function operatorPausedRun(workflow: string): Promise<string> {
      const runId = await runningRun(workflow);
      await host.store.requestOperatorPause(runId, {
        at: '2026-01-01T00:00:00.000Z',
        via: 'cli',
        by: null,
        byProof: null,
        fromRun: null,
      });
      const run = await host.store.getWorkflowRun(runId);
      await host.store.pauseWorkflowRunForOperator(runId, executionClaim(run?.metadata ?? {}));
      return runId;
    }

    /** A run paused at an attention wait no one has answered. */
    async function awaitingRun(workflow: string, item?: string): Promise<string> {
      const runId = await runningRun(workflow, item);
      await host.store.pauseWorkflowRunForWait(
        runId,
        {
          owner: 'node',
          nodeId: 'ask',
          kind: 'attention',
          waitingSince: '2026-01-01T00:00:00.000Z',
          message: 'Which base?',
          pauseId: 'ask-1',
          form: 'select',
          options: [{ id: 'use-main' }, { id: 'use-dev' }],
        },
        { kind: 'started', stepName: 'ask' }
      );
      return runId;
    }

    async function statusOf(runId: string): Promise<string | undefined> {
      return (await host.store.getWorkflowRun(runId))?.status;
    }

    const resumed = (runId: string, workflowName: string, from: string) => ({
      runId,
      workflowName,
      from,
    });

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (code: RunResumeRefusal['code'], fields: object = {}): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String), ...fields } as RunResumeRefusal,
    });

    test('a failed run is resumed by its id and is running again', async () => {
      const runId = await failedRun('build');
      expect(await call('runResume', { run: runId })).toEqual({
        ok: true,
        result: { runs: [resumed(runId, 'build', 'failed')] },
      });
      expect(await statusOf(runId)).toBe('running');
    });

    test('a run an operator paused is resumed by its id', async () => {
      const runId = await operatorPausedRun('build');
      expect(await statusOf(runId)).toBe('paused');
      expect(await call('runResume', { run: runId })).toEqual({
        ok: true,
        result: { runs: [resumed(runId, 'build', 'paused')] },
      });
      expect(await statusOf(runId)).toBe('running');
    });

    test("an item's one failed run is resumed, and several are refused them listed until all is asked", async () => {
      const item = newItem();
      const first = await failedRun('plan', item);
      expect(await call('runResume', { project: 'conformance', item })).toEqual({
        ok: true,
        result: { runs: [resumed(first, 'plan', 'failed')] },
      });
      const other = newItem();
      const plan = await failedRun('plan', other);
      const build = await failedRun('build', other);
      expect(await call('runResume', { project: 'conformance', item: other })).toEqual(
        refused('several_runs', { runs: expect.any(Array) })
      );
      expect(await call('runResume', { project: 'conformance', item: other, all: true })).toEqual({
        ok: true,
        result: { runs: [resumed(plan, 'plan', 'failed'), resumed(build, 'build', 'failed')] },
      });
      // Nothing on it is failed or paused now.
      expect(await call('runResume', { project: 'conformance', item: other })).toEqual(
        refused('no_run', { runs: expect.any(Array) })
      );
    });

    test('all with one run refused and another resumed is refused some_refused, saying which', async () => {
      const item = newItem();
      const waiting = await awaitingRun('build', item);
      const failed = await failedRun('plan', item);
      expect(await call('runResume', { project: 'conformance', item, all: true })).toEqual(
        refused('some_refused', {
          resumed: [resumed(failed, 'plan', 'failed')],
          refused: [
            {
              runId: waiting,
              refusal: { code: 'awaiting_answer', message: expect.any(String), final: true },
            },
          ],
        })
      );
      expect(await statusOf(waiting)).toBe('paused');
      expect(await statusOf(failed)).toBe('running');
    });

    test('a cancelled run is refused not_resumable as final, naming its restart', async () => {
      const runId = await runningRun('build');
      await host.store.cancelWorkflowRun(runId);
      const outcome = await call('runResume', { run: runId });
      expect(outcome).toEqual(
        refused('not_resumable', { final: true, restartCommand: expect.any(String) })
      );
      const refusal = outcome.ok ? undefined : (outcome.refusal as RunResumeRefusal);
      if (refusal?.code !== 'not_resumable') throw new Error('expected not_resumable');
      expect(refusal.message).toContain(String(refusal.restartCommand));
    });

    test('a run paused at an unanswered attention wait is refused awaiting_answer', async () => {
      const runId = await awaitingRun('build');
      expect(await call('runResume', { run: runId })).toEqual(
        refused('awaiting_answer', { final: true })
      );
      expect(await statusOf(runId)).toBe('paused');
    });

    test('a paused run whose stored workflow source is gone is failed and refused source_unavailable', async () => {
      const runId = await operatorPausedRun('build');
      // Nothing is published at this record: its store entry and its link are both gone.
      const run = await host.store.getWorkflowRun(runId);
      await host.store.updateWorkflowRun(runId, {
        metadata: {
          ...run?.metadata,
          workflow_source: {
            version: 1,
            root: `${host.home}/workflow-source/runs/${runId}`,
            origin: `${host.home}/authoring`,
            captured_at: '2026-01-01T00:00:00.000Z',
            digest: 'digest',
            store_key: 'a'.repeat(64),
            file_count: 0,
            byte_count: 0,
          },
        },
      });
      expect(await call('runResume', { run: runId })).toEqual(
        refused('source_unavailable', { final: true, restartCommand: expect.any(String) })
      );
      expect(await statusOf(runId)).toBe('failed');
    });

    test('a run that failed with stop reason source_unavailable is refused from its record', async () => {
      const runId = await runningRun('build');
      await host.store.failWorkflowRun(runId, 'source gone', { exitReason: 'source_unavailable' });
      expect(await call('runResume', { run: runId })).toEqual(
        refused('source_unavailable', { final: true, restartCommand: expect.any(String) })
      );
      expect(await statusOf(runId)).toBe('failed');
    });

    test('a running run whose owner answers is refused live_owner, which clears once it no longer holds the run', async () => {
      const runId = await runningRun('build');
      const owner = await startRunLiveOwner(runId);
      try {
        expect(await call('runResume', { run: runId })).toEqual(
          refused('live_owner', { final: false })
        );
      } finally {
        await owner.close();
      }
      expect(await statusOf(runId)).toBe('running');
    });

    test('a failed run whose item another run of its workflow holds is refused item_held, naming it', async () => {
      const item = newItem();
      const failed = await failedRun('build', item);
      const holder = await runningRun('build', item);
      expect(await call('runResume', { run: failed })).toEqual(
        refused('item_held', { final: false, holderRunId: holder })
      );
      expect(await statusOf(failed)).toBe('failed');
    });

    test('of two resumers of one run only one wins the claim; the other is refused already_continuing', async () => {
      const runId = await failedRun('build');
      const operations = host.deps.operations;
      const resume = operations.resumeWorkflow;
      // Another resumer claims the run between this one's admission and its claim.
      operations.resumeWorkflow = async (id, actor) => {
        const checked = await resume(id, actor);
        await host.store.resumeWorkflowRun(id);
        return checked;
      };
      try {
        expect(await call('runResume', { run: runId })).toEqual(
          refused('already_continuing', { final: false })
        );
      } finally {
        operations.resumeWorkflow = resume;
      }
      expect(await statusOf(runId)).toBe('running');
    });

    test('a caller the run refuses is refused not_permitted, and the run is unchanged', async () => {
      const runId = await failedRun('build');
      const operations = host.deps.operations;
      const resume = operations.resumeWorkflow;
      operations.resumeWorkflow = async () => {
        throw new RunActionForbiddenError('resume', 'someone-else');
      };
      try {
        expect(await call('runResume', { run: runId })).toEqual(refused('not_permitted'));
      } finally {
        operations.resumeWorkflow = resume;
      }
      expect(await statusOf(runId)).toBe('failed');
    });

    test('the steps to do again and the reason reach the run with who asked', async () => {
      const runId = await failedRun('build');
      const operations = host.deps.operations;
      const resume = operations.resumeWorkflow;
      const received: unknown[] = [];
      operations.resumeWorkflow = async (id, actor, rerun) => {
        received.push(rerun);
        return resume(id, actor, rerun);
      };
      try {
        const rerun = ['checks', 'lint'];
        const outcome = await call('runResume', { run: runId, rerun, reason: 'CI was flaky' });
        expect(outcome).toMatchObject({ ok: true });
      } finally {
        operations.resumeWorkflow = resume;
      }
      expect(received).toEqual([
        {
          steps: ['checks', 'lint'],
          reason: 'CI was flaky',
          requested: expect.objectContaining({ at: expect.any(String), via: expect.any(String) }),
        },
      ]);
    });

    test('rerun with all, and a reason without rerun, are refused', async () => {
      const item = newItem();
      const runId = await failedRun('build', item);
      const all = { project: 'conformance', item, all: true };
      expect(await call('runResume', { ...all, rerun: ['checks'] })).toEqual(
        refused('input_invalid')
      );
      expect(await call('runResume', { run: runId, reason: 'why' })).toEqual(
        refused('input_invalid')
      );
      expect(await statusOf(runId)).toBe('failed');
    });

    test('a run that waits for an answer resumes when steps are to be done again', async () => {
      const runId = await awaitingRun('build');
      expect(await call('runResume', { run: runId, rerun: ['checks'] })).toEqual({
        ok: true,
        result: { runs: [resumed(runId, 'build', 'paused')] },
      });
    });

    test('a target that names nothing, or an input that is no target, is refused', async () => {
      expect(await call('runResume', { run: 'no-such-run' })).toEqual(refused('unknown_run'));
      expect(await call('runResume', { project: 'conformance', item: 'no-such-item' })).toEqual(
        refused('unknown_item')
      );
      expect(await call('runResume', { run: 'x', item: 'y' })).toEqual(refused('input_invalid'));
    });
  });
}
