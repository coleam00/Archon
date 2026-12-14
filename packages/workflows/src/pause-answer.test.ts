// @archon-test-isolated
import { describe, expect, spyOn, test } from 'bun:test';
import { runAttentionLines } from './attention-text';
import { checkoutInUseMessage } from './checkout-in-use-message';
import { gatePauseNotice } from './dag/nodes/gate/gate';
import { sendLoopGateNotice } from './dag/loop-completion';
import { createMockDeps, createMockPlatform } from './dag/test-utils';
import { attentionNotification } from './dag/nodes/wait/wait';
import { CLI_WORKFLOW_SURFACE } from './deps';
import * as owner from './pause-answer';
import { pauseAnswerChoices, type AnswerablePause } from './pause-answer';
import {
  OWNER_SENTINEL,
  PAUSED_RUN_FIXTURES,
  pauseAnswerProblems,
  printedAnswers,
} from './pause-answer-fixtures';
import { acceptedGateDecisions, isApprovalContext } from './schemas/approval-context';
import { runAttention } from './schemas/run-attention';
import { isWorkflowWaitContext } from './schemas/run-wait';
import type { WorkflowRun } from './schemas/workflow-run';

/** What the engine sent through `platform` when the run's pause opened. */
async function pauseNotice(run: WorkflowRun): Promise<string> {
  const { approval, wait } = run.metadata;
  if (isWorkflowWaitContext(wait) && wait.kind === 'attention')
    return attentionNotification(CLI_WORKFLOW_SURFACE, run.id, wait);
  if (!isApprovalContext(approval)) throw new Error(`fixture ${run.id} has no pause`);
  if (approval.type !== 'interactive_loop')
    return gatePauseNotice(CLI_WORKFLOW_SURFACE, run.id, approval);
  const platform = { ...createMockPlatform(), ...CLI_WORKFLOW_SURFACE };
  await sendLoopGateNotice(
    { deps: createMockDeps(), platform, conversationId: 'conv-1', workflowRun: run },
    { kind: 'loop', id: approval.nodeId },
    {
      stepName: approval.nodeId,
      approval,
      iteration: approval.iteration ?? 1,
      honestMessage: approval.message,
      completionDetected: false,
    }
  );
  return platform.sendMessage.mock.calls.map(call => call[1]).join('\n');
}

const SURFACES: [string, (run: WorkflowRun) => string | Promise<string>][] = [
  ['run detail', run => runAttentionLines(CLI_WORKFLOW_SURFACE, run).join('\n')],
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
  const gate = (decisions: { id: string; label?: string }[]): AnswerablePause => ({
    kind: 'awaiting_response',
    runId: 'r',
    occurrence: 'p',
    ref: 'r:p',
    decisions,
  });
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

  test("a gate offers exactly the decisions it accepts, by the run's ref", () => {
    for (const { run } of PAUSED_RUN_FIXTURES) {
      const approval = run.metadata.approval;
      if (!isApprovalContext(approval)) continue;
      const attention = runAttention(run);
      if (attention?.kind !== 'awaiting_response') throw new Error('not a gate');
      expect(commands(attention)).toEqual(
        acceptedGateDecisions(approval).map(
          d => `answer --ref ${run.id}:${approval.pauseId ?? ''} --choose ${d.id} [--text <text>]`
        )
      );
    }
    expect(pauseAnswerChoices(gate([{ id: 'ship', label: 'Ship it' }]))[0]?.label).toBe(
      'Ship it (ship)'
    );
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

  test('a recommendation can be accepted as it is', () => {
    expect(commands(wait({ recommendation: { option: 'a', why: 'Because.' } }))[0]).toBe(
      'answer --ref r:p --recommended [--text <why>]'
    );
  });

  test('a wait paused before answers existed resumes', () => {
    expect(commands(wait({ occurrence: 'legacy:pick' }))).toEqual(['resume --run r']);
  });
});
