// @archon-test-isolated
import { GIT_CREDENTIAL_PORT_ENV } from '@archon/paths/github-token-env';
import type { UserCredential } from '@archon/provider-contract';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { delimiter } from 'path';
import {
  deliverRunProviderCredentials,
  githubAppProject,
  resolveWorkflowGithubEnvironment,
} from './run-credential-env';
const mockLogFn = mock((..._args: unknown[]) => {});
const actualPaths = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  ...actualPaths,
  createLogger: () => ({ debug: mockLogFn, info: mockLogFn, warn: mockLogFn, error: mockLogFn }),
}));

/** The run's git asks Archon's helper, and no other, for the GitHub host. */
const archonHelper = expect.stringMatching(
  /'credential\.https:\/\/[^']+\.helper=' 'credential\.https:\/\/[^']+\.helper=!'\\''\/archon\/bin\/git-credential-archon'/
);

describe('gh shim activation', () => {
  let previousPort: string | undefined;
  beforeEach(() => {
    previousPort = process.env[GIT_CREDENTIAL_PORT_ENV];
  });
  afterEach(() => {
    if (previousPort === undefined) delete process.env[GIT_CREDENTIAL_PORT_ENV];
    else process.env[GIT_CREDENTIAL_PORT_ENV] = previousPort;
  });

  function githubDeps(
    perUser?: { token: string | undefined },
    repositoryUrl = 'https://github.com/acme/demo'
  ) {
    const app = {
      resolveInstallationToken: mock(async () => 'ghs_dispatch'),
      installCliShim: mock(() => '/archon/bin/gh-shim'),
      installCredentialHelper: () => '/archon/bin/git-credential-archon',
    };
    return {
      store: {
        getCodebase: mock(async () => ({
          id: 'codebase-1',
          name: 'demo',
          repository_url: repositoryUrl,
          default_cwd: '/tmp',
          storage_key: null,
          kind: 'repo' as const,
        })),
      },
      githubApp: () => app,
      isPerUserGitHubEnabled: () => perUser !== undefined,
      getUserGithubToken: mock(async () => perUser?.token),
    } satisfies Parameters<typeof resolveWorkflowGithubEnvironment>[0];
  }

  it.skipIf(process.platform === 'win32')(
    'puts the shim first on PATH when a credential source port is set',
    async () => {
      process.env[GIT_CREDENTIAL_PORT_ENV] = '3090';
      const deps = githubDeps();
      const environment = await resolveWorkflowGithubEnvironment(
        deps,
        'codebase-1',
        undefined,
        {
          envVars: { PATH: '/run/bin' },
        },
        { unselectedGitHubGit: 'inherit' }
      );
      expect(environment.envVars).toEqual({
        GIT_CONFIG_PARAMETERS: archonHelper,
        GH_TOKEN: 'ghs_dispatch',
        GITHUB_TOKEN: 'ghs_dispatch',
        PATH: `/archon/bin/gh-shim${delimiter}/run/bin`,
        [GIT_CREDENTIAL_PORT_ENV]: '3090',
        ARCHON_GITHUB_APP_REPO: 'acme/demo',
        ARCHON_GITHUB_APP_URL: 'https://github.com',
      });
      expect(environment.protectedEnvKeys).toEqual([
        'GH_TOKEN',
        'GITHUB_TOKEN',
        'GIT_CONFIG_PARAMETERS',
      ]);
    }
  );

  it('on an Enterprise Server, mints for its repositories only and puts the token where gh reads it', async () => {
    process.env[GIT_CREDENTIAL_PORT_ENV] = '3090';
    const previous = process.env.GITHUB_URL;
    process.env.GITHUB_URL = 'https://github.example.com';
    try {
      const enterprise = githubDeps(undefined, 'git@github.example.com:acme/demo.git');
      const environment = await resolveWorkflowGithubEnvironment(
        enterprise,
        'codebase-1',
        undefined,
        {},
        { unselectedGitHubGit: 'inherit' }
      );
      expect(environment.envVars).toMatchObject({
        GIT_CONFIG_PARAMETERS: archonHelper,
        GH_TOKEN: 'ghs_dispatch',
        GITHUB_TOKEN: 'ghs_dispatch',
        GH_ENTERPRISE_TOKEN: 'ghs_dispatch',
        GITHUB_ENTERPRISE_TOKEN: 'ghs_dispatch',
      });
      expect(enterprise.githubApp().resolveInstallationToken).toHaveBeenCalledWith('acme', 'demo');

      // A github.com repository is not the App's host here, so it gets no App token.
      const dotcom = githubDeps();
      const inherited = await resolveWorkflowGithubEnvironment(
        dotcom,
        'codebase-1',
        undefined,
        {},
        { unselectedGitHubGit: 'inherit' }
      );
      expect(inherited.envVars).toEqual({});
      expect(dotcom.githubApp().resolveInstallationToken).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.GITHUB_URL;
      else process.env.GITHUB_URL = previous;
    }
  });

  it.skipIf(process.platform === 'win32')(
    'fails the run, naming why, when this process serves no credential source',
    async () => {
      delete process.env[GIT_CREDENTIAL_PORT_ENV];
      const deps = githubDeps();
      await expect(
        resolveWorkflowGithubEnvironment(
          deps,
          'codebase-1',
          undefined,
          {},
          { unselectedGitHubGit: 'inherit' }
        )
      ).rejects.toThrow('serves no git credential source (ARCHON_GIT_CREDENTIAL_PORT is unset)');
      expect(deps.githubApp().installCliShim).not.toHaveBeenCalled();
    }
  );

  for (const [name, token, expected] of [
    ['a per-user token', 'gho_user', 'gho_user'],
    ['the per-user scrub', undefined, ''],
  ] as const) {
    it(`leaves ${name} unrefreshed`, async () => {
      process.env[GIT_CREDENTIAL_PORT_ENV] = '3090';
      const deps = githubDeps({ token });
      const environment = await resolveWorkflowGithubEnvironment(
        deps,
        'codebase-1',
        'u-1',
        {},
        { unselectedGitHubGit: 'inherit' }
      );
      expect(environment.envVars?.GH_TOKEN).toBe(expected);
      expect(environment.envVars).not.toHaveProperty('PATH');
      expect(environment.envVars).not.toHaveProperty('ARCHON_GITHUB_APP_REPO');
      expect(deps.githubApp().installCliShim).not.toHaveBeenCalled();
    });
  }

  describe('with an App whose token lookup fails', () => {
    const appDown = new Error('the App is not installed on acme/demo');
    const resolveWithAppDown = async (
      deps: Partial<ReturnType<typeof githubDeps>>,
      userId: string | undefined
    ) => {
      const base = githubDeps({ token: undefined });
      const resolveInstallationToken = mock(async (): Promise<string> => {
        throw appDown;
      });
      const env = resolveWorkflowGithubEnvironment(
        { ...base, ...deps, githubApp: () => ({ ...base.githubApp(), resolveInstallationToken }) },
        'codebase-1',
        userId,
        {},
        { unselectedGitHubGit: 'inherit' }
      ).then(({ envVars }) => envVars);
      return { env, resolveInstallationToken };
    };

    it.each([
      ['a connected user gets their token', async () => 'gho_user', 'gho_user'],
      ['an unconnected user gets the scrub', async () => undefined, ''],
      [
        'a user whose token lookup fails gets the scrub',
        async () => {
          throw new Error('token store unavailable');
        },
        '',
      ],
    ])('%s, and the App is not asked', async (_name, getUserGithubToken, expected) => {
      const { env, resolveInstallationToken } = await resolveWithAppDown(
        { getUserGithubToken: mock(getUserGithubToken) },
        'u-1'
      );
      expect((await env)?.GH_TOKEN).toBe(expected);
      expect(resolveInstallationToken).not.toHaveBeenCalled();
    });

    it.each([
      ['per-user GitHub is off', { isPerUserGitHubEnabled: () => false }, 'u-1', undefined],
      ['the run has no user', {}, undefined, undefined],
      ['the org fallback keeps the shared token', {}, 'u-1', 'true'],
    ])('fails a run that needs the App token: %s', async (_name, deps, userId, fallback) => {
      const key = 'ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK';
      const previous = process.env[key];
      if (fallback) process.env[key] = fallback;
      try {
        const { env } = await resolveWithAppDown(deps, userId);
        await expect(env).rejects.toBe(appDown);
      } finally {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      }
    });
  });

  it('hides stored logins from the per-user scrub without redacting its config values', async () => {
    const environment = await resolveWorkflowGithubEnvironment(
      githubDeps({ token: undefined }),
      'codebase-1',
      'u-1',
      {},
      { unselectedGitHubGit: 'inherit' }
    );
    expect(environment.envVars?.GH_CONFIG_DIR).toContain('archon-gh-scrubbed-');
    // Appended after the git settings the process inherited (the test runner sets one).
    expect(environment.envVars?.GIT_CONFIG_PARAMETERS).toEndWith("'credential.helper='");
    // Only secrets are protected: protecting the scrub's config values would redact
    // them, and every `credential.helper` mention, from node output.
    expect(environment.protectedEnvKeys).toEqual([
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'GH_ENTERPRISE_TOKEN',
      'GITHUB_ENTERPRISE_TOKEN',
      'COPILOT_GITHUB_TOKEN',
    ]);
  });

  describe('with no helper chain selected', () => {
    const modes = ['inherit', 'refuse'] as const;
    const resolve = (
      deps: Parameters<typeof resolveWorkflowGithubEnvironment>[0],
      mode: (typeof modes)[number],
      userId?: string
    ) =>
      resolveWorkflowGithubEnvironment(
        deps,
        'codebase-1',
        userId,
        { envVars: { GIT_CONFIG_PARAMETERS: "'user.name=Project'" } },
        { unselectedGitHubGit: mode }
      );

    it('a project the App cannot reach inherits, or refuses through Archon’s helper', async () => {
      const deps = githubDeps(undefined, 'https://gitlab.com/acme/demo');
      expect((await resolve(deps, 'inherit')).envVars?.GIT_CONFIG_PARAMETERS).toBe(
        "'user.name=Project'"
      );
      const refused = (await resolve(deps, 'refuse')).envVars?.GIT_CONFIG_PARAMETERS;
      expect(refused).toStartWith("'user.name=Project' ");
      expect(refused).toEqual(archonHelper);
      expect(deps.githubApp().resolveInstallationToken).not.toHaveBeenCalled();
    });

    it('a folder project is always selected: even when inheriting it gets Archon’s helper', async () => {
      const deps = {
        ...githubDeps(),
        store: {
          getCodebase: mock(async () => ({
            id: 'codebase-1',
            name: 'services',
            repository_url: null,
            default_cwd: '/tmp/services',
            storage_key: null,
            kind: 'folder' as const,
          })),
        },
      };
      for (const mode of modes)
        expect((await resolve(deps, mode)).envVars?.GIT_CONFIG_PARAMETERS).toEqual(archonHelper);
      expect(deps.githubApp().resolveInstallationToken).not.toHaveBeenCalled();
    });

    it("a connected user's chain is the same in both modes", async () => {
      process.env[GIT_CREDENTIAL_PORT_ENV] = '3090';
      const deps = githubDeps({ token: 'gho_user' });
      const [inherit, refuse] = await Promise.all(modes.map(mode => resolve(deps, mode, 'u-1')));
      expect(refuse.envVars?.GIT_CONFIG_PARAMETERS).toBe(inherit.envVars?.GIT_CONFIG_PARAMETERS);
      expect(refuse.envVars?.GIT_CONFIG_PARAMETERS).not.toContain('git-credential-archon');
    });

    it('outside App mode neither mode adds a helper', async () => {
      const { githubApp: _app, ...deps } = githubDeps();
      for (const mode of modes)
        expect((await resolve(deps, mode)).envVars).toEqual({
          GIT_CONFIG_PARAMETERS: "'user.name=Project'",
        });
    });
  });
});

describe('githubAppProject', () => {
  it('names a folder project by its storage slug and a repository project by owner/repo', () => {
    const base = { default_cwd: '/w', storage_key: null };
    expect(
      githubAppProject({ ...base, kind: 'folder', name: 'My Services', repository_url: null })
    ).toEqual({ kind: 'folder', slug: 'my-services' });
    // A rename changes the name, not the slug `githubApp.tokenRepositories` is keyed by.
    expect(
      githubAppProject({
        ...base,
        kind: 'folder',
        name: 'Renamed',
        repository_url: null,
        storage_key: '_folder/my-services',
      })
    ).toEqual({ kind: 'folder', slug: 'my-services' });
    expect(
      githubAppProject({
        ...base,
        kind: 'repo',
        name: 'acme/api',
        repository_url: 'https://github.com/acme/api.git',
      })
    ).toEqual({ kind: 'repository', owner: 'acme', repo: 'api' });
  });
});

describe('deliverRunProviderCredentials', () => {
  const requirements = [{ provider: 'claude', vendor: 'anthropic' }];

  it('delivers nothing when every provider uses its own login', async () => {
    const delivery = await deliverRunProviderCredentials(
      {},
      {
        requirements,
        credentialSources: [{ provider: 'claude', vendor: 'anthropic', source: 'native' }],
      }
    );
    expect(delivery).toEqual({ providers: {}, protectedValues: [] });
  });

  it('refuses a stored selection the host cannot deliver, rather than run on the host login', async () => {
    await expect(
      deliverRunProviderCredentials(
        {},
        {
          requirements,
          credentialSources: [
            {
              provider: 'claude',
              vendor: 'anthropic',
              source: 'archon',
              name: 'work',
              scope: 'install',
            },
          ],
        }
      )
    ).rejects.toThrow('cannot deliver');
  });

  it('logs the delivered env keys and vendors, never a credential value', async () => {
    const SENTINEL = 'sentinel-delivered-key-3b9f';
    const credential: UserCredential = { vendor: 'anthropic', kind: 'api_key', key: SENTINEL };
    mockLogFn.mockClear();
    await deliverRunProviderCredentials(
      {
        deliverRunCredentials: async () => ({
          providers: {
            claude: {
              env: { ANTHROPIC_API_KEY: SENTINEL },
              userCredentials: [credential],
              current: async () => credential,
            },
          },
          protectedValues: [SENTINEL],
        }),
      },
      {
        requirements,
        credentialSources: [
          {
            provider: 'claude',
            vendor: 'anthropic',
            source: 'archon',
            name: 'work',
            scope: 'install',
          },
        ],
      }
    );
    const logged = mockLogFn.mock.calls.find(
      call => call[1] === 'workflow.provider_credentials_delivered'
    );
    expect(logged?.[0]).toEqual({
      delivered: [{ provider: 'claude', keys: ['ANTHROPIC_API_KEY'], vendors: ['anthropic'] }],
    });
    expect(JSON.stringify(mockLogFn.mock.calls)).not.toContain(SENTINEL);
  });
});
