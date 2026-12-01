import { describe, expect, mock, test } from 'bun:test';
import { join } from 'node:path';
import { getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import {
  askQueueItem,
  noWakerItems,
  NO_WAKER_LIST_LIMIT,
  type NoWakerItemStore,
} from './queue-items-without-run';
import type { StoredItemAsk } from './schemas/item-ask';
import type { WorkflowRun } from './schemas/workflow-run';

describe('an ask as a queue item', () => {
  test("carries each declared option's label, so Needs you shows the option's words", async () => {
    const stored: StoredItemAsk = {
      id: 'a1',
      itemId: 'item-1',
      runId: 'run-gone',
      workflowName: 'landgate',
      position: 0,
      ask: {
        question: 'Merge it?',
        context: 'Checks passed.',
        options: [
          { id: 'land', label: 'merge it', does: 'Merges it.', cost: 'None.' },
          { id: 'drop', does: 'Drops it.', cost: 'The work.' },
        ],
        recommendation: null,
        artifacts: [],
      },
      openedAt: '2026-06-03T10:00:00.000Z',
      closed: null,
    };
    const item = await askQueueItem(
      {
        getItem: async () => null,
        getItemPriority: async () => null,
        getWorkflowRun: async () => null,
        getCodebase: async () => null,
      },
      stored
    );
    expect(item.options.map(option => [option.id, option.label])).toEqual([
      ['land', 'merge it'],
      ['drop', undefined],
      ['other', 'Other'],
    ]);
  });
});

describe('due continuations no waker resumes', () => {
  const now = new Date('2026-12-02T12:00:00.000Z');
  const dueRun = (id: string, project: string | null): WorkflowRun => ({
    origin: null,
    id,
    workflow_name: `wf-${id}`,
    conversation_id: null,
    parent_conversation_id: null,
    codebase_id: null,
    status: 'paused',
    outcome: null,
    completed_outcome: null,
    user_message: '',
    metadata: {},
    active_phase_started_at: null,
    started_at: now,
    completed_at: null,
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: project === null ? null : join(getArchonWorkspacesPath(), '_cwd', project),
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
  });
  const storeOf = (runs: WorkflowRun[]) => {
    const listDueWorkflowContinuations = mock<NoWakerItemStore['listDueWorkflowContinuations']>(
      async () => runs
    );
    return { listDueWorkflowContinuations, getCodebase: async () => null };
  };

  test("are one item per project, naming each run, the last pass and a waker's commands", async () => {
    const store = storeOf([
      dueRun('a', 'web'),
      dueRun('b', 'api'),
      dueRun('c', 'web'),
      dueRun('d', null),
    ]);
    const items = await noWakerItems(
      store,
      async () => ({ lastPass: '2026-12-01T00:00:00.000Z' }),
      now
    );
    expect(store.listDueWorkflowContinuations).toHaveBeenCalledWith(now, NO_WAKER_LIST_LIMIT);
    expect(items.map(item => [item.ref, item.project?.key ?? null, item.continuations])).toEqual([
      [
        'no-waker:_cwd/web',
        '_cwd/web',
        [
          { runId: 'a', workflow: 'wf-a' },
          { runId: 'c', workflow: 'wf-c' },
        ],
      ],
      ['no-waker:_cwd/api', '_cwd/api', [{ runId: 'b', workflow: 'wf-b' }]],
      ['no-waker', null, [{ runId: 'd', workflow: 'wf-d' }]],
    ]);
    expect(items[0]).toMatchObject({
      kind: 'no_waker',
      lastPass: '2026-12-01T00:00:00.000Z',
      wakeWith: ['archon workflow wake schedule install', 'archon serve'],
    });
  });

  test('are none while a waker may pass, without reading what is due, or when nothing is due', async () => {
    const store = storeOf([dueRun('a', 'web')]);
    expect(await noWakerItems(store, async () => undefined, now)).toEqual([]);
    expect(store.listDueWorkflowContinuations).not.toHaveBeenCalled();
    expect(await noWakerItems(storeOf([]), async () => ({ lastPass: null }), now)).toEqual([]);
  });
});
