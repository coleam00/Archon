// @archon-test-isolated
import { describe, expect, spyOn, test } from 'bun:test';
import { shellWord } from '@archon/paths/shell-word';
import { checkoutInUseMessage } from './checkout-in-use-message';
import { createMockPlatform } from './dag/test-utils';
import { attentionNotification } from './dag/nodes/wait/wait';
import { CLI_WORKFLOW_SURFACE } from './deps';
import * as owner from './pause-answer';
import {
  pauseAnswer,
  pauseAnswerChoices,
  pauseAnswerCommands,
  pauseAnswerLines,
  type AnswerablePause,
} from './pause-answer';
import {
  OWNER_SENTINEL,
  PAUSED_RUN_FIXTURES,
  pauseAnswerProblems,
  printedAnswers,
} from './pause-answer-fixtures';
import { rowNeeds } from './run-needs';
import { runNeedLines } from './run-needs-text';
import { isWorkflowWaitContext } from './schemas/run-wait';
import { runAttention, type WorkflowRun } from './schemas/workflow-run';

/** What the engine sent through `platform` when the run's pause opened. */
function pauseNotice(run: WorkflowRun): string {
  const { wait } = run.metadata;
  if (!isWorkflowWaitContext(wait) || wait.kind !== 'attention' || wait.pauseId === undefined)
    throw new Error(`fixture ${run.id} has no attention wait`);
  return attentionNotification(CLI_WORKFLOW_SURFACE, run.id, { ...wait, pauseId: wait.pauseId });
}

const SURFACES: [string, (run: WorkflowRun) => string | Promise<string>][] = [
  [
    'run detail',
    run => runNeedLines(CLI_WORKFLOW_SURFACE, run, rowNeeds(run), { subRuns: 'always' }).join('\n'),
  ],
  ['pause notice', pauseNotice],
  [
    'checkout in use',
    run => checkoutInUseMessage({ ...createMockPlatform(), ...CLI_WORKFLOW_SURFACE }, run),
  ],
];

describe.each(PAUSED_RUN_FIXTURES.map(fixture => [fixture.name, fixture] as const))(
  '%s',
  (_name, fixture) => {
    test.each(SURFACES)('%s prints exactly its answers by its ref', async (_surface, render) => {
      expect(pauseAnswerProblems(await render(fixture.run), fixture)).toEqual([]);
    });

    test.each(SURFACES)('%s prints what the owner returns', async (_surface, render) => {
      const lines = spyOn(owner, 'pauseAnswerLines').mockReturnValue([OWNER_SENTINEL]);
      const commands = spyOn(owner, 'pauseAnswerCommands').mockReturnValue([
        { label: OWNER_SENTINEL, command: OWNER_SENTINEL },
      ]);
      try {
        const text = await render(fixture.run);
        expect(text).toContain(OWNER_SENTINEL);
        expect(printedAnswers(text)).toEqual([]);
      } finally {
        lines.mockRestore();
        commands.mockRestore();
      }
    });
  }
);

describe('pauseAnswer', () => {
  test.each(PAUSED_RUN_FIXTURES.map(fixture => [fixture.name, fixture] as const))(
    '%s: the answer command by its ref, where its choices are listed, and each choice',
    (_name, fixture) => {
      const pause = runAttention(fixture.run);
      if (pause?.kind !== 'attention') throw new Error(`fixture ${fixture.name} is not paused`);
      const answer = pauseAnswer(CLI_WORKFLOW_SURFACE, pause);
      expect(answer.command).toBe(`archon workflow answer --ref ${fixture.ref}`);
      // The run that holds the pause, named by the ref, lists its full question.
      expect(answer.see).toBe(`archon workflow attention ${fixture.ref.split(':')[0]}`);
      expect(answer.choices).toEqual(pauseAnswerCommands(CLI_WORKFLOW_SURFACE, pause));
    }
  );
});

describe('checkout in use at an event wait', () => {
  test('gives the command that signals the wait by the ref its run shows', () => {
    const [fixture] = PAUSED_RUN_FIXTURES;
    if (fixture === undefined) throw new Error('no paused-run fixture');
    const run: WorkflowRun = {
      ...fixture.run,
      status: 'paused',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'checks',
          kind: 'event',
          event: 'checks.complete',
          pauseId: 'checks-1',
          waitingSince: '2026-10-15T09:00:00.000Z',
          resumeAt: '2026-10-15T14:00:00.000Z',
        },
      },
    };
    expect(
      checkoutInUseMessage({ ...createMockPlatform(), ...CLI_WORKFLOW_SURFACE }, run)
    ).toContain(`archon workflow signal --ref ${run.id}:checks-1`);
  });
});

describe('pauseAnswerChoices', () => {
  const wait = (
    over: Partial<Extract<AnswerablePause, { kind: 'attention' }>>
  ): AnswerablePause => ({
    kind: 'attention',
    runId: 'r',
    occurrence: 'p',
    ref: 'r:p',
    form: 'select',
    options: [{ id: 'a' }, { id: 'b' }],
    ...over,
  });
  const commands = (pause: AnswerablePause): string[] =>
    pauseAnswerChoices(pause).map(choice => choice.command);

  test('an approval takes approve or reject; an authored label names its option', () => {
    expect(
      commands(wait({ form: 'approval', options: [{ id: 'approve' }, { id: 'reject' }] }))
    ).toEqual([
      'answer --ref r:p --choose approve [--text <text>]',
      'answer --ref r:p --choose reject [--text <text>]',
    ]);
    expect(
      pauseAnswerChoices(wait({ options: [{ id: 'ship', label: 'Ship it' }] }))[0]?.label
    ).toBe('Ship it (ship)');
  });

  test('a message takes text', () => {
    expect(commands(wait({ form: 'message', options: [] }))).toEqual([
      'answer --ref r:p --text <your answer>',
    ]);
  });

  test('a select takes one option; the reserved other option needs text', () => {
    expect(commands(wait({ options: [{ id: 'a' }, { id: 'other' }], other: true }))).toEqual([
      'answer --ref r:p --choose a [--text <text>]',
      'answer --ref r:p --choose other --text <text>',
    ]);
  });

  test('a multi_select offers one complete command per option, each taking more', () => {
    expect(
      commands(
        wait({
          form: 'multi_select',
          options: [{ id: 'a', does: 'x'.repeat(4000) }, { id: 'other' }],
          other: true,
          recommendation: { option: 'a', why: 'Refused for this form.' },
        })
      )
    ).toEqual([
      'answer --ref r:p --choose a [--choose <id>]… [--text <text>]',
      'answer --ref r:p --choose other [--choose <id>]… --text <text>',
    ]);
  });

  test('a question with a deadline ends with when its run goes on, and adds no choice', () => {
    const deadline = '2026-12-01T12:00:00.000Z';
    const lines = pauseAnswerLines(CLI_WORKFLOW_SURFACE, wait({ deadline }));
    expect(lines).toEqual([
      ...pauseAnswerLines(CLI_WORKFLOW_SURFACE, wait({})),
      `If nobody answers by ${deadline}, the run goes on as \`expired\`.`,
    ]);
  });

  test('a file the question names prints the command that reads it, and one that was not there prints none', () => {
    const file = { type: 'archon_artifact' as const, run_id: 'r', path: 'my plan.md' };
    const [read, missing] = pauseAnswer(
      CLI_WORKFLOW_SURFACE,
      wait({ artifacts: [file, { ...file, path: 'gone.md', unavailable: 'missing' }] })
    ).artifacts as [string, string];
    expect(read).toContain(`archon workflow artifacts r ${shellWord('my plan.md')}`);
    expect(missing).toContain('gone.md');
    expect(missing).not.toContain('archon workflow');
  });

  test('a recommendation can be accepted as it is', () => {
    expect(commands(wait({ recommendation: { option: 'a', why: 'Because.' } }))[0]).toBe(
      'answer --ref r:p --recommended [--text <why>]'
    );
  });
});
