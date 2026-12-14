/**
 * The run operations' conformance fixtures: every surface (core called directly, the CLI,
 * HTTP) runs them through its own transport, from `runOperatorConformance`, and must return
 * the same result, or the same refusal, for the same input.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { hostname } from 'node:os';
import { operatorPause } from '@archon/workflows/schemas/operator-pause';
import {
  CONTAINER_ISOLATION_MARKER,
  EXECUTION_OWNER_METADATA_KEY,
} from '@archon/workflows/schemas/run-metadata';
import { executionClaim } from '@archon/workflows/store';
import { type RunLiveOwner, startRunLiveOwner } from '../services/run-live-owner';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import { invokeOperation } from './operation';
import { operatorOperations } from './operator-operations';
import { RunActionForbiddenError } from './run-authorization';
import type {
  RunAbandonRefusal,
  RunCancelRefusal,
  RunPauseRefusal,
  RunResumeRefusal,
} from './run-operations';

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
      code: RunCancelRefusal['code'] | RunAbandonRefusal['code'] | RunPauseRefusal['code'],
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

    describe('pause', () => {
      /** Live owners a test started; each test closes its own. */
      let owners: RunLiveOwner[] = [];
      afterEach(async () => {
        await Promise.all(owners.map(owner => owner.close()));
        owners = [];
      });

      /** A running run whose live owner answers on this host. */
      async function ownedRun(workflow: string, item?: string): Promise<string> {
        const runId = await ownerlessRun(workflow, item);
        owners.push(await startRunLiveOwner(runId));
        return runId;
      }

      /** The operator pause the stored run is in, or null. */
      async function pauseOf(runId: string) {
        const run = await host.store.getWorkflowRun(runId);
        return run === null ? null : operatorPause(run);
      }

      const requested = (runId: string, workflowName: string, alreadyRequested = false) => ({
        runId,
        workflowName,
        requestedAt: expect.any(String),
        alreadyRequested,
      });

      test('a running run whose owner answers has its pause requested, and a second request says it already was', async () => {
        const runId = await ownedRun('build');
        const first = await call('run_pause', { run: runId });
        expect(first).toEqual({ ok: true, result: { runs: [requested(runId, 'build')] } });
        // Only the request is recorded; the executor moves the run to `paused` itself.
        expect(await statusOf(runId)).toBe('running');
        expect((await pauseOf(runId))?.state).toBe('requested');
        const second = await call('run_pause', { run: runId });
        expect(second).toEqual({ ok: true, result: { runs: [requested(runId, 'build', true)] } });
        const at = (outcome: SurfaceOutcome) =>
          outcome.ok
            ? (outcome.result as { runs: { requestedAt: string }[] }).runs[0].requestedAt
            : '';
        expect(at(second)).toBe(at(first));
      });

      test("an item's one running run has its pause requested, the project named by name or by id", async () => {
        const byName = newItem();
        const first = await ownedRun('build', byName);
        expect(await call('run_pause', { project: 'conformance', item: byName })).toEqual({
          ok: true,
          result: { runs: [requested(first, 'build')] },
        });
        const byId = newItem();
        const second = await ownedRun('build', byId);
        expect(await call('run_pause', { project: host.codebaseId, item: byId })).toEqual({
          ok: true,
          result: { runs: [requested(second, 'build')] },
        });
      });

      test('an item with several running runs is refused them listed, and all pauses each in start order', async () => {
        const item = newItem();
        const first = await ownedRun('plan', item);
        const second = await ownedRun('build', item);
        expect(await call('run_pause', { project: 'conformance', item })).toEqual(
          refused('several_runs', { runs: listed(first, second) })
        );
        expect(await call('run_pause', { project: 'conformance', item, all: true })).toEqual({
          ok: true,
          result: { runs: [requested(first, 'plan'), requested(second, 'build')] },
        });
      });

      test('an item with no running run is refused no_run, its runs listed', async () => {
        const item = newItem();
        const pending = await pendingRun('build', item);
        expect(await call('run_pause', { project: 'conformance', item })).toEqual(
          refused('no_run', { runs: listed(pending) })
        );
      });

      test('a pending or completed run is refused not_running, and is unchanged', async () => {
        const pending = await pendingRun('build');
        expect(await call('run_pause', { run: pending })).toEqual(refused('not_running'));
        const completed = await ownerlessRun('build');
        await host.store.completeWorkflowRun(completed, { duration_ms: 1 });
        expect(await call('run_pause', { run: completed })).toEqual(refused('not_running'));
        expect(await statusOf(pending)).toBe('pending');
        expect(await statusOf(completed)).toBe('completed');
      });

      test('a sub-run is refused sub_run, naming its root', async () => {
        const root = await ownedRun('build');
        const child = await host.store.createWorkflowRun({
          workflow_name: 'child',
          user_message: '',
          codebase_id: host.codebaseId,
          parent_run_id: root,
        });
        await host.store.claimPendingWorkflowRun(child.id);
        const outcome = await call('run_pause', { run: child.id });
        expect(outcome).toEqual(refused('sub_run'));
        expect(!outcome.ok && outcome.refusal.message).toContain(root);
        expect(await pauseOf(child.id)).toBeNull();
      });

      test('a running run no owner answers for is refused no_owner_answered, and is unchanged', async () => {
        const runId = await ownerlessRun('build');
        expect(await call('run_pause', { run: runId })).toEqual(refused('no_owner_answered'));
        expect(await pauseOf(runId)).toBeNull();
        expect(await statusOf(runId)).toBe('running');
      });

      test('a running run whose recorded owner is on another host is refused owner_unreachable, and is unchanged', async () => {
        const runId = await ownerlessRun('build');
        await host.store.updateWorkflowRun(runId, {
          metadata: { [EXECUTION_OWNER_METADATA_KEY]: { host: `${hostname()}-elsewhere`, pid: 1 } },
        });
        expect(await call('run_pause', { run: runId })).toEqual(refused('owner_unreachable'));
        expect(await pauseOf(runId)).toBeNull();
      });

      test('all with one run refused and a later one paused is refused some_refused, saying which', async () => {
        const item = newItem();
        // The refused run starts first, so a pause that stopped at a refusal would miss the other.
        const ownerless = await ownerlessRun('build', item);
        const owned = await ownedRun('plan', item);
        expect(await call('run_pause', { project: 'conformance', item, all: true })).toEqual(
          refused('some_refused', {
            requested: [requested(owned, 'plan')],
            refused: [
              {
                runId: ownerless,
                refusal: { code: 'no_owner_answered', message: expect.any(String) },
              },
            ],
          })
        );
        expect((await pauseOf(owned))?.state).toBe('requested');
        expect(await pauseOf(ownerless)).toBeNull();
      });

      test("a user who neither started the run nor is an admin is refused by the engine's own check", async () => {
        const { getDatabase } = await import('../db/connection');
        await getDatabase().query(
          "INSERT INTO remote_agent_users (id, role) VALUES ('pause-starter', 'member')"
        );
        const { id: runId } = await host.store.createWorkflowRun({
          workflow_name: 'build',
          user_message: '',
          codebase_id: host.codebaseId,
          origin: { userId: 'pause-starter' },
        });
        await host.store.claimPendingWorkflowRun(runId);
        owners.push(await startRunLiveOwner(runId));
        const pauseAs = (userId: string) =>
          invokeOperation(
            operatorOperations.run_pause,
            host.deps,
            { run: runId },
            { kind: 'user', userId },
            'conformance'
          );
        expect(await pauseAs('member-b')).toMatchObject({
          ok: false,
          refusal: {
            code: 'not_permitted',
            message: expect.stringContaining('Only the user who started this run'),
          },
        });
        expect(await pauseOf(runId)).toBeNull();
        expect(await pauseAs('pause-starter')).toMatchObject({ ok: true });
      });

      test('a target that names nothing, or is neither one run nor one item, is refused for it', async () => {
        expect(await call('run_pause', { run: 'no-such-run' })).toEqual(refused('unknown_run'));
        expect(await call('run_pause', { project: 'no such project', item: 'x' })).toEqual(
          refused('unknown_project')
        );
        expect(await call('run_pause', { project: 'conformance', item: 'no-such-item' })).toEqual(
          refused('unknown_item')
        );
        expect(await call('run_pause', { run: 'x', item: 'y' })).toEqual(refused('input_invalid'));
      });
    });
  });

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
      expect(await call('run_resume', { run: runId })).toEqual({
        ok: true,
        result: { runs: [resumed(runId, 'build', 'failed')] },
      });
      expect(await statusOf(runId)).toBe('running');
    });

    test('a run an operator paused is resumed by its id', async () => {
      const runId = await operatorPausedRun('build');
      expect(await statusOf(runId)).toBe('paused');
      expect(await call('run_resume', { run: runId })).toEqual({
        ok: true,
        result: { runs: [resumed(runId, 'build', 'paused')] },
      });
      expect(await statusOf(runId)).toBe('running');
    });

    test("an item's one failed run is resumed, and several are refused them listed until all is asked", async () => {
      const item = newItem();
      const first = await failedRun('plan', item);
      expect(await call('run_resume', { project: 'conformance', item })).toEqual({
        ok: true,
        result: { runs: [resumed(first, 'plan', 'failed')] },
      });
      const other = newItem();
      const plan = await failedRun('plan', other);
      const build = await failedRun('build', other);
      expect(await call('run_resume', { project: 'conformance', item: other })).toEqual(
        refused('several_runs', { runs: expect.any(Array) })
      );
      expect(await call('run_resume', { project: 'conformance', item: other, all: true })).toEqual({
        ok: true,
        result: { runs: [resumed(plan, 'plan', 'failed'), resumed(build, 'build', 'failed')] },
      });
      // Nothing on it is failed or paused now.
      expect(await call('run_resume', { project: 'conformance', item: other })).toEqual(
        refused('no_run', { runs: expect.any(Array) })
      );
    });

    test('all with one run refused and another resumed is refused some_refused, saying which', async () => {
      const item = newItem();
      const waiting = await awaitingRun('build', item);
      const failed = await failedRun('plan', item);
      expect(await call('run_resume', { project: 'conformance', item, all: true })).toEqual(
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
      const outcome = await call('run_resume', { run: runId });
      expect(outcome).toEqual(
        refused('not_resumable', { final: true, restartCommand: expect.any(String) })
      );
      const refusal = outcome.ok ? undefined : (outcome.refusal as RunResumeRefusal);
      if (refusal?.code !== 'not_resumable') throw new Error('expected not_resumable');
      expect(refusal.message).toContain(String(refusal.restartCommand));
    });

    test('a run paused at an unanswered attention wait is refused awaiting_answer', async () => {
      const runId = await awaitingRun('build');
      expect(await call('run_resume', { run: runId })).toEqual(
        refused('awaiting_answer', { final: true })
      );
      expect(await statusOf(runId)).toBe('paused');
    });

    test('a running run whose owner answers is refused live_owner, which clears once it exits', async () => {
      const runId = await runningRun('build');
      const owner = await startRunLiveOwner(runId);
      try {
        expect(await call('run_resume', { run: runId })).toEqual(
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
      expect(await call('run_resume', { run: failed })).toEqual(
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
        expect(await call('run_resume', { run: runId })).toEqual(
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
        expect(await call('run_resume', { run: runId })).toEqual(refused('not_permitted'));
      } finally {
        operations.resumeWorkflow = resume;
      }
      expect(await statusOf(runId)).toBe('failed');
    });

    test('a target that names nothing, or an input that is no target, is refused', async () => {
      expect(await call('run_resume', { run: 'no-such-run' })).toEqual(refused('unknown_run'));
      expect(await call('run_resume', { project: 'conformance', item: 'no-such-item' })).toEqual(
        refused('unknown_item')
      );
      expect(await call('run_resume', { run: 'x', item: 'y' })).toEqual(refused('input_invalid'));
    });
  });
}
