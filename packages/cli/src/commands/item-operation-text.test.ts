import { expect, test } from 'bun:test';
import { ITEM_OPERATION_TEXT } from './item-operation-text';
import { operationTextStore } from '../test-support/operation-text-store';

const store = operationTextStore();
const item = { projectKey: 'acme/widgets', key: 'issue-1' };
const order = { id: 'item-2', projectKey: 'acme/widgets', key: 'order-1', title: null };

test('a withdrawal that leaves priority through a work order names the order to withdraw it on', async () => {
  const withdraw = ITEM_OPERATION_TEXT.itemPriorityWithdraw.text;
  expect(await withdraw({ item, priority: { own: false, inheritedFrom: [order] } }, store)).toBe(
    'Item issue-1 is still priority through order-1; withdraw it there.'
  );
  expect(await withdraw({ item, priority: null }, store)).toBe('Item issue-1 has no priority.');
});

test('the item list says each item its own state, its run and what it waits on', async () => {
  const list = ITEM_OPERATION_TEXT.itemList.text;
  const totals = { running: 0, waiting: 1, queued: 0, failed: 0, stopped: 1, done: 3, resting: 0 };
  const run = {
    id: 'run-1',
    workflow: 'build',
    pack: null,
    status: 'completed' as const,
    outcome: 'built',
    startedAt: '2026-12-01T10:00:00.000Z',
    completedAt: '2026-12-01T11:00:00.000Z',
    cancelledByNode: null,
  };
  const ref = { id: 'item-4', projectKey: 'acme/widgets', key: '#4', title: 'Add dark mode' };
  const text = await list(
    {
      states: ['waiting', 'stopped'],
      items: [
        {
          item: ref,
          priority: { own: false, inheritedFrom: [order] },
          standing: { runId: 'run-1', state: 'waiting', pack: null },
          run,
          pullRequest: null,
          waitsOn: [{ on: 'attention', kind: 'ask', ref: 'ask-1', text: 'Keep the flag?' }],
          degraded: [],
        },
        {
          item: { ...ref, id: 'item-2', key: '#2', title: null },
          priority: null,
          standing: { runId: null, state: 'stopped', pack: null },
          run: null,
          pullRequest: null,
          waitsOn: [],
          degraded: [],
        },
      ],
      totals,
    },
    store
  );
  expect(text).toBe(
    [
      'Items standing waiting, stopped:',
      '',
      'waiting  #4: Add dark mode',
      '  priority (part_of order-1)',
      '  run run-1  build  completed (built), ended 2026-12-01T11:00Z',
      '  attention ask-1: Keep the flag?',
      '',
      'stopped  #2',
      '',
      'In the project: waiting 1, stopped 1, done 3',
    ].join('\n')
  );
  expect(
    await list({ states: ['waiting'], items: [], totals: { ...totals, waiting: 0 } }, store)
  ).toBe('Items standing waiting:\n  none\n\nIn the project: stopped 1, done 3');
});
