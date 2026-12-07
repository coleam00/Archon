import { expect, test } from 'bun:test';
import { chatAttentionNoticeSchema } from '@archon/chat-contract';
import type { AttentionNotice } from '@archon/core/services/attention-notices';
import { attentionNoticeKindSchema } from '@archon/workflows/schemas/attention-notice';
import { attentionFormSchema } from '@archon/workflows/schemas/dag-node';
import { suspendReasonSchema } from '@archon/workflows/schemas/node-state';
import {
  terminalWorkflowRunStatusSchema,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import { chatAttentionNotice } from './attention-destination';

test('wire copies of engine vocabularies match the engine', () => {
  const [gate, attention, terminal, stalled] = chatAttentionNoticeSchema.options;
  expect(
    [gate, attention, terminal, stalled].map((option): string => option.shape.type.value)
  ).toEqual(attentionNoticeKindSchema.options);
  expect(attention.shape.form.options).toEqual(attentionFormSchema.options);
  expect(gate.shape.gateType.options).toEqual(
    suspendReasonSchema.options.filter(
      reason => reason !== 'child_workflow' && reason !== 'fan_out'
    )
  );
  expect(terminal.shape.status.options).toEqual(terminalWorkflowRunStatusSchema.options);
});

function notice(
  kind: Exclude<AttentionNotice['kind'], 'stalled'>,
  status: WorkflowRun['status'],
  metadata: Record<string, unknown>,
  outcomes: Pick<WorkflowRun, 'outcome' | 'completed_outcome'> = {
    outcome: null,
    completed_outcome: null,
  }
): AttentionNotice {
  return {
    kind,
    destination: 'fixture-chat:ops',
    key: 'key',
    run: {
      origin: null,
      id: 'run',
      workflow_name: 'nightly',
      conversation_id: null,
      parent_conversation_id: null,
      codebase_id: null,
      status,
      ...outcomes,
      user_message: 'private input',
      metadata,
      active_phase_started_at: null,
      started_at: new Date(),
      completed_at: null,
      last_activity_at: null,
      working_path: '/private/path',
      user_id: null,
      parent_run_id: null,
      adopted_from_run_id: null,
      output_root: null,
      checkout_baseline: null,
      files_retired_at: null,
      item_id: null,
    },
  };
}
const wait = {
  kind: 'attention',
  owner: 'node',
  nodeId: 'hold',
  waitingSince: '2026-10-13T01:00:00.000Z',
  message: 'Pick a base',
};

test('gates carry their type and decisions; legacy and loop gates get the default pair', () => {
  expect(
    chatAttentionNotice(
      notice('gate', 'paused', {
        approval: { nodeId: 'loop', pauseId: 'p1', message: 'Iterate?', type: 'interactive_loop' },
      })
    )
  ).toEqual({
    type: 'gate',
    runId: 'run',
    workflowName: 'nightly',
    nodeId: 'loop',
    pauseId: 'p1',
    gateType: 'interactive_loop',
    message: 'Iterate?',
    decisions: [{ id: 'approve' }, { id: 'reject' }],
  });
  expect(
    chatAttentionNotice(
      notice('gate', 'paused', {
        approval: {
          nodeId: 'review',
          message: 'Ship?',
          decisionsAuthored: true,
          decisions: [{ id: 'ship', label: 'Ship' }, { id: 'rework' }],
        },
      })
    )
  ).toEqual({
    type: 'gate',
    runId: 'run',
    workflowName: 'nightly',
    nodeId: 'review',
    gateType: 'approval',
    message: 'Ship?',
    decisions: [{ id: 'ship', label: 'Ship' }, { id: 'rework' }],
  });
});

test('attention waits carry their form, options and pause identity when they have one', () => {
  const options = [{ id: 'use-main', label: 'Main' }, { id: 'use-dev' }];
  expect(
    chatAttentionNotice(
      notice('attention', 'paused', {
        wait: { ...wait, pauseId: 'p2', form: 'select', options },
      })
    )
  ).toEqual({
    type: 'attention',
    runId: 'run',
    workflowName: 'nightly',
    nodeId: 'hold',
    pauseId: 'p2',
    message: 'Pick a base',
    form: 'select',
    options,
  });
  expect(chatAttentionNotice(notice('attention', 'paused', { wait }))).toEqual({
    type: 'attention',
    runId: 'run',
    workflowName: 'nightly',
    nodeId: 'hold',
    message: 'Pick a base',
    form: 'message',
    options: [],
  });
});

test("the reserved 'other' option is an instruction in the message, never a control", () => {
  const projected = chatAttentionNotice(
    notice('attention', 'paused', {
      wait: {
        ...wait,
        pauseId: 'p2',
        form: 'select',
        options: [{ id: 'use-main' }, { id: 'other', label: 'Other' }],
        other: true,
      },
    }),
    '/fixture-workflow '
  );
  expect(projected).toMatchObject({
    options: [{ id: 'use-main' }],
    message:
      'Pick a base\n\nNone of these? Answer in your own words: `/fixture-workflow respond run other <your answer>`',
  });
});

test('an attention notice carries the recommendation and what options do, never their value', () => {
  const recommendation = { option: 'use-main', why: 'Main has the fix.' };
  const projected = chatAttentionNotice(
    notice('attention', 'paused', {
      wait: {
        ...wait,
        pauseId: 'p3',
        form: 'select',
        options: [{ id: 'use-main', does: 'Rebases onto main.', value: { base: 'main' } }],
        recommendation,
      },
    })
  );
  expect(projected).toMatchObject({ recommendation });
  expect(projected.type === 'attention' && projected.options).toEqual([
    { id: 'use-main', does: 'Rebases onto main.' },
  ]);
});

test.each([
  [
    'a named outcome',
    'completed',
    { outcome: null, completed_outcome: 'built' },
    { completedOutcome: 'built' },
  ],
  [
    'a boolean outcome',
    'completed',
    { outcome: 'failed', completed_outcome: 'failed' },
    { completedOutcome: 'failed', authoredOutcome: 'failed' },
  ],
  ['no declared outcome', 'completed', { outcome: null, completed_outcome: null }, {}],
  // An older binary may write the legacy outcome while the run runs; it did not complete.
  ['no outcome for a failed run', 'failed', { outcome: 'succeeded', completed_outcome: null }, {}],
] as const)('a terminal notice carries status, cost and %s', (_, status, outcomes, expected) => {
  expect(
    chatAttentionNotice(notice('terminal', status, { total_cost_usd: 0.25 }, outcomes))
  ).toEqual({
    type: 'terminal',
    runId: 'run',
    workflowName: 'nightly',
    status,
    ...expected,
    totalCostUsd: 0.25,
  });
});

test('a run that moved after selection is not projected', () => {
  expect(() => chatAttentionNotice(notice('gate', 'completed', {}))).toThrow('no longer paused');
  expect(() => chatAttentionNotice(notice('attention', 'paused', {}))).toThrow('no longer paused');
  expect(() => chatAttentionNotice(notice('terminal', 'paused', { wait }))).toThrow(
    'has not finished'
  );
});
