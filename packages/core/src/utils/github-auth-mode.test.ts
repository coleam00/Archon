import { describe, expect, test } from 'bun:test';
import { RUN_GITHUB_IDENTITY_HANDOFF_ENV } from '@archon/paths/github-token-env';
import { selectGitHubAuthMode } from './github-auth-mode';

const app = {
  GITHUB_APP_ID: '123',
  GITHUB_APP_PRIVATE_KEY: 'test-key',
  WEBHOOK_SECRET: 'test-secret',
};

describe('selectGitHubAuthMode', () => {
  test.each([
    [
      { GITHUB_TOKEN: 'b', WEBHOOK_SECRET: 's' },
      { kind: 'pat', tokenKey: 'GITHUB_TOKEN' },
    ],
    [
      { GH_TOKEN: 'a', WEBHOOK_SECRET: 's' },
      { kind: 'pat', tokenKey: 'GH_TOKEN' },
    ],
    [
      { GH_TOKEN: 'a', GITHUB_TOKEN: 'b', WEBHOOK_SECRET: 's' },
      { kind: 'pat', tokenKey: 'GH_TOKEN' },
    ],
    [
      { GH_TOKEN: '', GITHUB_TOKEN: 'b', WEBHOOK_SECRET: 's' },
      { kind: 'pat', tokenKey: 'GITHUB_TOKEN' },
    ],
    [{ GH_TOKEN: 'a' }, { kind: 'none' }],
    [app, { kind: 'app' }],
    // A run's own token is its identity, not a second install credential (#6125).
    [{ ...app, GH_TOKEN: 'ghu_run', WORKFLOW_ID: 'run-1' }, { kind: 'app' }],
    [{ ...app, GITHUB_TOKEN: 'ghs_run', WORKFLOW_ID: 'run-1' }, { kind: 'app' }],
    [{ ...app, GH_TOKEN: 'ghu_run', [RUN_GITHUB_IDENTITY_HANDOFF_ENV]: '1' }, { kind: 'app' }],
    [{ GH_TOKEN: 'a', WEBHOOK_SECRET: 's', WORKFLOW_ID: 'run-1' }, { kind: 'none' }],
  ] as const)('%j selects %j', (env, expected) => {
    expect(selectGitHubAuthMode(env)).toEqual(expected);
  });

  test.each([
    [{ ...app, GITHUB_TOKEN: 'secret-github-value' }, 'GITHUB_TOKEN'],
    [{ ...app, GH_TOKEN: 'secret-gh-value' }, 'GH_TOKEN'],
    [{ GITHUB_APP_ID: '123', GH_TOKEN: 'secret-gh-value' }, 'GH_TOKEN'],
    [{ ...app, GH_TOKEN: 'secret-gh-value', GITHUB_TOKEN: 'secret-github-value' }, 'GH_TOKEN'],
    [
      { ...app, GH_TOKEN: 'secret-gh-value', [RUN_GITHUB_IDENTITY_HANDOFF_ENV]: 'true' },
      'GH_TOKEN',
    ],
  ] as const)('App credentials with %j conflict, naming %s', (env, key) => {
    const mode = selectGitHubAuthMode(env);
    if (mode.kind !== 'conflict') throw new Error(`expected a conflict, got ${mode.kind}`);
    expect(mode.message).toContain(`PAT mode (${key})`);
    expect(mode.message).not.toContain('secret-');
  });
});
