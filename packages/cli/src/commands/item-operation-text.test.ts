import { expect, test } from 'bun:test';
import { ITEM_OPERATION_TEXT } from './item-operation-text';

const store = { getWorkflowRun: async () => null, listQueuedStartsOffHosts: async () => [] };
const item = { projectKey: 'acme/widgets', key: 'issue-1' };
const order = { id: 'item-2', projectKey: 'acme/widgets', key: 'order-1', title: null };

test('a withdrawal that leaves priority through a work order names the order to withdraw it on', async () => {
  const withdraw = ITEM_OPERATION_TEXT.itemPriorityWithdraw.text;
  expect(await withdraw({ item, priority: { own: false, inheritedFrom: [order] } }, store)).toBe(
    'Item issue-1 is still priority through order-1; withdraw it there.'
  );
  expect(await withdraw({ item, priority: null }, store)).toBe('Item issue-1 has no priority.');
});
