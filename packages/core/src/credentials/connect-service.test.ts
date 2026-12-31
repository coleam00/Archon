// @archon-test-isolated
import { mock, describe, test, expect, beforeEach } from 'bun:test';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';
import { createMockQuery } from '../test/mocks/database';
import { postgresDialect } from '../db/adapters/postgres';

process.env.TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);

// Connect-time validation derives the vendor catalog from the provider
// registry (#1955) — bootstrap it like process entrypoints do.
registerBuiltinProviders();
registerCommunityProviders();

// Mirror the store test harness: mock the DB connection so saveCredential
// runs for real (encrypting the key) against an inspectable query mock.
const mockQuery = createMockQuery();
mock.module('../db/connection', () => ({
  pool: { query: mockQuery },
  getDialect: () => postgresDialect,
  getDatabase: () => {
    throw new Error('getDatabase is not used by a credential save');
  },
}));

import {
  InvalidProviderKeyError,
  persistProviderApiKey,
  persistProviderOAuth,
} from './connect-service';

describe('persistProviderApiKey', () => {
  beforeEach(() => {
    mockQuery.mockClear();
  });

  test('rejects a blank API key before any DB write', async () => {
    await expect(persistProviderApiKey('claude', 'work', '   ')).rejects.toThrow(
      /API key must not be empty/
    );
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('rejects an unknown provider with an actionable message (no DB write)', async () => {
    await expect(persistProviderApiKey('bogus', 'work', 'sk-x')).rejects.toThrow(
      /Unknown provider 'bogus'\. Known: /
    );
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('rejects a name the CLI could not quote back (no DB write)', async () => {
    for (const name of ['', 'Work', 'my key', '-work', 'a'.repeat(65)]) {
      await expect(persistProviderApiKey('openrouter', name, 'sk-x')).rejects.toBeInstanceOf(
        InvalidProviderKeyError
      );
    }
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('stores a trimmed, encrypted key under its name and returns secret-free metadata', async () => {
    const result = await persistProviderApiKey('openrouter', 'personal', '  sk-or-plaintext  ');
    expect(result).toEqual({ vendor: 'openrouter', name: 'personal', kind: 'api_key' });
    expect(mockQuery).toHaveBeenCalledTimes(1);
    // params: [vendor, name, kind, api_key_encrypted, oauth_creds_encrypted]
    const params = mockQuery.mock.calls[0]?.[1] as unknown[];
    expect(params[0]).toBe('openrouter');
    expect(params[1]).toBe('personal');
    expect(params[2]).toBe('api_key');
    expect(typeof params[3]).toBe('string');
    expect(params[3]).not.toBe('sk-or-plaintext'); // ciphertext, not plaintext
    expect(params[3]).not.toBe('  sk-or-plaintext  ');
    expect(params[4]).toBeNull(); // no oauth blob
  });

  test('stores a legacy id under its vendor id', async () => {
    const result = await persistProviderApiKey('claude', 'work', 'sk-ant');
    expect(result.vendor).toBe('anthropic'); // legacy 'claude' stored vendor-keyed (#1955)
    const params = mockQuery.mock.calls[0]?.[1] as unknown[];
    expect(params[0]).toBe('anthropic');
  });
});

describe('persistProviderOAuth', () => {
  beforeEach(() => {
    mockQuery.mockClear();
  });

  test('rejects a non-subscription provider (no DB write)', async () => {
    await expect(persistProviderOAuth('openrouter', 'work', { access: 'x' })).rejects.toThrow(
      /does not support subscription login/
    );
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('rejects an invalid name (no DB write)', async () => {
    await expect(persistProviderOAuth('claude', 'Work Account', { access: 'x' })).rejects.toThrow(
      /Credential name 'Work Account' is not valid/
    );
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('stores an encrypted oauth blob for a subscription provider (vendor-keyed)', async () => {
    const result = await persistProviderOAuth('claude', 'work', {
      access: 'a',
      refresh: 'r',
      expires: 123,
    });
    expect(result).toEqual({ vendor: 'anthropic', name: 'work', kind: 'oauth' });
    expect(mockQuery).toHaveBeenCalledTimes(1);
    // params: [vendor, name, kind, api_key_encrypted, oauth_creds_encrypted]
    const params = mockQuery.mock.calls[0]?.[1] as unknown[];
    expect(params[0]).toBe('anthropic');
    expect(params[1]).toBe('work');
    expect(params[2]).toBe('oauth');
    expect(params[3]).toBeNull(); // no api key
    expect(typeof params[4]).toBe('string'); // encrypted oauth blob
    expect(params[4]).not.toContain('access'); // ciphertext, not plaintext JSON
  });
});
