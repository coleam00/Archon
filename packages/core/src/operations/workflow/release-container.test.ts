// @archon-test-isolated
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { IsolationEnvironmentRow } from '@archon/isolation';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/run-status';
import {
  createWorkflowOperations,
  isolationStore,
  makePausedRun,
  mockGetWorkflowRun,
  mockReclaimContainerEnv,
  operationsDeps,
  operator,
} from './test-harness';

const containerMetadata = { isolation: 'container', isolation_env_id: 'env-1' };
const leaked = { teardownFailure: { error: 'daemon down', at: '2026-12-17T00:00:00.000Z' } };

/**
 * A run with `status` and container metadata, and its container environment row with
 * `envStatus` and `envMetadata` (by default, one whose removal failed).
 */
function arrange(
  status: WorkflowRunStatus,
  metadata: Record<string, unknown> = containerMetadata,
  envStatus: IsolationEnvironmentRow['status'] = 'active',
  envMetadata: Record<string, unknown> = leaked
) {
  mockGetWorkflowRun.mockImplementation(async () => makePausedRun({ status, metadata }));
  const getById = mock(
    async (): Promise<IsolationEnvironmentRow> =>
      ({
        id: 'env-1',
        codebase_id: 'cb-1',
        provider: 'container',
        status: envStatus,
        metadata: envMetadata,
      }) as IsolationEnvironmentRow
  );
  return createWorkflowOperations({
    ...operationsDeps,
    hostStore: { isolation: { ...isolationStore, getById } },
  });
}

describe('releaseRunContainer', () => {
  beforeEach(() => {
    mockReclaimContainerEnv.mockReset();
    mockReclaimContainerEnv.mockImplementation(() => Promise.resolve());
  });

  test("an ended run's leaked container is removed through the reclaim abandon uses", async () => {
    const operations = arrange('completed');
    expect(await operations.releaseRunContainer('run-1', operator)).toEqual({ envId: 'env-1' });
    expect(mockReclaimContainerEnv).toHaveBeenCalledWith('env-1', expect.anything());
  });

  test('a container abandon failed to remove is released despite its unresolved write-back', async () => {
    // Abandon already decided to discard the overlay; the recorded failure is that decision.
    const operations = arrange('cancelled', {
      ...containerMetadata,
      pending_writeback: { envId: 'env-1' },
    });
    expect(await operations.releaseRunContainer('run-1', operator)).toEqual({ envId: 'env-1' });
    expect(mockReclaimContainerEnv).toHaveBeenCalledWith('env-1', expect.anything());
  });

  test.each([
    ['not_ended', () => arrange('running')],
    ['not_ended', () => arrange('paused')],
    ['no_container', () => arrange('completed', {})],
    ['no_container', () => arrange('completed', containerMetadata, 'destroyed')],
    [
      // A failed run whose write-back never resolved keeps its overlay: no removal failed.
      'not_leaked',
      () =>
        arrange(
          'failed',
          { ...containerMetadata, pending_writeback: { envId: 'env-1' } },
          'active',
          {}
        ),
    ],
  ] as const)('is refused as %s and removes nothing', async (reason, operations) => {
    await expect(operations().releaseRunContainer('run-1', operator)).rejects.toMatchObject({
      reason,
    });
    expect(mockReclaimContainerEnv).not.toHaveBeenCalled();
  });

  test('a removal that fails again is refused as not_released, naming the error', async () => {
    mockReclaimContainerEnv.mockImplementation(() => Promise.reject(new Error('daemon down')));
    await expect(arrange('failed').releaseRunContainer('run-1', operator)).rejects.toMatchObject({
      reason: 'not_released',
      message: expect.stringContaining('daemon down'),
    });
  });
});
