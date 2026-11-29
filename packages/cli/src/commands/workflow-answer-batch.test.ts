import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { EMPTY_DERIVED_ATTENTION_FACTS } from '@archon/workflows/derived-attention-items';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { workflowStoreDouble } from '@archon/workflows/test-utils';
import { spyOnJsonStdout } from '../test-support/workflow-command-harness';
import { workflowAnswerBatchCommand } from './workflow-answer-batch';

function pausedRun(id: string, pauseId: string): WorkflowRun {
  return {
    origin: null,
    id,
    workflow_name: 'triage',
    conversation_id: 'conv-1',
    parent_conversation_id: null,
    codebase_id: 'cb-1',
    status: 'paused',
    outcome: null,
    completed_outcome: null,
    user_message: '',
    active_phase_started_at: null,
    started_at: new Date('2026-11-25T00:00:00.000Z'),
    completed_at: null,
    last_activity_at: new Date('2026-11-25T00:00:00.000Z'),
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    item_id: null,
    metadata: {
      wait: {
        owner: 'node',
        nodeId: 'decide',
        kind: 'attention',
        waitingSince: '2026-11-25T00:05:00.000Z',
        message: 'Approve triage?',
        pauseId,
        form: 'select',
        options: [{ id: 'accept' }],
        recommendation: { option: 'accept', why: 'Low risk' },
        revision: 1,
        labels: { stage: 'triage' },
      },
    },
  };
}

function makeHost(): WorkflowHost {
  const runs = new Map<string, WorkflowRun>([
    ['run-1', pausedRun('run-1', 'occ-1')],
    ['run-2', pausedRun('run-2', 'occ-2')],
  ]);
  const store = workflowStoreDouble({
    getCodebase: async (id: string) =>
      id === 'cb-1'
        ? ({
            id: 'cb-1',
            name: 'widgets',
            default_cwd: '/srv/widgets',
            repository_url: null,
          } as never)
        : null,
    listAttentionQueueRows: async () => [...runs.values()],
    getWorkflowRun: async (id: string) => runs.get(id) ?? null,
    listOpenItemAsks: async () => [],
    listOpenItemWaits: async () => [],
    listStoppedItemRuns: async () => [],
    listRefusedStarts: async () => [],
    listPreparingStarts: async () => [],
    listUnreadableQueuedStarts: async () => [],
    listUnfinishedRuns: async () => [],
    listDerivedAttentionFacts: async () => EMPTY_DERIVED_ATTENTION_FACTS,
  });
  return {
    deps: { store },
    records: {
      codebases: { listCodebases: async () => [] },
      isolation: { findLatestByCodebaseAndWorkingPath: async () => null },
    },
    operations: {
      assertRunActionAllowed: async () => {},
      answerWorkflow: async (runId: string) => {
        if (runId === 'run-2') throw new Error('db write failed');
        const run = runs.get(runId)!;
        run.status = 'running';
        run.metadata = {};
        return {
          type: 'attention' as const,
          workflowName: 'triage',
          workingPath: null,
          userMessage: null,
          codebaseId: 'cb-1',
          conversationId: 'conv-1',
          answer: { decision: 'accept', text: '' },
        };
      },
      respondToWorkflow: async () => {
        throw new Error('unexpected');
      },
      withdrawItemAsk: async () => ({ kind: 'not_found' as const }),
    },
  } as unknown as WorkflowHost;
}

describe('workflowAnswerBatchCommand partial failures', () => {
  const spies: Array<{ mockRestore(): void }> = [];

  afterEach(() => {
    while (spies.length > 0) spies.pop()?.mockRestore();
  });

  test('includes partial completed refs in --json error output and returns 1', async () => {
    const stdoutSpy = spyOnJsonStdout();
    spies.push(stdoutSpy);
    const code = await workflowAnswerBatchCommand(
      makeHost(),
      '/srv/widgets',
      {
        labels: ['stage=triage'],
        all: true,
        selection: { recommended: true },
        as: 'attention-manager',
      },
      true
    );
    expect(code).toBe(1);
    const line = stdoutSpy.mock.calls.at(-1)?.[0];
    const parsed = JSON.parse(String(line)) as {
      ok: boolean;
      message: string;
      partial?: { answered: Array<{ ref: string }> };
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.message).toContain('db write failed');
    expect(parsed.partial?.answered.map(entry => entry.ref)).toEqual(['run-1:occ-1']);
  });

  test('includes partial completed refs in text error output and returns 1', async () => {
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    spies.push(errSpy);
    const code = await workflowAnswerBatchCommand(
      makeHost(),
      '/srv/widgets',
      {
        labels: ['stage=triage'],
        all: true,
        selection: { recommended: true },
        as: 'attention-manager',
      },
      false
    );
    expect(code).toBe(1);
    const output = errSpy.mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain('Error: db write failed');
    expect(output).toContain('answered run-1:occ-1');
  });
});
