/**
 * Paused runs for the tests that check every surface renders a pause's answer through
 * `pause-answer`: attention waits at the top level, in a sub-run and in a fan-out child,
 * of each form an operator answers, each with the
 * answers it accepts written out by hand, and the check that a rendered text prints exactly
 * those answers by the pause's ref and no other answer form, and the files the question names.
 */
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

/**
 * A paused run, the ref that answers its pause, and every answer it accepts: the wait's
 * option ids, and `--recommended` when it recommends one. Written
 * out here rather than read from the owner, so a surface is checked against the pause.
 */
export interface PausedRunFixture {
  name: string;
  run: WorkflowRun;
  ref: string;
  answers: readonly string[];
  /** The paths of the files its question names; none when absent. */
  files?: readonly string[];
}

const TOP = '1a2b3c4d-0000-4000-8000-00000000000a';
const SUB = '2b3c4d5e-0000-4000-8000-00000000000b';
const FAN = '3c4d5e6f-0000-4000-8000-00000000000c';
const WAIT = '5e6f7081-0000-4000-8000-00000000000e';

/** An attention wait at `nodeId` with occurrence `pauseId`. */
function attentionAt(nodeId: string, pauseId: string, message: string, form: object) {
  return {
    owner: 'node',
    nodeId,
    kind: 'attention',
    waitingSince: '2026-12-01T10:05:00.000Z',
    message,
    pauseId,
    ...form,
  };
}

/** One paused run of each kind of pause that takes an answer. */
export const PAUSED_RUN_FIXTURES: readonly PausedRunFixture[] = [
  {
    name: 'top-level approval wait with authored options',
    run: pausedRun(TOP, {
      metadata: {
        wait: attentionAt('review', 'p-top', 'Ship the change?', {
          form: 'select',
          options: [{ id: 'ship', label: 'Ship it' }, { id: 'hold' }],
        }),
      },
    }),
    ref: `${TOP}:p-top`,
    answers: ['ship', 'hold'],
  },
  {
    name: 'sub-run approval wait',
    run: pausedRun(SUB, {
      parent_run_id: PARENT_RUN_ID,
      metadata: {
        wait: attentionAt('check', 'p-sub', 'Looks right?', { form: 'approval' }),
      },
    }),
    ref: `${SUB}:p-sub`,
    answers: ['approve', 'reject'],
  },
  {
    name: 'fan-out child approval wait',
    run: pausedRun(FAN, {
      parent_run_id: PARENT_RUN_ID,
      metadata: {
        [SUBRUN_METADATA_KEYS.parentNodeId]: 'each',
        [SUBRUN_METADATA_KEYS.childIndex]: 1,
        wait: attentionAt('check', 'p-fan', 'Item ok?', { form: 'approval' }),
      },
    }),
    ref: `${FAN}:p-fan`,
    answers: ['approve', 'reject'],
  },
  {
    name: 'attention wait',
    run: pausedRun(WAIT, {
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
          artifacts: [{ type: 'archon_artifact', run_id: WAIT, path: 'plan.md' }],
        },
      },
    }),
    ref: `${WAIT}:p-wait`,
    answers: ['--recommended', 'main', 'dev', 'other'],
    files: ['plan.md'],
  },
];

/** The marker a test makes the owner return, to see that a surface prints what it returns. */
export const OWNER_SENTINEL = 'OWNER-SENTINEL';

const ANSWER_COMMAND = /answer --ref ([^\s`]+) (?:--choose ([^\s`]+)|(--recommended)|(--text))/gu;

/**
 * Every `answer --ref` command `text` prints: the ref it names and what it answers with,
 * a chosen id, `--recommended`, or `--text` for a text-only answer.
 */
export function printedAnswers(text: string): { ref: string; answer: string }[] {
  return [...text.matchAll(ANSWER_COMMAND)].map(([, ref = '', choose, recommended, text]) => ({
    ref,
    answer: choose ?? recommended ?? text ?? '',
  }));
}

/**
 * What is wrong with `text` as the answer text for `fixture`'s pause: a printed command
 * that names any ref but the pause's (a bare run id included), an accepted answer it does
 * not print, an answer it prints that the pause does not accept, a file the question names
 * that it does not, and any other answer
 * form (a legacy verb, an answer by run id, an `--occurrence` pin). Empty when it prints
 * exactly the pause's answers by its ref.
 */
export function pauseAnswerProblems(
  text: string,
  fixture: Pick<PausedRunFixture, 'run' | 'ref' | 'answers' | 'files'>
): string[] {
  const printed = printedAnswers(text);
  const problems = printed
    .filter(({ ref }) => ref !== fixture.ref)
    .map(({ ref, answer }) => `answers ${answer} by ref ${ref}, not ${fixture.ref}`);
  const answers = new Set(printed.map(({ answer }) => answer));
  for (const answer of fixture.answers)
    if (!answers.has(answer)) problems.push(`does not print ${answer}`);
  for (const answer of answers)
    if (!fixture.answers.includes(answer))
      problems.push(`prints ${answer}, which it does not accept`);
  for (const file of fixture.files ?? [])
    if (!text.includes(file)) problems.push(`does not name the file ${file}`);
  const shortId = fixture.run.id.slice(0, 8);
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
