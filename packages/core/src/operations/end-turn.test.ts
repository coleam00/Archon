import { describe, expect, test } from 'bun:test';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { requestEndTurn } from './end-turn';

const stalled = {
  streamId: 'stream',
  nodeId: 'review',
  provider: 'codex',
  toolCallId: 'tool',
  name: 'bash',
  startedAt: '2026-12-03T00:00:00.000Z',
  lastProgressAt: '2026-12-03T00:00:00.000Z',
  raisedAt: '2026-12-03T00:30:00.000Z',
  thresholdMs: 1_800_000,
};

function run(fields: Partial<WorkflowRun>): WorkflowRun {
  return {
    id: 'run',
    workflow_name: 'deploy',
    status: 'running',
    metadata: {},
    ...fields,
  } as WorkflowRun;
}

function store(found: WorkflowRun | null, written = true) {
  const updates: unknown[] = [];
  return {
    updates,
    store: {
      getWorkflowRun: async () => found,
      updateWorkflowRunMetadataIfRunning: async (_id: string, metadata: unknown) => {
        updates.push(metadata);
        return written;
      },
    } as Pick<IWorkflowStore, 'getWorkflowRun' | 'updateWorkflowRunMetadataIfRunning'>,
  };
}

describe('requestEndTurn', () => {
  test('records the observed stall and names the nodes once', async () => {
    const observed = [
      stalled,
      { ...stalled, toolCallId: 'tool-2' },
      { ...stalled, nodeId: 'build', toolCallId: 'tool-3' },
    ];
    const h = store(
      run({
        metadata: { tool_call_attention: observed },
      })
    );
    expect(
      await requestEndTurn(
        h.store,
        'run',
        observed.map(({ streamId, toolCallId, raisedAt }) => ({ streamId, toolCallId, raisedAt }))
      )
    ).toEqual({ kind: 'recorded', nodes: ['review', 'build'] });
    expect(h.updates).toEqual([
      {
        end_turn_request: {
          stalls: observed.map(({ streamId, toolCallId, raisedAt }) => ({
            streamId,
            toolCallId,
            raisedAt,
          })),
        },
      },
    ]);
  });

  test('refuses a confirmation that no longer matches the recorded stalls', async () => {
    const h = store(run({ metadata: { tool_call_attention: [stalled] } }));
    expect(
      await requestEndTurn(h.store, 'run', [{ ...stalled, raisedAt: '2026-12-03T00:31:00.000Z' }])
    ).toEqual({ kind: 'refused', reason: 'stalls_changed' });
    expect(h.updates).toHaveLength(0);
  });

  test('refuses a confirmation that omits a stall the run now records', async () => {
    const h = store(
      run({
        metadata: { tool_call_attention: [stalled, { ...stalled, toolCallId: 'tool-2' }] },
      })
    );
    expect(await requestEndTurn(h.store, 'run', [stalled])).toEqual({
      kind: 'refused',
      reason: 'stalls_changed',
    });
    expect(h.updates).toHaveLength(0);
  });

  test.each([
    [null, 'not_found'],
    [run({ status: 'paused', metadata: { tool_call_attention: [stalled] } }), 'not_running'],
    [run({ metadata: {} }), 'nothing_stalled'],
    [run({ metadata: { tool_call_attention: [{ bad: true }] } }), 'unreadable_attention'],
  ] as const)('refuses %#', async (found, reason) => {
    const h = store(found);
    expect(await requestEndTurn(h.store, 'run')).toEqual({ kind: 'refused', reason });
    expect(h.updates).toHaveLength(0);
  });

  test('reports a lost running-status race without claiming a request', async () => {
    const h = store(run({ metadata: { tool_call_attention: [stalled] } }), false);
    expect(await requestEndTurn(h.store, 'run')).toEqual({
      kind: 'refused',
      reason: 'not_running',
    });
  });
});
