import { expect, test } from 'bun:test';
import { RULING_OPERATION_TEXT } from './ruling-operation-text';
import { operationTextStore } from '../test-support/operation-text-store';

const store = operationTextStore({
  getProjectByKey: async () => ({ id: 'cb-1', name: 'acme/renamed' }),
});
const act = { via: 'cli' as const, by: null, byProof: null, fromRun: null };
const ruling = {
  kind: 'ruling' as const,
  id: 'ruling-1',
  text: 'Keep it behind a flag.',
  at: '2026-12-15T10:00:00.000Z',
  ...act,
  withdrawn: null,
};
const item = { projectKey: 'acme/widgets', key: 'issue-1' };
const unreached = [
  {
    phase: 'queued' as const,
    startId: 'request-1',
    requestId: 'request-1',
    workflow: 'build',
    receivedAt: '2026-12-15T10:30:00.000Z',
  },
];

test('a record says a waiting start runs without the ruling', async () => {
  const text = await RULING_OPERATION_TEXT.rulingRecord.text({ ruling, item, unreached }, store);
  expect(text).toContain('runs without it:');
  expect(text).toContain('`archon start withdraw --start request-1` stops it');
  expect(text).not.toContain('Keep it behind a flag.');
});

test('a withdrawal says a waiting start runs with the withdrawn ruling, never without it', async () => {
  const withdrawn = { ...ruling, withdrawn: { at: '2026-12-15T11:00:00.000Z', ...act } };
  const text = await RULING_OPERATION_TEXT.rulingWithdraw.text(
    { ruling: withdrawn, item, unreached },
    store
  );
  expect(text).toContain('runs with the withdrawn ruling still in them:');
  expect(text).not.toContain('runs without it');
  expect(
    await RULING_OPERATION_TEXT.rulingWithdraw.text(
      { ruling: withdrawn, item, unreached: [] },
      store
    )
  ).toContain('No start waiting on the item was caused while it stood.');
});

test('a ruling names the project by its current name, and its command by id', async () => {
  const start = {
    phase: 'unprepared' as const,
    startId: 'start-1',
    receiptId: 'receipt-1',
    bindingId: 'build',
    workflow: 'build',
    receivedAt: '2026-12-15T10:30:00.000Z',
  };
  const result = { ruling, item, unreached: [start] };
  const text = await RULING_OPERATION_TEXT.rulingRecord.text(result, store);
  expect(text).toContain('recorded on item issue-1 of project acme/renamed.');
  expect(text).toContain('`archon start withdraw --start start-1` stops it');
  expect(text).toContain('`archon hold set --project cb-1 --item issue-1`');
  const unregistered = { ...store, getProjectByKey: async () => null };
  const removed = await RULING_OPERATION_TEXT.rulingRecord.text(result, unregistered);
  expect(removed).toContain('of project acme/widgets.');
  expect(removed).toContain('--project acme/widgets --item issue-1');
});
