// @archon-test-isolated
import { describe, expect, mock, test } from 'bun:test';
import { hostname } from 'node:os';
import type { WorkflowRun, WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import {
  PauseRefusedError,
  createWorkflowOperations,
  isolationStore,
  makePausedRun,
  mockRequestDetachedRunStop,
  store,
} from './test-harness';

const requested = {
  requested: { at: '2026-01-01T00:00:00.000Z', via: 'cli', by: null, byProof: null, fromRun: null },
};

interface Owner {
  owned?: boolean;
  answering?: boolean;
  /** The one run whose endpoint answers. */
  answeringAt?: string;
}

function setup(run: WorkflowRun, owner: Owner = {}, children: WorkflowRun[] = []) {
  const write = mock<IWorkflowStore['requestOperatorPause']>(async (_id, requested) => ({
    requested,
    alreadyRequested: false,
  }));
  const operations = createWorkflowOperations({
    getUserRole: async () => undefined,
    store: {
      ...store,
      getWorkflowRun: async () => run,
      getRunAncestry: async () => [],
      findChildRuns: async id => (id === run.id ? children : []),
      requestOperatorPause: write,
    },
    hostStore: { isolation: isolationStore },
    requestDetachedRunStop: mockRequestDetachedRunStop,
    isRunOwnedByThisProcess: () => owner.owned ?? false,
    probeRunOwner: async id =>
      owner.owned || owner.answering || id === owner.answeringAt ? 'answers' : 'absent',
    reclaimRunWorktree: async () => ({ warnings: [] }),
    reclaimContainerEnv: async () => undefined,
  });
  return { operations, write };
}

function running(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return makePausedRun({ status: 'running', metadata: {}, ...overrides });
}

async function refusal(
  run: WorkflowRun,
  owner: Owner = { owned: true },
  children: WorkflowRun[] = []
) {
  const { operations, write } = setup(run, owner, children);
  const error: unknown = await operations
    .pauseWorkflow(run.id, { kind: 'operator' }, 'cli')
    .catch((rejection: unknown) => rejection);
  expect(error).toBeInstanceOf(PauseRefusedError);
  expect(write).not.toHaveBeenCalled();
  return error as InstanceType<typeof PauseRefusedError>;
}

describe('pauseWorkflow', () => {
  test('records who asked on a running run whose owner answers', async () => {
    const run = running();
    const { operations, write } = setup(run, { answering: true });

    const result = await operations.pauseWorkflow(
      run.id,
      { kind: 'operator', declared: 'ops' },
      'cli'
    );

    expect(result.alreadyRequested).toBe(false);
    expect(result.requested).toMatchObject({
      via: 'cli',
      by: { declared: 'ops' },
      byProof: 'declared',
    });
    expect(write).toHaveBeenCalledWith(run.id, result.requested);
  });

  test.each([
    ['paused at a gate', makePausedRun()],
    [
      'already paused by an operator',
      makePausedRun({
        metadata: {
          pause_cause: 'operator',
          operator_pause: { ...requested, pausedAt: '2026-01-01T00:01:00.000Z' },
        },
      }),
    ],
    ...(['pending', 'completed', 'failed', 'cancelled'] satisfies WorkflowRunStatus[]).map(
      status => [status, makePausedRun({ status, metadata: {} })] as const
    ),
  ])('refuses a run %s', async (_label, run) => {
    expect((await refusal(run)).reason).toBe('not_running');
  });

  test('refuses a sub-run', async () => {
    expect((await refusal(running({ parent_run_id: 'root' }))).reason).toBe('sub_run');
  });

  test('refuses a run whose owner does not answer, unchanged', async () => {
    const run = running({
      metadata: { execution_owner: { host: hostname(), pid: 1 } },
    });
    const { reason, message } = await refusal(run, { owned: false });
    expect(reason).toBe('no_owner_answered');
    expect(message).toContain(`archon workflow resume --run ${run.id}`);
    expect(message).toContain(`archon workflow abandon --run ${run.id}`);
  });

  test('offers no resume of a run that was asked to stop and whose owner does not answer', async () => {
    const run = running({
      metadata: {
        execution_owner: { host: hostname(), pid: 1 },
        stop_requested: { at: '2026-01-01T00:00:00.000Z', by: null },
      },
    });
    const { reason, message } = await refusal(run, { owned: false });
    expect(reason).toBe('no_owner_answered');
    expect(message).toContain(`archon workflow abandon --run ${run.id}`);
    expect(message).not.toContain('resume');
  });

  test('refuses a pending request whose owner has since gone', async () => {
    const run = running({
      metadata: { operator_pause: requested, execution_owner: { host: hostname(), pid: 1 } },
    });
    expect((await refusal(run, { owned: false })).reason).toBe('no_owner_answered');
  });

  test('refuses a run whose recorded owner is on another host', async () => {
    const run = running({
      metadata: { execution_owner: { host: `${hostname()}-elsewhere`, pid: 1 } },
    });
    expect((await refusal(run, { owned: false })).reason).toBe('owner_unreachable');
  });

  // Its process was started on a sub-run that finished and then continued the parent, so its
  // one endpoint is the sub-run's (`runExecutor`). That executor honours the request.
  describe('a parent its finished sub-run continued', () => {
    const owner = { host: hostname(), pid: 4242 };
    const run = running({ metadata: { execution_owner: owner } });
    const child = makePausedRun({
      id: 'finished-child',
      parent_run_id: run.id,
      status: 'completed',
      metadata: { execution_owner: owner },
    });

    test('records the request while that process answers', async () => {
      const { operations, write } = setup(run, { answeringAt: child.id }, [child]);
      await operations.pauseWorkflow(run.id, { kind: 'operator' }, 'cli');
      expect(write).toHaveBeenCalled();
    });

    test('refuses once it has gone', async () => {
      expect((await refusal(run, {}, [child])).reason).toBe('no_owner_answered');
    });
  });
});
