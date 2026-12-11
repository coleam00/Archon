import { describe, expect, test } from 'bun:test';
import { runAttentionLines } from './attention-text';
import { checkoutInUseMessage } from './checkout-in-use-message';
import { gatePauseNotice } from './dag/nodes/gate/gate';
import { loopGateNoticeText } from './dag/loop-completion';
import { attentionNotification } from './dag/nodes/wait/wait';
import { CLI_WORKFLOW_SURFACE, type IWorkflowPlatform } from './deps';
import { pauseAnswerChoices, type AnswerablePause } from './pause-answer';
import { PAUSED_RUN_FIXTURES, pauseAnswerProblems } from './pause-answer-fixtures';
import { acceptedGateDecisions, isApprovalContext } from './schemas/approval-context';
import { runAttention } from './schemas/run-attention';
import { isWorkflowWaitContext } from './schemas/run-wait';
import type { WorkflowRun } from './schemas/workflow-run';

const CLI_PLATFORM: IWorkflowPlatform = {
  ...CLI_WORKFLOW_SURFACE,
  sendMessage: async () => {},
  getStreamingMode: () => 'batch',
  getPlatformType: () => 'cli',
};

/** The notice the engine sends when the run's pause opened. */
function pauseNotice(run: WorkflowRun): string {
  const { approval, wait } = run.metadata;
  if (isWorkflowWaitContext(wait) && wait.kind === 'attention')
    return attentionNotification(CLI_PLATFORM, run.id, wait);
  if (!isApprovalContext(approval)) throw new Error(`fixture ${run.id} has no pause`);
  return approval.type === 'interactive_loop'
    ? loopGateNoticeText(CLI_PLATFORM, { kind: 'loop', id: approval.nodeId }, run.id, {
        iteration: approval.iteration ?? 1,
        honestMessage: approval.message,
        approval,
      })
    : gatePauseNotice(CLI_PLATFORM, run.id, approval);
}

const SURFACES: [string, (run: WorkflowRun) => string][] = [
  ['run detail', run => runAttentionLines(CLI_WORKFLOW_SURFACE, run).join('\n')],
  ['pause notice', pauseNotice],
  ['checkout in use', run => checkoutInUseMessage(CLI_PLATFORM, run)],
];

describe.each(PAUSED_RUN_FIXTURES.map(({ name, run }) => [name, run] as const))(
  '%s',
  (_name, run) => {
    test.each(SURFACES)('%s renders the answer through the owner', (_surface, render) => {
      expect(pauseAnswerProblems(render(run), run)).toEqual([]);
    });
  }
);

describe('pauseAnswerChoices', () => {
  const gate = (decisions: { id: string; label?: string }[]): AnswerablePause => ({
    kind: 'awaiting_response',
    runId: 'r',
    occurrence: 'p',
    decisions,
  });
  const wait = (
    over: Partial<Extract<AnswerablePause, { kind: 'attention' }>>
  ): AnswerablePause => ({
    kind: 'attention',
    runId: 'r',
    occurrence: 'p',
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

  test('a multi_select takes one or more options in one command', () => {
    expect(commands(wait({ form: 'multi_select' }))).toEqual([
      'answer --ref r:p --choose <id> [--choose <id>]… [--text <text>]',
    ]);
  });

  test('a recommendation can be accepted as it is', () => {
    expect(commands(wait({ recommendation: { option: 'a', why: 'Because.' } }))[0]).toBe(
      'answer --ref r:p --recommended [--text <why>]'
    );
  });

  test('a wait paused before answers existed resumes', () => {
    expect(commands(wait({ occurrence: 'legacy:pick' }))).toEqual(['resume r']);
  });
});
