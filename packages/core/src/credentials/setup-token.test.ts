// @archon-test-isolated
import { mock, describe, test, expect, beforeEach } from 'bun:test';
import { createMockQuery, mockPostgresDialect } from '../test/mocks/database';

process.env.TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);

// saveUserProviderKey runs for real (encrypting the token) against an inspectable query mock.
const mockQuery = createMockQuery();
const connection = await import('../db/connection');
mock.module('../db/connection', () => ({
  ...connection,
  pool: { query: mockQuery },
  getDialect: () => mockPostgresDialect,
}));

import { persistAnthropicSetupToken } from './setup-token';

describe('persistAnthropicSetupToken', () => {
  beforeEach(() => {
    mockQuery.mockClear();
  });

  test('rejects a blank token before any DB write', async () => {
    await expect(persistAnthropicSetupToken('user-1', '  \n')).rejects.toThrow(
      /Setup token must not be empty/
    );
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('stores any token text as an encrypted anthropic subscription labelled setup token', async () => {
    const result = await persistAnthropicSetupToken('user-1', '  not-a-known-prefix  ');
    expect(result).toEqual({ provider: 'anthropic', kind: 'oauth' });
    const params = mockQuery.mock.calls[0]?.[1] as unknown[];
    expect(params.slice(1, 4)).toEqual(['anthropic', 'oauth', null]);
    expect(params[4]).not.toContain('not-a-known-prefix');
    expect(params[5]).toBe('setup token');
  });
});
