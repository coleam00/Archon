import { describe, expect, test } from 'bun:test';
import { requireCliUserId } from './cli-user';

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
