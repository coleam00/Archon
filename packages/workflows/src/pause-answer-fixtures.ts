/**
 * Paused runs for the tests that check every surface renders a pause's answer through
 * `pause-answer`: one of each pause an operator answers (a top-level gate, a sub-run gate,
 * a fan-out child gate, an interactive-loop gate, and an attention wait), and the check
 * that a rendered text carries the owner's commands and no other answer form.
 */
import { CLI_WORKFLOW_SURFACE, type WorkflowCommandSurface } from './deps';
import { pauseAnswerCommands } from './pause-answer';
import { runAttention } from './schemas/run-attention';
import { SUBRUN_METADATA_KEYS } from './schemas/run-metadata';
import type { WorkflowRun } from './schemas/workflow-run';

function pausedRun(id: string, overrides: Partial<WorkflowRun>): WorkflowRun {
  return {
    origin: { conversationId: 'conv-1' },
    id,
    workflow_name: 'fixture',
    conversation_id: 'conv-1',
    parent_conversation_id: null,
    codebase_id: null,
    status: 'paused',
    outcome: null,
    completed_outcome: null,
    user_message: 'go',
    metadata: {},
    active_phase_started_at: null,
    started_at: new Date('2026-12-01T10:00:00.000Z'),
    completed_at: null,
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
    adopted_from_run_id: null,
    ...overrides,
  };
}

const PARENT_RUN_ID = '0b5f7a2e-0000-4000-8000-000000000001';

/** One paused run of each kind of pause that takes an answer. */
export const PAUSED_RUN_FIXTURES: readonly { name: string; run: WorkflowRun }[] = [
  {
    name: 'top-level gate with authored decisions',
    run: pausedRun('1a2b3c4d-0000-4000-8000-00000000000a', {
      metadata: {
        approval: {
          nodeId: 'review',
          pauseId: 'p-top',
          message: 'Ship the change?',
          type: 'approval',
          decisionsAuthored: true,
          decisions: [{ id: 'ship', label: 'Ship it' }, { id: 'hold' }],
        },
      },
    }),
  },
  {
    name: 'sub-run gate',
    run: pausedRun('2b3c4d5e-0000-4000-8000-00000000000b', {
      parent_run_id: PARENT_RUN_ID,
      metadata: {
        approval: { nodeId: 'check', pauseId: 'p-sub', message: 'Looks right?', type: 'approval' },
      },
    }),
  },
  {
    name: 'fan-out child gate',
    run: pausedRun('3c4d5e6f-0000-4000-8000-00000000000c', {
      parent_run_id: PARENT_RUN_ID,
      metadata: {
        [SUBRUN_METADATA_KEYS.parentNodeId]: 'each',
        [SUBRUN_METADATA_KEYS.childIndex]: 1,
        approval: { nodeId: 'check', pauseId: 'p-fan', message: 'Item ok?', type: 'approval' },
      },
    }),
  },
  {
    name: 'interactive-loop gate',
    run: pausedRun('4d5e6f70-0000-4000-8000-00000000000d', {
      metadata: {
        approval: {
          nodeId: 'refine',
          pauseId: 'p-loop',
          message: 'Iteration 2 done. Feedback?',
          type: 'interactive_loop',
          iteration: 2,
        },
      },
    }),
  },
  {
    name: 'attention wait',
    run: pausedRun('5e6f7081-0000-4000-8000-00000000000e', {
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'pick',
          kind: 'attention',
          waitingSince: '2026-12-01T10:05:00.000Z',
          message: 'Which base?',
          pauseId: 'p-wait',
          form: 'select',
          options: [
            { id: 'main', does: 'Branch from main.' },
            { id: 'dev' },
            { id: 'other', label: 'Something else' },
          ],
          other: true,
          recommendation: { option: 'dev', why: 'Work lands on dev.' },
        },
      },
    }),
  },
];

/**
 * What is wrong with `text` as the answer text for paused `run`: each of the owner's
 * commands it lacks, and each other answer form it prints (a legacy verb, an answer by run
 * id, an `--occurrence` pin). Empty when it renders the pause's answer as the owner does.
 */
export function pauseAnswerProblems(
  text: string,
  run: WorkflowRun,
  surface: WorkflowCommandSurface = CLI_WORKFLOW_SURFACE
): string[] {
  const pause = runAttention(run);
  if (pause?.kind !== 'awaiting_response' && pause?.kind !== 'attention')
    return [`run ${run.id} holds no answerable pause`];
  const problems = pauseAnswerCommands(surface, pause)
    .filter(({ command }) => !text.includes(command))
    .map(({ command }) => `missing: ${command}`);
  const shortId = run.id.slice(0, 8);
  const forbidden: [RegExp, string][] = [
    [/workflow (approve|reject|respond)\b/u, 'a legacy answer verb'],
    [new RegExp(`\\b(approve|reject|respond) ${shortId}`, 'u'), 'a legacy verb on the run id'],
    [new RegExp(`answer ${shortId}`, 'u'), 'an answer by run id'],
    [/--occurrence/u, 'an --occurrence pin'],
  ];
  for (const [pattern, what] of forbidden)
    if (pattern.test(text)) problems.push(`prints ${what}: ${pattern.source}`);
  return problems;
}
