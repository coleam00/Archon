import { expect, test } from 'bun:test';
import { ITEM_OPERATION_TEXT } from './item-operation-text';

const store = { getWorkflowRun: async () => null };
const item = { projectKey: 'acme/widgets', key: 'issue-1' };
const order = { id: 'item-2', projectKey: 'acme/widgets', key: 'order-1', title: null };

test('a clear that leaves priority through a work order names the order to clear it on', async () => {
  const clear = ITEM_OPERATION_TEXT.itemPriorityClear.text;
  expect(await clear({ item, priority: { own: false, inheritedFrom: [order] } }, store)).toBe(
    'Item issue-1 is still priority through order-1; clear it there.'
  );
  expect(await clear({ item, priority: null }, store)).toBe('Item issue-1 has no priority.');
});
