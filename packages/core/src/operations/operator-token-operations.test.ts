import { expect, mock, test } from 'bun:test';
import { invokeOperation } from './operation';
import { operatorOperations } from './operator-operations';

test('a chat cannot create an operator token, and nothing is created', async () => {
  const createOperatorToken = mock(async () => {
    throw new Error('a chat must not reach the store');
  });
  const deps = {
    roleOf: async () => undefined,
    operatorTokens: {
      createOperatorToken,
      listOperatorTokens: async () => [],
      revokeOperatorToken: async () => false,
    },
  };
  expect(
    await invokeOperation(
      operatorOperations.operatorTokenCreate,
      deps,
      { name: 'agent' },
      { kind: 'operator' },
      'chat_tool'
    )
  ).toMatchObject({ ok: false, refusal: { code: 'surface_unsupported' } });
  expect(createOperatorToken).not.toHaveBeenCalled();
});
