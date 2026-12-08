import { describe, expect, test } from 'bun:test';
import { tokenReachFor } from './token-reach';

describe('tokenReachFor', () => {
  const settings = {
    tokenRepositories: { 'Acme/Factory': ['acme/widgets', 'partner/*'] },
  };

  test('a project without an entry reaches only its own repository', () => {
    expect(tokenReachFor(undefined, 'acme', 'factory')).toEqual([]);
    expect(tokenReachFor(settings, 'acme', 'unlisted')).toEqual([]);
  });

  test('finds the entry whatever the case of the project name, reading owner/* as an owner', () => {
    expect(tokenReachFor(settings, 'ACME', 'factory')).toEqual([
      { kind: 'repository', owner: 'acme', repo: 'widgets' },
      { kind: 'owner', owner: 'partner' },
    ]);
  });
});
