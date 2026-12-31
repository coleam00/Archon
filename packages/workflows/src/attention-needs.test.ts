import { expect, test } from 'bun:test';
import {
  attentionWatchReader,
  type AttentionNeeds,
  type AttentionWatchLevel,
  type ClassifiedAttentionStreamLine,
} from './attention-needs';
import type { AttentionStreamLine } from './attention-watch';
import { workflowEventCursor } from './store';

test('every line type has a needs, and each level shows its lines and the close of an item it showed', () => {
  const cursor = workflowEventCursor('c');
  const run = { cursor, project: null, runId: 'r', workflow: 'ci', parentRunId: null };
  const terminal = { type: 'terminal', ...run, outcome: null, cause: null } as const;
  // The lines that close the ask: they name it by the ref it was shown with.
  const closed = { ...run, ref: 'r:o', occurrence: 'o' };
  const resolved = { type: 'resolved', ...closed, reason: 'withdrawn' } as const;
  // The close of a usage-limit wait when its run resumes.
  const limitEnded = { ...resolved, ref: 'r', occurrence: null } as const;
  const item = { project: null, priority: false, revision: 1, labels: {}, pausedAt: null };
  const held = {
    id: 'r',
    workflow: 'ci',
    parentRunId: null,
    fanOut: null,
    context: { artifactsDir: null, transcript: null, workingPath: null, branch: null },
    node: 'ask',
  };
  const opened: AttentionStreamLine = {
    type: 'attention',
    cursor,
    snapshot: false,
    project: null,
    workflow: 'ci',
    parentRunId: null,
    item: {
      ...item,
      kind: 'ask',
      ref: 'r:o',
      run: { ...held, occurrence: 'o' },
      message: 'Go?',
      form: 'message',
      options: [],
    },
  };
  const limited: AttentionStreamLine = {
    ...opened,
    item: {
      ...item,
      kind: 'usage_limit',
      ref: 'r',
      run: held,
      resetAt: '2026-01-01T00:00:00.000Z',
    },
  };
  const unreadable: AttentionStreamLine = {
    ...opened,
    item: {
      ...item,
      kind: 'unreadable',
      ref: 'r',
      run: held,
      reason: 'paused_without_wait',
      detail: 'd',
    },
  };
  // One stream in order: a usage-limit wait opens and closes, the close of an ask never
  // shown, then an ask opens and closes, then an unreadable item is replaced by a
  // usage-limit wait. The third field marks a line that asks nothing and that every level
  // shows: the close of a shown item, and the watch reading again.
  const stream: [AttentionStreamLine, AttentionNeeds, 'shown'?][] = [
    [{ type: 'ready', cursor }, 'nothing'],
    [{ type: 'bookmark', cursor }, 'nothing'],
    [limited, 'look'],
    [limitEnded, 'nothing', 'shown'],
    [resolved, 'nothing'],
    [opened, 'answer'],
    [resolved, 'nothing', 'shown'],
    [opened, 'answer'],
    [{ type: 'unmatched', ...closed, revision: 2 }, 'nothing', 'shown'],
    [unreadable, 'look'],
    [limited, 'look'],
    [{ type: 'unmatched', ...closed, revision: 2 }, 'nothing'],
    [{ type: 'resumed', ...run, status: 'running' }, 'nothing'],
    [
      {
        type: 'notice',
        ...run,
        at: '2026-01-01T00:00:00.000Z',
        node: 'merge',
        text: 'Merged pull request 7',
        labels: { kind: 'merged' },
      },
      'nothing',
    ],
    [{ ...terminal, status: 'completed' }, 'nothing'],
    [{ ...terminal, status: 'cancelled' }, 'nothing'],
    [{ ...terminal, status: 'failed' }, 'look'],
    [{ ...terminal, status: 'completed', outcome: 'failed' }, 'look'],
    [{ type: 'owner_lost', ...run, observedStatus: 'running' }, 'look'],
    [{ type: 'degraded', reason: 'run_unreadable', cursor }, 'look'],
    [{ type: 'degraded', reason: 'not_reading' }, 'look'],
    [{ type: 'reading', cursor }, 'nothing', 'shown'],
    [{ type: 'error', error: 'cursor_invalid' }, 'look'],
  ];
  const all = stream.map(([line, needs]) => ({ ...line, needs }));
  const shown = (level: AttentionWatchLevel): ClassifiedAttentionStreamLine[] => {
    const read = attentionWatchReader(level);
    return stream.flatMap(([line]) => read(line) ?? []);
  };
  expect(shown('protocol')).toEqual(all);
  expect(shown('quiet')).toEqual(
    all.filter((line, index) => line.needs !== 'nothing' || stream[index]?.[2] === 'shown')
  );
  expect(shown('notices')).toEqual(
    all.filter(line => line.type !== 'ready' && line.type !== 'bookmark')
  );

  // A stream resumed from a cursor did not see what the earlier one showed.
  expect(attentionWatchReader('quiet', { resumed: true })(resolved)).toEqual({
    ...resolved,
    needs: 'nothing',
  });
  expect(attentionWatchReader('quiet')(resolved)).toBeUndefined();
});
