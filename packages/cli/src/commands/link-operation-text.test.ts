import { expect, test } from 'bun:test';
import { LINK_OPERATION_TEXT } from './link-operation-text';

const store = {
  getWorkflowRun: async () => null,
  listQueuedStartsOffHosts: async () => [],
  getProjectByKey: async () => null,
};
const act = {
  at: '2026-12-15T10:00:00.000Z',
  via: 'cli' as const,
  by: null,
  byProof: null,
  fromRun: null,
};
const item = (key: string) => ({
  id: `id-${key}`,
  projectKey: 'acme/widgets',
  key,
});
const link = {
  id: 'link-1',
  kind: 'part_of' as const,
  from: item('issue-1'),
  to: item('WO-1'),
  ...act,
  ended: null,
};

test('a record says whether the link is new, and what it says', async () => {
  const { text } = LINK_OPERATION_TEXT.linkRecord;
  expect(await text({ link, created: true }, store)).toBe(
    'Link link-1 recorded: issue-1 part_of WO-1.'
  );
  expect(await text({ link, created: false }, store)).toBe(
    'Link link-1 already recorded: issue-1 part_of WO-1.'
  );
});

test('an end names the link it ended', async () => {
  expect(
    await LINK_OPERATION_TEXT.linkWithdraw.text({ link: { ...link, ended: act } }, store)
  ).toBe('Link link-1 ended: issue-1 part_of WO-1.');
});
