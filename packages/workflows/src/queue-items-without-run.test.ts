import { describe, expect, mock, test } from 'bun:test';
import { join } from 'node:path';
import { getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import { askQueueItem, noWakerItems } from './queue-items-without-run';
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
  const store = { getCodebase: async () => null };
  const sourceOf = (
    runs: WorkflowRun[],
    lastPass: string | null | undefined,
    kind: 'database' | 'files' = 'database'
  ) => ({
    absence: async () => (lastPass === undefined ? undefined : { lastPass }),
    due: mock(async (_now: Date) => runs),
    storeKind: async () => kind,
  });

  test("are one item for the install, naming each run with its project, the last pass and a waker's commands", async () => {
    const source = sourceOf(
      [dueRun('a', 'web'), dueRun('b', 'api'), dueRun('c', 'web'), dueRun('d', null)],
      '2026-12-01T00:00:00.000Z'
    );
    const items = await noWakerItems(store, source, now);
    expect(source.due).toHaveBeenCalledWith(now);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'no_waker',
      ref: 'no-waker',
      project: null,
      lastPass: '2026-12-01T00:00:00.000Z',
      wakeWith: ['archon workflow wake schedule install', 'archon serve'],
    });
    expect(
      items[0]?.continuations.map(due => [due.runId, due.workflow, due.project?.key ?? null])
    ).toEqual([
      ['a', 'wf-a', '_cwd/web'],
      ['b', 'wf-b', '_cwd/api'],
      ['c', 'wf-c', '_cwd/web'],
      ['d', 'wf-d', null],
    ]);
  });

  test('offer only the wake job on the file store, which no server serves', async () => {
    const [item] = await noWakerItems(store, sourceOf([dueRun('a', 'web')], null, 'files'), now);
    expect(item?.wakeWith).toEqual(['archon workflow wake schedule install']);
  });

  test('are none while a waker may pass, without reading what is due, or when nothing is due', async () => {
    const passing = sourceOf([dueRun('a', 'web')], undefined);
    expect(await noWakerItems(store, passing, now)).toEqual([]);
    expect(passing.due).not.toHaveBeenCalled();
    expect(await noWakerItems(store, sourceOf([], null), now)).toEqual([]);
  });
});
