import { describe, expect, test } from 'bun:test';
import { tokenReachFor } from './token-reach';

describe('tokenReachFor', () => {
  const settings = {
    tokenRepositories: {
      'Acme/Factory': ['acme/widgets', 'other/docs'],
      'acme/tools': 'installation' as const,
    },
  };

  test('a project without an entry reaches only its own repository', () => {
    expect(tokenReachFor(undefined, 'acme', 'factory')).toEqual([]);
    expect(tokenReachFor(settings, 'acme', 'unlisted')).toEqual([]);
  });

  test('finds the entry whatever the case of the project name', () => {
    expect(tokenReachFor(settings, 'acme', 'factory')).toEqual([
      { owner: 'acme', repo: 'widgets' },
      { owner: 'other', repo: 'docs' },
    ]);
  });

  test('installation passes through', () => {
    expect(tokenReachFor(settings, 'ACME', 'tools')).toBe('installation');
  });
});
