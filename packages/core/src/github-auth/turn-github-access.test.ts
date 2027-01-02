import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { parseGitCredential } from '@archon/workflows/run-git-credential-binding';
import type { WorkflowGithubDeps } from '@archon/workflows/run-credential-env';
import { type TurnGithubAccess, withTurnGithubAccess } from './turn-github-access';
import { heldTurn } from './turn-git-credentials';

/** An install with a GitHub App where every member acts with their own account, or the App does. */
function install(identity: 'members' | 'app' = 'members'): WorkflowGithubDeps {
  return {
    githubApp: () => ({
      resolveInstallationToken: async () => 'ghs_app',
      installCliShim: () => '/shim',
      installCredentialHelper: () => '/helper',
    }),
    isPerUserGitHubEnabled: () => identity === 'members',
    getUserGithubToken: async userId => (userId === 'stranger' ? undefined : `ghu_${userId}`),
    store: {
      getCodebase: async id =>
        id === 'codebase-1'
          ? {
              id,
              name: 'acme/widgets',
              repository_url: 'https://github.com/acme/widgets',
              default_cwd: '/tmp/widgets',
              storage_key: null,
              kind: 'repo',
            }
          : null,
    },
  };
}

/** The access of a turn on `codebaseId`, and whether its credential was held meanwhile. */
async function accessOf(
  deps: WorkflowGithubDeps,
  codebaseId: string | null,
  userId: string | undefined
): Promise<TurnGithubAccess & { held: boolean }> {
  return await withTurnGithubAccess(
    deps,
    { codebaseId, userId: async () => userId },
    async githubAccess => {
      const access = await githubAccess({});
      const holder = parseGitCredential(access.env.ARCHON_GIT_CREDENTIAL ?? '')?.holder;
      return { ...access, held: holder !== undefined && heldTurn(holder) !== undefined };
    }
  );
}

describe('withTurnGithubAccess', () => {
  const inheritedPort = process.env.ARCHON_GIT_CREDENTIAL_PORT;
  // A process that acts as the App serves the credential source.
  beforeAll(() => {
    process.env.ARCHON_GIT_CREDENTIAL_PORT = '3090';
  });
  afterAll(() => {
    process.env.ARCHON_GIT_CREDENTIAL_PORT = inheritedPort ?? '';
  });

  test.each([
    ['member-1', 'ghu_member-1'],
    ['stranger', ''],
  ])("carries %s's own login, and no App credential", async (userId, token) => {
    const { env, held } = await accessOf(install(), 'codebase-1', userId);
    expect(env).toMatchObject({ GH_TOKEN: token, ARCHON_GIT_CREDENTIAL: '' });
    expect(held).toBe(false);
  });

  test('carries a credential held for the turn when it acts as the App', async () => {
    const { env, protectedKeys, held } = await accessOf(install('app'), 'codebase-1', 'member-1');
    expect(env.GH_TOKEN).toBe('ghs_app');
    expect(held).toBe(true);
    expect(protectedKeys).toEqual(expect.arrayContaining(['GH_TOKEN', 'ARCHON_GIT_CREDENTIAL']));
  });

  test.each([
    ['no project', null, 'member-1'],
    ['a project that was deleted', 'codebase-gone', 'member-1'],
    ['a sender nobody identified', 'codebase-1', undefined],
  ] as const)('with %s there is no GitHub login, nor the host one', async (_case, id, userId) => {
    const { env } = await accessOf(install(), id, userId);
    expect(env).toMatchObject({ GH_TOKEN: '', GITHUB_TOKEN: '', ARCHON_GIT_CREDENTIAL: '' });
    expect(env.GH_CONFIG_DIR).toContain('archon-gh-scrubbed-');
    expect(env.GIT_CONFIG_PARAMETERS).toContain("'credential.helper='");
  });

  test('without a GitHub App the host environment stays as it is', async () => {
    const userId = mock(async () => 'member-1');
    const access = await withTurnGithubAccess(
      { ...install(), githubApp: () => undefined },
      { codebaseId: 'codebase-1', userId },
      async githubAccess => await githubAccess({ GH_TOKEN: 'configured' })
    );
    expect(access).toEqual({ env: {}, protectedKeys: [] });
    expect(userId).not.toHaveBeenCalled();
  });

  test('the credential ends with a turn that throws', async () => {
    let holder = '';
    await expect(
      withTurnGithubAccess(
        install('app'),
        { codebaseId: 'codebase-1', userId: async () => 'member-1' },
        async githubAccess => {
          const { env } = await githubAccess({});
          holder = parseGitCredential(env.ARCHON_GIT_CREDENTIAL ?? '')?.holder ?? '';
          expect(heldTurn(holder)).toBeDefined();
          throw new Error('provider failed');
        }
      )
    ).rejects.toThrow('provider failed');
    expect(heldTurn(holder)).toBeUndefined();
  });
});
