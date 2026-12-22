import { expect, test } from 'bun:test';
import { ITEM_RECORD_OPERATION_TEXT } from './item-record-operation-text';

const store = {
  getWorkflowRun: async () => null,
  listQueuedStartsOffHosts: async () => [],
  getProjectByKey: async () => null,
};
const merge = {
  change: 'https://example.test/pull/1',
  commit: null,
  at: '2026-12-15T10:00:00.000Z',
  recordedAt: '2026-12-15T10:01:00.000Z',
  via: 'cli',
  fromRun: null,
};

test('a repeated merge says the first one was kept, naming its change', async () => {
  const { text } = ITEM_RECORD_OPERATION_TEXT.itemMergeRecord;
  expect(await text({ merge, recorded: true }, store)).toBe(
    'Recorded the item as merged (https://example.test/pull/1).'
  );
  expect(await text({ merge, recorded: false }, store)).toBe(
    'The item was already recorded as merged (https://example.test/pull/1); kept that.'
  );
});
