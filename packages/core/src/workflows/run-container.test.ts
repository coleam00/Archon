import { describe, expect, mock, test } from 'bun:test';
import type { ContainerBackend } from '@archon/isolation';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowHost } from './host-store';
import {
  hasUnresolvedWriteback,
  resolveContainerBackendConfig,
  runsInContainer,
  settleRunContainer,
} from './run-container';

describe('whether a folder start runs in a container', () => {
  const configOn = { container: { enabled: true } };

  test("the start's choice, then the workflow, then the config", () => {
    expect(runsInContainer(false, { container: { enabled: true } }, configOn)).toBe(false);
    expect(runsInContainer(true, { container: { enabled: false } }, undefined)).toBe(true);
    expect(runsInContainer(undefined, { container: { enabled: false } }, configOn)).toBe(false);
    expect(runsInContainer(undefined, {}, configOn)).toBe(true);
    expect(runsInContainer(undefined, {}, undefined)).toBe(false);
  });
});

describe('resolveContainerBackendConfig', () => {
  test('applies defaults when config is absent', () => {
    expect(resolveContainerBackendConfig(undefined)).toEqual({
      image: 'archon-runner:latest',
      network: 'bridge',
      memoryMb: 4096,
      pidsLimit: 512,
    });
  });

  test('passes through valid values', () => {
    expect(
      resolveContainerBackendConfig({
        image: '  my-runner:1  ',
        network: 'none',
        memoryMb: 2048,
        pidsLimit: 256,
      })
    ).toEqual({ image: 'my-runner:1', network: 'none', memoryMb: 2048, pidsLimit: 256 });
  });
});

describe('hasUnresolvedWriteback (H2 teardown-preserve decision)', () => {
  test('true when the gate was raised but never resolved (failed/partial apply)', () => {
    expect(hasUnresolvedWriteback({ pending_writeback: { envId: 'e' } })).toBe(true);
  });
  test('false once the write-back resolved (applied/discarded)', () => {
    expect(
      hasUnresolvedWriteback({ pending_writeback: { envId: 'e' }, writeback_resolved: true })
    ).toBe(false);
  });
  test('false for a run that never raised a write-back gate', () => {
    expect(hasUnresolvedWriteback({ isolation: 'container' })).toBe(false);
    expect(hasUnresolvedWriteback(undefined)).toBe(false);
  });
});

describe("settling a drained run's container", () => {
  function settle(run: Partial<WorkflowRun> | Error) {
    const destroy = mock(async () => undefined);
    const createWorkflowEvent = mock(async () => undefined);
    const host = {
      deps: {
        store: {
          getWorkflowRun: async () => {
            if (run instanceof Error) throw run;
            return { metadata: {}, ...run };
          },
          createWorkflowEvent,
        },
      },
    } as unknown as WorkflowHost;
    const backend = { destroy } as unknown as ContainerBackend;
    return settleRunContainer(host, 'run-1', { backend, envId: 'env-1' }).then(() => ({
      destroy,
      createWorkflowEvent,
    }));
  }

  test.each(['completed', 'failed', 'cancelled'] as const)(
    'a %s run has its container removed and recorded',
    async status => {
      const { destroy, createWorkflowEvent } = await settle({ status });
      expect(destroy).toHaveBeenCalledWith('env-1');
      expect(createWorkflowEvent).toHaveBeenCalledWith(
        expect.objectContaining({ workflow_run_id: 'run-1', event_type: 'container_destroyed' })
      );
    }
  );

  test.each([
    ['a paused run', { status: 'paused' as const }],
    [
      'an ended run whose write-back never resolved',
      { status: 'failed' as const, metadata: { pending_writeback: { envId: 'env-1' } } },
    ],
    ['a run that cannot be read', new Error('database gone')],
  ])('%s keeps its container', async (_label, run) => {
    const { destroy } = await settle(run);
    expect(destroy).not.toHaveBeenCalled();
  });
});
