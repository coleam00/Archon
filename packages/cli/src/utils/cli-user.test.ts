import { describe, expect, mock, spyOn, test } from 'bun:test';
import { installOperatorId } from '@archon/core/operations/operator-identity';
import { cliUserOrReport, requireCliUserId } from './cli-user';

describe('installOperatorId', () => {
  test('prefers ARCHON_USER_ID, then USER, then USERNAME', () => {
    expect(installOperatorId({ ARCHON_USER_ID: 'explicit', USER: 'user', USERNAME: 'name' })).toBe(
      'explicit'
    );
    expect(installOperatorId({ USER: 'user', USERNAME: 'name' })).toBe('user');
    expect(installOperatorId({ USERNAME: 'name' })).toBe('name');
  });
});

describe('requireCliUserId', () => {
  test('returns the first non-blank identity, trimmed', () => {
    expect(requireCliUserId({ ARCHON_USER_ID: 'alice ' })).toBe('alice');
    expect(requireCliUserId({ ARCHON_USER_ID: '   ', USER: 'bob' })).toBe('bob');
  });

  test('throws the one no-identity message when every source is unset or blank', () => {
    const message = 'Could not determine your CLI identity. Set ARCHON_USER_ID or $USER.';
    expect(() => requireCliUserId({})).toThrow(message);
    expect(() => requireCliUserId({ ARCHON_USER_ID: ' ', USER: '', USERNAME: '\t' })).toThrow(
      message
    );
  });
});

describe('cliUserOrReport', () => {
  test('prints the ai/auth wording and finds no user when there is no identity', async () => {
    const keys = ['ARCHON_USER_ID', 'USER', 'USERNAME'] as const;
    const saved = keys.map(key => process.env[key]);
    for (const key of keys) delete process.env[key];
    const errors = spyOn(console, 'error').mockImplementation(() => undefined);
    const findOrCreateUserByPlatformIdentity = mock(async () => ({ id: 'never' }));
    try {
      expect(await cliUserOrReport({ findOrCreateUserByPlatformIdentity })).toBeNull();
      expect(errors).toHaveBeenCalledWith(
        'Could not determine your CLI identity. Set ARCHON_USER_ID (or $USER).'
      );
      expect(findOrCreateUserByPlatformIdentity).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
      keys.forEach((key, i) => {
        const value = saved[i];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
    }
  });
});
