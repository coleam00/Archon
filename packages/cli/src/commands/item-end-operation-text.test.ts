import { expect, test } from 'bun:test';
import { ITEM_END_OPERATION_TEXT } from './item-end-operation-text';
import { operationTextStore } from '../test-support/operation-text-store';

const store = operationTextStore({
  getProjectByKey: async () => ({ id: 'cb-1', name: 'acme/renamed' }),
});
const end = {
  kind: 'ended' as const,
  id: 'end-1',
  reason: 'A duplicate of issue-2.',
  at: '2026-12-15T10:00:00.000Z',
  via: 'cli' as const,
  by: { declared: 'ops' },
  byProof: 'declared' as const,
  fromRun: null,
};
const item = { projectKey: 'acme/widgets', key: 'issue-1' };

test('an end names the refused starts that leave attention, and never repeats its reason', async () => {
  const text = await ITEM_END_OPERATION_TEXT.itemEnd.text(
    {
      end,
      item,
      refusedStarts: [
        {
          ref: 'refused:receipt-1:build',
          startId: 'start-1',
          receiptId: 'receipt-1',
          bindingId: 'build',
          workflow: 'build',
          refusedAt: '2026-12-06T09:00:00.000Z',
        },
      ],
    },
    store
  );
  expect(text).toBe(
    [
      'Item issue-1 of project acme/renamed ended.',
      '1 refused start on it leaves attention while it stays ended:',
      '  refused:receipt-1:build: build, refused at 2026-12-06T09:00:00.000Z',
    ].join('\n')
  );
  expect(text).not.toContain('duplicate');
  expect(
    await ITEM_END_OPERATION_TEXT.itemEnd.text({ end, item, refusedStarts: [] }, store)
  ).toContain('No refused start on it.');
});
