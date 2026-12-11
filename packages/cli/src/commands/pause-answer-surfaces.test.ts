/**
 * Every surface above the engine that tells an operator how to answer a paused run renders
 * it through `@archon/workflows/pause-answer`: the chat agent's prompt, the CLI attention
 * list and `workflow wait`, and the item tracker's question comment. The engine's own
 * surfaces are checked beside the owner, and the chat host's in the server.
 */
import { describe, expect, test } from 'bun:test';
import { renderQuestion } from '@archon/adapters/item-tracker/item-tracker-render';
import { assertResponseAccepted } from '@archon/core/operations/workflow-operations';
import { formatPausedGateSection } from '@archon/core/orchestrator/prompt-builder';
import { CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';
import { pauseAnswerChoices } from '@archon/workflows/pause-answer';
import { toAttentionQueueItems } from '@archon/workflows/run-queue-items';
import {
  queuedRunAttention,
  runAttention,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import { PAUSED_RUN_FIXTURES, pauseAnswerProblems } from '@archon/workflows/test-utils';
import { attentionItemLines, type AttentionItemDetail } from './workflow-attention-text';
import { formatWaitOutcome } from './workflow-inspect';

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

describe.each(PAUSED_RUN_FIXTURES.map(({ name, run }) => [name, run] as const))(
  '%s',
  (_name, run) => {
    test.each(SURFACES)('%s renders the answer through the owner', (_surface, render) => {
      expect(pauseAnswerProblems(render(run), run)).toEqual([]);
    });

    test('every choice printed is one the engine accepts', () => {
      const attention = pause(run);
      const ids =
        attention.kind === 'awaiting_response'
          ? attention.decisions.map(d => d.id)
          : attention.options.map(o => o.id);
      expect(ids.length).toBeGreaterThan(0);
      for (const id of ids) {
        expect(pauseAnswerChoices(attention).some(c => c.command.includes(`--choose ${id}`))).toBe(
          true
        );
        expect(() => {
          assertResponseAccepted(run, id, 'because');
        }).not.toThrow();
      }
    });
  }
);
