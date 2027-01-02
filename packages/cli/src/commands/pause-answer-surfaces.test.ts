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
import { rowNeeds } from '@archon/workflows/run-needs';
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
  workflowStoreDouble,
} from '@archon/workflows/test-utils';
import { attentionItemLines, type AttentionItemDetail } from './workflow-attention-text';
import { createInMemoryWorkflowHostStore } from '../test-support/workflow-store';
import { waitOutcomeText } from './workflow-inspect';
import type { RunNeedsReaders } from './workflow-run-needs';

function pause(run: WorkflowRun) {
  const attention = runAttention(run);
  if (attention?.kind !== 'attention')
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

/** What `workflow wait` prints of `run`, on a host whose store holds its row alone. */
function waitText(run: WorkflowRun): Promise<string> {
  const records = createInMemoryWorkflowHostStore();
  const store = workflowStoreDouble({
    getWorkflowRun: async id => (id === run.id ? run : null),
    getProjectIdentity: async () => null,
  });
  const host = { deps: { store }, records } as unknown as RunNeedsReaders;
  return waitOutcomeText(host, run.id, { kind: 'attention', attention: pause(run) });
}

const SURFACES: [string, (run: WorkflowRun) => string | Promise<string>][] = [
  [
    'chat prompt',
    run => formatPausedGateSection({ run, needs: rowNeeds(run), surface: CLI_WORKFLOW_SURFACE }),
  ],
  ['attention list', run => queueItemText(run, 'brief')],
  ['attention read', run => queueItemText(run, 'full')],
  ['workflow wait', waitText],
  ['item tracker', run => renderQuestion(run, pause(run)).body],
];

describe.each(PAUSED_RUN_FIXTURES.map(fixture => [fixture.name, fixture] as const))(
  '%s',
  (_name, fixture) => {
    const { run } = fixture;

    test.each(SURFACES)(
      "%s prints exactly its answers by its ref, and a wait's choices fit its form",
      async (_surface, render) => {
        const text = await render(run);
        expect(pauseAnswerProblems(text, fixture)).toEqual([]);
        // A wait's form is checked by the engine's own answer validation; a gate's decisions
        // are the fixture's, checked by `pauseAnswerProblems` above.
        if (runAttention(run)?.kind !== 'attention') return;
        for (const { answer } of printedAnswers(text)) {
          if (answer.startsWith('--')) continue;
          expect(() =>
            attentionAnswerFor(run, assertAnswerable(run), { choose: [answer], text: 'because' })
          ).not.toThrow();
        }
      }
    );

    test.each(SURFACES)('%s prints what the owner returns', async (_surface, render) => {
      const lines = spyOn(owner, 'pauseAnswerLines').mockReturnValue([OWNER_SENTINEL]);
      const commands = spyOn(owner, 'pauseAnswerCommands').mockReturnValue([
        { label: OWNER_SENTINEL, command: OWNER_SENTINEL },
      ]);
      try {
        const text = await render(run);
        expect(text).toContain(OWNER_SENTINEL);
        expect(printedAnswers(text)).toEqual([]);
      } finally {
        lines.mockRestore();
        commands.mockRestore();
      }
    });
  }
);
