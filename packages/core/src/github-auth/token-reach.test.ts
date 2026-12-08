import { describe, expect, test } from 'bun:test';
import { reachAllows, tokenReachFor } from './token-reach';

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

describe('reachAllows', () => {
  const project = { owner: 'Acme', repo: 'Factory' };
  const reach = [
    { kind: 'repository' as const, owner: 'acme', repo: 'widgets' },
    { kind: 'owner' as const, owner: 'Partner' },
  ];

  test.each([
    ['its own repository, in any case', 'ACME', 'factory', true],
    ['a listed repository, in any case', 'Acme', 'WIDGETS', true],
    ['any repository of an owner/* owner', 'partner', 'anything', true],
    ['an unlisted repository of its own owner', 'acme', 'secrets', false],
    ['a repository of an unlisted owner', 'other', 'widgets', false],
  ])('%s: %s/%s is %p', (_case, owner, repo, allowed) => {
    expect(reachAllows(project, reach, { owner, repo })).toBe(allowed);
  });
});
