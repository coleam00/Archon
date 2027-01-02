import { expect, spyOn, test } from 'bun:test';
import { chatAttentionNoticeSchema, type ChatAttentionNotice } from '@archon/chat-contract';
import type { AttentionNotice } from '@archon/core/services/attention-notices';
import { attentionNoticeKindSchema } from '@archon/workflows/schemas/attention-notice';
import { attentionFormSchema } from '@archon/workflows/schemas/dag-node';
import {
  terminalWorkflowRunStatusSchema,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import * as owner from '@archon/workflows/pause-answer';
import {
  OWNER_SENTINEL,
  PAUSED_RUN_FIXTURES,
  pauseAnswerProblems,
} from '@archon/workflows/test-utils';
import { chatAttentionNotice } from './attention-destination';

test('wire copies of engine vocabularies match the engine', () => {
  const [attention, terminal, stalled] = chatAttentionNoticeSchema.options;
  expect([attention, terminal, stalled].map((option): string => option.shape.type.value)).toEqual(
    attentionNoticeKindSchema.options
  );
  expect(attention.shape.form.options).toEqual(attentionFormSchema.options);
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

test("the reserved 'other' option is sent apart from the options, which need no text", () => {
  const projected = chatAttentionNotice(
    notice('attention', 'paused', {
      wait: {
        ...wait,
        pauseId: 'p2',
        form: 'select',
        options: [{ id: 'use-main' }, { id: 'other', label: 'Other' }],
        other: true,
      },
    })
  );
  expect(projected).toMatchObject({
    options: [{ id: 'use-main' }],
    other: { id: 'other', label: 'Other' },
    message: 'Pick a base',
  });
  expect(projected.type === 'attention' && projected.cliAnswer?.choices).toContainEqual({
    label: 'Other (other)',
    command: 'archon workflow answer --ref run:p2 --choose other --text <text>',
  });
});

test("an author's own option with the id 'other' stays an option", () => {
  const projected = chatAttentionNotice(
    notice('attention', 'paused', {
      wait: { ...wait, pauseId: 'p4', form: 'select', options: [{ id: 'other' }] },
    })
  );
  expect(projected).toMatchObject({ options: [{ id: 'other' }] });
  expect(projected).not.toHaveProperty('other');
});

function fixtureNotice(run: WorkflowRun): ChatAttentionNotice {
  return chatAttentionNotice({
    kind: 'attention',
    destination: 'fixture-chat:ops',
    key: 'key',
    run,
  });
}

const answerText = (projected: ChatAttentionNotice): string => {
  const answer = projected.type === 'attention' ? projected.cliAnswer : undefined;
  return answer === undefined
    ? ''
    : [
        answer.command,
        ...(answer.artifacts ?? []),
        ...answer.choices.map(choice => choice.command),
        answer.see,
      ].join('\n');
};

test.each(PAUSED_RUN_FIXTURES.map(fixture => [fixture.name, fixture] as const))(
  'a %s notice says how to answer it: exactly its answers, by its ref',
  (_name, fixture) => {
    expect(pauseAnswerProblems(answerText(fixtureNotice(fixture.run)), fixture)).toEqual([]);
  }
);

test.each(PAUSED_RUN_FIXTURES.map(fixture => [fixture.name, fixture] as const))(
  "a %s notice's CLI answer is what the owner returns",
  (_name, fixture) => {
    const returned = {
      command: OWNER_SENTINEL,
      see: OWNER_SENTINEL,
      choices: [{ label: OWNER_SENTINEL, command: OWNER_SENTINEL }],
    };
    const answer = spyOn(owner, 'pauseAnswer').mockReturnValue(returned);
    try {
      const projected = fixtureNotice(fixture.run);
      expect(projected.type === 'attention' && projected.cliAnswer).toEqual(returned);
    } finally {
      answer.mockRestore();
    }
  }
);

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

// A named outcome is projected in run-events.test.ts; no outcome in attention-route.integration.test.ts.
test.each([
  [
    'a boolean outcome',
    'completed',
    { outcome: 'failed', completed_outcome: 'failed' },
    { completedOutcome: 'failed', authoredOutcome: 'failed' },
  ],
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
  expect(() => chatAttentionNotice(notice('attention', 'paused', {}))).toThrow('no longer paused');
  expect(() => chatAttentionNotice(notice('terminal', 'paused', { wait }))).toThrow(
    'has not finished'
  );
});
