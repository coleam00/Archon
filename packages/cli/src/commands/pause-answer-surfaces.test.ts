/**
 * Every surface above the engine that tells an operator how to answer a paused run renders
 * it through `@archon/workflows/pause-answer`: the chat agent's prompt, the CLI attention
 * list and `workflow wait`, and the item tracker's question comment. The engine's own
 * surfaces are checked beside the owner, and the chat host's in the server.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { renderQuestion } from '@archon/adapters/item-tracker/item-tracker-render';
import { assertAnswerable, attentionAnswerFor } from '@archon/core/operations/workflow-operations';
import { formatPausedGateSection } from '@archon/core/orchestrator/prompt-builder';
import { CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';
import * as owner from '@archon/workflows/pause-answer';
import { toAttentionQueueItems } from '@archon/workflows/run-queue-items';
import {
  queuedRunAttention,
  runAttention,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import {
  OWNER_SENTINEL,
  PAUSED_RUN_FIXTURES,
  pauseAnswerProblems,
  printedAnswers,
} from '@archon/workflows/test-utils';
import { attentionItemLines, type AttentionItemDetail } from './workflow-attention-text';
import { formatWaitOutcome } from './workflow-inspect';

/**
 * Throws unless the engine accepts `choice` at `run`'s pause: an attention wait validates it
 * against its form, and a gate accepts only the decisions run-attention reports for it.
 */
function assertEngineAccepts(run: WorkflowRun, choice: string): void {
  const attention = runAttention(run);
  if (attention?.kind === 'awaiting_response') {
    if (!attention.decisions.some(decision => decision.id === choice))
      throw new Error(`The gate does not accept '${choice}'`);
    return;
  }
  attentionAnswerFor(run, assertAnswerable(run), { choose: [choice], text: 'because' });
}

function pause(run: WorkflowRun) {
  const attention = runAttention(run);
  if (attention?.kind !== 'awaiting_response' && attention?.kind !== 'attention')
    throw new Error(`fixture ${run.id} holds no answerable pause`);
  return attention;
}

function queueItemText(run: WorkflowRun, detail: AttentionItemDetail): string {
  const attention = queuedRunAttention(run);
  if (attention === undefined) throw new Error(`fixture ${run.id} holds no queue item`);
  const [item] = toAttentionQueueItems(run, attention, {
    codebase: null,
    branch: null,
    item: null,
    priority: false,
  });
  if (item === undefined) throw new Error(`fixture ${run.id} holds no queue item`);
  return attentionItemLines(item, detail).join('\n');
}

const SURFACES: [string, (run: WorkflowRun) => string][] = [
  ['chat prompt', run => formatPausedGateSection({ run, surface: CLI_WORKFLOW_SURFACE })],
  ['attention list', run => queueItemText(run, 'brief')],
  ['attention read', run => queueItemText(run, 'full')],
  ['workflow wait', run => formatWaitOutcome(run.id, { kind: 'attention', attention: pause(run) })],
  ['item tracker', run => renderQuestion(run, pause(run)).body],
];

describe.each(PAUSED_RUN_FIXTURES.map(fixture => [fixture.name, fixture] as const))(
  '%s',
  (_name, fixture) => {
    const { run } = fixture;

    test.each(SURFACES)(
      '%s prints exactly its answers by its ref, each one the engine accepts',
      (_surface, render) => {
        const text = render(run);
        expect(pauseAnswerProblems(text, fixture)).toEqual([]);
        for (const { answer } of printedAnswers(text)) {
          if (answer.startsWith('--')) continue;
          expect(() => {
            assertEngineAccepts(run, answer);
          }).not.toThrow();
        }
      }
    );

    test.each(SURFACES)('%s prints what the owner returns', (_surface, render) => {
      const lines = spyOn(owner, 'pauseAnswerLines').mockReturnValue([OWNER_SENTINEL]);
      const commands = spyOn(owner, 'pauseAnswerCommands').mockReturnValue([
        { label: OWNER_SENTINEL, command: OWNER_SENTINEL },
      ]);
      try {
        const text = render(run);
        expect(text).toContain(OWNER_SENTINEL);
        expect(printedAnswers(text)).toEqual([]);
      } finally {
        lines.mockRestore();
        commands.mockRestore();
      }
    });
  }
);
