/**
 * The run operations' conformance fixtures: every surface (core called directly, the CLI,
 * HTTP) runs them through its own transport, from `runOperatorConformance`, and must return
 * the same result, or the same refusal, for the same input.
 */
import { describe, expect, test } from 'bun:test';
import { CONTAINER_ISOLATION_MARKER } from '@archon/workflows/schemas/run-metadata';
import { startRunLiveOwner } from '../services/run-live-owner';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import { invokeOperation } from './operation';
import { operatorOperations } from './operator-operations';
import { RunActionForbiddenError } from './run-authorization';
import type { RunAbandonRefusal, RunCancelRefusal } from './run-operations';

/** The run operations' fixtures, over the install `host` opens. */
export function runOperationsConformance(host: ConformanceHost): void {
  describe('run operations', () => {
    const { call } = host;

    let items = 0;
    /** A fresh item key in the conformance project. */
    const newItem = (): string => {
      items += 1;
      return `run-op-${String(items)}`;
    };

    /** A pending run of `workflow`, on `item` when given. */
    async function pendingRun(workflow: string, item?: string): Promise<string> {
      const run = await host.store.createWorkflowRun({
        workflow_name: workflow,
        user_message: '',
        codebase_id: host.codebaseId,
        ...(item === undefined ? {} : { item_key: item }),
      });
      return run.id;
    }

    /** A running run no process owns. */
    async function ownerlessRun(workflow: string, item?: string): Promise<string> {
      const runId = await pendingRun(workflow, item);
      await host.store.claimPendingWorkflowRun(runId);
      return runId;
    }

    async function statusOf(runId: string): Promise<string | undefined> {
      return (await host.store.getWorkflowRun(runId))?.status;
    }

    const pendingCancelled = (runId: string, workflowName: string) => ({
      runId,
      workflowName,
      stop: 'pending',
      cleanupWarnings: [],
    });

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (
      code: RunCancelRefusal['code'] | RunAbandonRefusal['code'],
      fields: object = {}
    ): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String), ...fields } as RunCancelRefusal,
    });

    const listed = (...ids: string[]) =>
      ids.map(id => expect.objectContaining({ id, status: expect.any(String) }));

    test('a pending run is cancelled by its id before it starts', async () => {
      const runId = await pendingRun('build');
      expect(await call('run_cancel', { run: runId })).toEqual({
        ok: true,
        result: { runs: [pendingCancelled(runId, 'build')] },
      });
      expect(await statusOf(runId)).toBe('cancelled');
      // It no longer is pending or running.
      expect(await call('run_cancel', { run: runId })).toEqual(refused('not_running'));
    });

    test("an item's one pending run is cancelled, the project named by name or by id", async () => {
      const byName = newItem();
      const first = await pendingRun('build', byName);
      expect(await call('run_cancel', { project: 'conformance', item: byName })).toEqual({
        ok: true,
        result: { runs: [pendingCancelled(first, 'build')] },
      });
      const byId = newItem();
      const second = await pendingRun('build', byId);
      expect(await call('run_cancel', { project: host.codebaseId, item: byId })).toEqual({
        ok: true,
        result: { runs: [pendingCancelled(second, 'build')] },
      });
    });

    test('an item with several pending runs is refused them listed, and all cancels each in start order', async () => {
      const item = newItem();
      const first = await pendingRun('plan', item);
      const second = await pendingRun('build', item);
      expect(await call('run_cancel', { project: 'conformance', item })).toEqual(
        refused('several_runs', { runs: listed(first, second) })
      );
      expect(await call('run_cancel', { project: 'conformance', item, all: true })).toEqual({
        ok: true,
        result: { runs: [pendingCancelled(first, 'plan'), pendingCancelled(second, 'build')] },
      });
      // Now nothing on it is pending or running; its runs are listed to choose from.
      expect(await call('run_cancel', { project: 'conformance', item })).toEqual(
        refused('no_run', { runs: listed(first, second) })
      );
    });

    test('a running run no owner answers for is refused, and the refusal names abandon', async () => {
      const runId = await ownerlessRun('build');
      const outcome = await call('run_cancel', { run: runId });
      expect(outcome).toEqual(refused('no_owner_answered'));
      expect(!outcome.ok && outcome.refusal.message).toContain(`abandon --run ${runId}`);
      expect(await statusOf(runId)).toBe('running');
    });

    test('a running container run whose container is not tracked is refused not_stopped', async () => {
      const runId = await ownerlessRun('build');
      await host.store.updateWorkflowRun(runId, {
        metadata: { [CONTAINER_ISOLATION_MARKER.key]: CONTAINER_ISOLATION_MARKER.value },
      });
      expect(await call('run_cancel', { run: runId })).toEqual(refused('not_stopped'));
      expect(await statusOf(runId)).toBe('running');
    });

    test('a pending run a live process is starting is refused starting', async () => {
      const runId = await pendingRun('build');
      const owner = await startRunLiveOwner(runId);
      try {
        expect(await call('run_cancel', { run: runId })).toEqual(refused('starting'));
      } finally {
        await owner.close();
      }
      expect(await statusOf(runId)).toBe('pending');
    });

    test('a completed run is refused not_running', async () => {
      const runId = await ownerlessRun('build');
      await host.store.completeWorkflowRun(runId, { duration_ms: 1 });
      expect(await call('run_cancel', { run: runId })).toEqual(refused('not_running'));
    });

    test('a target that names nothing is refused for what it names', async () => {
      expect(await call('run_cancel', { run: 'no-such-run' })).toEqual(refused('unknown_run'));
      expect(await call('run_cancel', { project: 'no such project', item: 'x' })).toEqual(
        refused('unknown_project')
      );
      expect(await call('run_cancel', { project: 'conformance', item: 'no-such-item' })).toEqual(
        refused('unknown_item')
      );
    });

    test('all with one run refused and a later one cancelled is refused some_refused, saying which', async () => {
      const item = newItem();
      // The refused run starts first, so a cancel that stopped at a refusal would miss the other.
      const running = await ownerlessRun('build', item);
      const pending = await pendingRun('plan', item);
      expect(await call('run_cancel', { project: 'conformance', item, all: true })).toEqual(
        refused('some_refused', {
          cancelled: [pendingCancelled(pending, 'plan')],
          refused: [
            {
              runId: running,
              refusal: { code: 'no_owner_answered', message: expect.any(String) },
            },
          ],
        })
      );
      expect(await statusOf(pending)).toBe('cancelled');
      expect(await statusOf(running)).toBe('running');
    });

    test('a project name two codebases share is refused with their ids', async () => {
      // Registration refuses a second codebase of the same name; an install from before it can
      // still hold two, so the rows go in directly.
      const { getDatabase } = await import('../db/connection');
      const twins = [`twin-a-${String(items)}`, `twin-b-${String(items)}`];
      for (const id of twins)
        await getDatabase().query(
          "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'twin', $2)",
          [id, `${host.home}/${id}`]
        );
      expect(await call('run_cancel', { project: 'twin', item: 'x' })).toEqual(
        refused('project_ambiguous', { candidates: expect.arrayContaining(twins) })
      );
    });

    test('an item one of whose runs does not read is refused, naming that run', async () => {
      const item = newItem();
      const live = await pendingRun('build', item);
      const lost = await pendingRun('plan', item);
      const { getDatabase } = await import('../db/connection');
      await getDatabase().query(
        "UPDATE remote_agent_workflow_runs SET metadata = '{bad' WHERE id = $1",
        [lost]
      );
      expect(await call('run_cancel', { project: 'conformance', item })).toEqual(
        refused('item_unreadable', { runIds: [lost] })
      );
      expect(await statusOf(live)).toBe('pending');
    });

    test("a user who neither started the run nor is an admin is refused by the engine's own check", async () => {
      const { getDatabase } = await import('../db/connection');
      await getDatabase().query(
        "INSERT INTO remote_agent_users (id, role) VALUES ('starter-a', 'member')"
      );
      const { id: runId } = await host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: host.codebaseId,
        origin: { userId: 'starter-a' },
      });
      // The surfaces' callers are the operator, so the caller goes in at the entry every surface
      // shares, and the real `cancelWorkflow` decides.
      const cancelAs = (userId: string) =>
        invokeOperation(
          operatorOperations.run_cancel,
          host.deps,
          { run: runId },
          { kind: 'user', userId },
          'conformance'
        );
      expect(await cancelAs('member-b')).toMatchObject({
        ok: false,
        refusal: {
          code: 'not_permitted',
          message: expect.stringContaining('Only the user who started this run'),
        },
      });
      expect(await statusOf(runId)).toBe('pending');
      expect(await cancelAs('starter-a')).toMatchObject({ ok: true });
    });

    test('a caller the run refuses is refused not_permitted, and the run is unchanged', async () => {
      const runId = await pendingRun('build');
      const operations = host.deps.operations;
      const cancel = operations.cancelWorkflow;
      // Every surface's caller is the operator; this run's rule refuses whoever asks.
      operations.cancelWorkflow = async () => {
        throw new RunActionForbiddenError('cancel', 'someone-else');
      };
      try {
        expect(await call('run_cancel', { run: runId })).toEqual(refused('not_permitted'));
      } finally {
        operations.cancelWorkflow = cancel;
      }
      expect(await statusOf(runId)).toBe('pending');
    });

    test('an input that is neither one run nor one item is refused input_invalid', async () => {
      expect(await call('run_cancel', { run: 'x', item: 'y' })).toEqual(refused('input_invalid'));
      expect(await call('run_cancel', { project: 'conformance', item: 'y', all: false })).toEqual(
        refused('input_invalid')
      );
    });

    /** A run abandon recorded `cancelled` when no owner answered for it. */
    const abandonedNoOwner = (runId: string, workflowName: string, owner: object = {}) => ({
      runId,
      workflowName,
      cancelled: true,
      owner: expect.objectContaining({ outcome: 'no_owner_answered', ...owner }),
      releasedWorktrees: [],
      cleanupWarnings: [],
      restartCommand: expect.stringContaining(runId),
    });

    test('abandon records a running run with no owner cancelled, with the owner it recorded', async () => {
      const runId = await ownerlessRun('build');
      await host.store.updateWorkflowRun(runId, {
        metadata: { execution_owner: { host: 'build-box', pid: 4242 } },
      });
      expect(await call('run_abandon', { run: runId })).toEqual({
        ok: true,
        result: {
          runs: [
            abandonedNoOwner(runId, 'build', {
              detail: expect.any(String),
              thisHost: expect.any(String),
              recordedOwner: { host: 'build-box', pid: 4242 },
            }),
          ],
        },
      });
      expect(await statusOf(runId)).toBe('cancelled');
      // A cancelled run with no worktree to release is not abandoned again.
      expect(await call('run_abandon', { run: runId })).toEqual(refused('not_running'));
    });

    test('abandon takes a pending run, and a failed run, by its id', async () => {
      const pending = await pendingRun('build');
      expect(await call('run_abandon', { run: pending })).toEqual({
        ok: true,
        result: { runs: [abandonedNoOwner(pending, 'build')] },
      });
      const failed = await ownerlessRun('build');
      await host.store.failWorkflowRun(failed, 'failed');
      expect(await call('run_abandon', { run: failed })).toEqual({
        ok: true,
        result: { runs: [abandonedNoOwner(failed, 'build')] },
      });
      expect([await statusOf(pending), await statusOf(failed)]).toEqual(['cancelled', 'cancelled']);
    });

    test("abandon takes an item's one live run, the project named by name or by id, and not its failed run", async () => {
      const byName = newItem();
      const failed = await ownerlessRun('plan', byName);
      await host.store.failWorkflowRun(failed, 'failed');
      const live = await ownerlessRun('build', byName);
      expect(await call('run_abandon', { project: 'conformance', item: byName })).toEqual({
        ok: true,
        result: { runs: [abandonedNoOwner(live, 'build')] },
      });
      expect(await statusOf(failed)).toBe('failed');
      // Only its failed and cancelled runs remain: nothing live to abandon by item.
      expect(await call('run_abandon', { project: 'conformance', item: byName })).toEqual(
        refused('no_run', { runs: listed(failed, live) })
      );
      const byId = newItem();
      const second = await pendingRun('build', byId);
      expect(await call('run_abandon', { project: host.codebaseId, item: byId })).toEqual({
        ok: true,
        result: { runs: [abandonedNoOwner(second, 'build')] },
      });
    });

    test('abandon refuses an item with several live runs listed, and all abandons each in start order', async () => {
      const item = newItem();
      const first = await pendingRun('plan', item);
      const second = await ownerlessRun('build', item);
      expect(await call('run_abandon', { project: 'conformance', item })).toEqual(
        refused('several_runs', { runs: listed(first, second) })
      );
      expect(await call('run_abandon', { project: 'conformance', item, all: true })).toEqual({
        ok: true,
        result: {
          runs: [abandonedNoOwner(first, 'plan'), abandonedNoOwner(second, 'build')],
        },
      });
    });

    test('abandon refuses a completed run not_running', async () => {
      const runId = await ownerlessRun('build');
      await host.store.completeWorkflowRun(runId, { duration_ms: 1 });
      expect(await call('run_abandon', { run: runId })).toEqual(refused('not_running'));
      expect(await statusOf(runId)).toBe('completed');
    });

    test('abandon refuses a run whose live owner it cannot stop not_stopped, and the run is unchanged', async () => {
      const runId = await ownerlessRun('build');
      // An owner that is not detached (a foreground run) answers but cannot be stopped from here.
      const owner = await startRunLiveOwner(runId);
      try {
        expect(await call('run_abandon', { run: runId })).toEqual(refused('not_stopped'));
      } finally {
        await owner.close();
      }
      expect(await statusOf(runId)).toBe('running');
    });

    test('abandon refuses a target that names nothing for what it names', async () => {
      expect(await call('run_abandon', { run: 'no-such-run' })).toEqual(refused('unknown_run'));
      expect(await call('run_abandon', { project: 'no such project', item: 'x' })).toEqual(
        refused('unknown_project')
      );
      expect(await call('run_abandon', { project: 'conformance', item: 'no-such-item' })).toEqual(
        refused('unknown_item')
      );
    });

    test('abandon with all, one run refused and a later one abandoned, is refused some_refused', async () => {
      const item = newItem();
      const held = await ownerlessRun('build', item);
      const pending = await pendingRun('plan', item);
      const owner = await startRunLiveOwner(held);
      try {
        expect(await call('run_abandon', { project: 'conformance', item, all: true })).toEqual(
          refused('some_refused', {
            abandoned: [abandonedNoOwner(pending, 'plan')],
            refused: [
              { runId: held, refusal: { code: 'not_stopped', message: expect.any(String) } },
            ],
          })
        );
      } finally {
        await owner.close();
      }
      expect(await statusOf(pending)).toBe('cancelled');
      expect(await statusOf(held)).toBe('running');
    });

    test("abandon by a user who neither started the run nor is an admin is refused by the engine's own check", async () => {
      const { getDatabase } = await import('../db/connection');
      await getDatabase().query(
        "INSERT INTO remote_agent_users (id, role) VALUES ('starter-c', 'member')"
      );
      const { id: runId } = await host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: host.codebaseId,
        origin: { userId: 'starter-c' },
      });
      const abandonAs = (userId: string) =>
        invokeOperation(
          operatorOperations.run_abandon,
          host.deps,
          { run: runId },
          { kind: 'user', userId },
          'conformance'
        );
      expect(await abandonAs('member-d')).toMatchObject({
        ok: false,
        refusal: { code: 'not_permitted' },
      });
      expect(await statusOf(runId)).toBe('pending');
      expect(await abandonAs('starter-c')).toMatchObject({ ok: true });
      expect(await statusOf(runId)).toBe('cancelled');
    });

    test('abandon refuses an input that is neither one run nor one item input_invalid', async () => {
      expect(await call('run_abandon', { run: 'x', item: 'y' })).toEqual(refused('input_invalid'));
    });
  });
}
