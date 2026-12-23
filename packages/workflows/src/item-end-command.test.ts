import { expect, test } from 'bun:test';
import { endItemCommand } from './item-end-command';

test('ending an item names a registered project by id, since its key can be another name', () => {
  const item = { projectKey: 'acme/web', key: 'issue-7' };
  const renamed = { key: 'acme/web', codebaseId: 'cb-1', name: 'acme/renamed' };
  expect(endItemCommand(item, renamed)).toStartWith(
    'archon item end --project cb-1 --item issue-7 '
  );
  expect(endItemCommand(item, { ...renamed, codebaseId: null })).toContain('--project acme/web ');
  expect(endItemCommand(item, null)).toContain('--project acme/web ');
});
