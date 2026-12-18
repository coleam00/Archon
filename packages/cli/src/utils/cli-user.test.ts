import { describe, expect, test } from 'bun:test';
import { installOperatorId, installOperatorName } from '@archon/core/operations/operator-identity';
import { requireCliUserId } from './cli-user';

describe('installOperatorId', () => {
  test('prefers ARCHON_USER_ID, then USER, then USERNAME', () => {
    expect(installOperatorId({ ARCHON_USER_ID: 'explicit', USER: 'user', USERNAME: 'name' })).toBe(
      'explicit'
    );
    expect(installOperatorId({ USER: 'user', USERNAME: 'name' })).toBe('user');
    expect(installOperatorId({ USERNAME: 'name' })).toBe('name');
  });

  test('installOperatorName falls back to operator when no identity is set', () => {
    expect(installOperatorName({ ARCHON_USER_ID: 'explicit', USER: 'user' })).toBe('explicit');
    expect(installOperatorName({})).toBe('operator');
    expect(installOperatorName({ ARCHON_USER_ID: ' ', USER: '', USERNAME: ' ' })).toBe('operator');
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
