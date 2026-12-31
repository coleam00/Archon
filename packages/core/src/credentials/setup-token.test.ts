// @archon-test-isolated
import { mock, describe, test, expect, beforeEach } from 'bun:test';
import type { MessageChunk, SendQueryOptions } from '@archon/providers';
import { createMockQuery } from '../test/mocks/database';
import { postgresDialect } from '../db/adapters/postgres';

process.env.TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);

// saveCredential runs for real (encrypting the token) against an inspectable query mock.
const mockQuery = createMockQuery();
const connection = await import('../db/connection');
mock.module('../db/connection', () => ({
  ...connection,
  pool: { query: mockQuery },
  getDialect: () => postgresDialect,
}));

// The import probe is one Claude turn; its result chunk is what the vendor answered.
let probeResult: MessageChunk = { type: 'result' };
const sendQuery = mock(async function* (
  _prompt: string,
  _cwd: string,
  _resume: string | undefined,
  _options: SendQueryOptions
): AsyncGenerator<MessageChunk> {
  yield probeResult;
});
const getAgentProvider = mock((_provider: string) => ({ sendQuery }));
const providerAdmission = await import('../services/provider-admission');
mock.module('../services/provider-admission', () => ({
  ...providerAdmission,
  getAgentProvider,
}));

import { buildRequestSubprocessEnv } from '@archon/providers/claude/provider';
import { persistAnthropicSetupToken } from './setup-token';
import { InvalidProviderKeyError } from './connect-service';

describe('persistAnthropicSetupToken', () => {
  beforeEach(() => {
    mockQuery.mockClear();
    sendQuery.mockClear();
    getAgentProvider.mockClear();
    probeResult = { type: 'result' };
  });

  test('rejects a blank token before the probe and any DB write', async () => {
    await expect(persistAnthropicSetupToken('work', '  \n')).rejects.toThrow(
      /Setup token must not be empty/
    );
    expect(sendQuery).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('rejects an invalid credential name before the probe and any DB write', async () => {
    await expect(persistAnthropicSetupToken('Work Account', 'tok')).rejects.toBeInstanceOf(
      InvalidProviderKeyError
    );
    expect(sendQuery).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('probes the token with one Claude turn, then stores any token text encrypted', async () => {
    const result = await persistAnthropicSetupToken('work', '  not-a-known-prefix  ');
    expect(result).toEqual({ vendor: 'anthropic', name: 'work', kind: 'oauth' });
    expect(getAgentProvider.mock.calls).toEqual([['claude']]);
    expect(sendQuery).toHaveBeenCalledTimes(1);
    const params = mockQuery.mock.calls[0]?.[1] as unknown[];
    // params: [vendor, name, kind, api_key_encrypted, oauth_creds_encrypted]
    expect(params.slice(0, 4)).toEqual(['anthropic', 'work', 'oauth', null]);
    expect(typeof params[4]).toBe('string');
    expect(params[4]).not.toContain('not-a-known-prefix');
  });

  test('the probe reaches Anthropic with the token, past a gateway configured on the host', async () => {
    const hostBaseUrl = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = 'http://gateway.invalid';
    try {
      await persistAnthropicSetupToken('work', 'tok');
      const options = sendQuery.mock.calls[0]?.[3];
      // The env the Claude provider hands its subprocess for these request options.
      const env = buildRequestSubprocessEnv(options);
      expect(env.ANTHROPIC_BASE_URL).toBe('https://api.anthropic.com');
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('tok');
      // Delivered as a run delivers a user credential: it replaces every host Claude login.
      expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe('1');
      // No settings files, whose `env` block could point Claude elsewhere.
      expect(options?.nodeConfig?.settingSources).toEqual([]);
    } finally {
      if (hostBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = hostBaseUrl;
    }
  });

  test('an account at its usage limit still accepted the token, so it is stored', async () => {
    probeResult = {
      type: 'result',
      isError: true,
      failure: { class: 'quota_exhausted', evidence: 'usage limit reached' },
    };
    await persistAnthropicSetupToken('work', 'tok');
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['auth', 'HTTP 401 for tok', InvalidProviderKeyError, /Anthropic rejected the setup token/],
    ['transient', 'connection reset', Error, /Could not check the setup token/],
  ] as const)(
    'a %s probe failure stores nothing',
    async (failureClass, evidence, type, message) => {
      probeResult = { type: 'result', isError: true, failure: { class: failureClass, evidence } };
      const attempt = persistAnthropicSetupToken('work', 'tok');
      await expect(attempt).rejects.toBeInstanceOf(type);
      await expect(attempt).rejects.toThrow(message);
      await expect(attempt).rejects.not.toThrow(/for tok/);
      expect(mockQuery).not.toHaveBeenCalled();
    }
  );
});
