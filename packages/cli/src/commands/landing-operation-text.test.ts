import { expect, test } from 'bun:test';
import { LANDING_OPERATION_TEXT } from './landing-operation-text';
import { operationTextStore } from '../test-support/operation-text-store';

const store = operationTextStore({
  getProjectByKey: async () => ({ id: 'cb-1', name: 'acme/renamed' }),
});
const landing = { branch: 'feat/x', recordedAt: '2026-12-15T10:00:00.000Z', fromRun: null };
const item = { projectKey: 'acme/widgets', key: 'issue-1' };
const text = LANDING_OPERATION_TEXT.landingRecord.text;

test('a landing says what creating the branch did before the branch the item lands on', async () => {
  expect(await text({ landing, item, create: null }, store)).toBe(
    'Item issue-1 of project acme/renamed lands on feat/x.'
  );
  expect(
    await text(
      { landing, item, create: { remote: 'origin', status: 'created', commit: 'a'.repeat(40) } },
      store
    )
  ).toBe(
    'Created feat/x on origin (aaaaaaaaaaaa). Item issue-1 of project acme/renamed lands on feat/x.'
  );
  expect(await text({ landing, item, create: { remote: 'origin', status: 'exists' } }, store)).toBe(
    'feat/x already exists on origin; left as it is. Item issue-1 of project acme/renamed lands on feat/x.'
  );
});
