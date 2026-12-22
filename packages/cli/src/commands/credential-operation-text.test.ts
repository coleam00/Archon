import { expect, test } from 'bun:test';
import { CREDENTIAL_OPERATION_TEXT } from './credential-operation-text';
import { operationTextStore } from '../test-support/operation-text-store';

const store = operationTextStore({
  getProjectByKey: async () => ({ id: 'cb-1', name: 'acme/renamed' }),
});
const cleared = { vendor: 'anthropic', default: null, previous: 'team' };

test('credential use names a renamed project by its current name', async () => {
  const { text } = CREDENTIAL_OPERATION_TEXT.credentialUse;
  expect(await text({ ...cleared, projectKey: 'acme/widgets' }, store)).toBe(
    "Cleared the default anthropic credential of project acme/renamed (was 'team')."
  );
  expect(await text({ ...cleared, projectKey: null }, store)).toContain('of the install');
});
