// @archon-test-isolated
import { GIT_CREDENTIAL_PORT_ENV } from '@archon/paths/github-token-env';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { delimiter } from 'path';
import { githubAppProject, resolveWorkflowGithubEnvironment } from './run-credential-env';
const mockLogFn = mock(() => {});
const actualPaths = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  ...actualPaths,
  createLogger: () => ({ debug: mockLogFn, info: mockLogFn, warn: mockLogFn, error: mockLogFn }),
}));

/** The run's git asks Archon's helper, and no other, for the GitHub host. */
const archonHelper = expect.stringMatching(
  /'credential\.https:\/\/[^']+\.helper=' 'credential\.https:\/\/[^']+\.helper=!'\\''\/archon\/bin\/git-credential-archon'/
);

/** Without a credential source, a repository run's git asks for its own start-time token. */
const startTokenHelper = expect.stringMatching(
  /'credential\.https:\/\/[^']+\.helper=' 'credential\.https:\/\/[^']+\.helper=!f\(\) \{ test "\$1" = get \|\| exit 0; test -n "\$GH_TOKEN"/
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
  ): Parameters<typeof resolveWorkflowGithubEnvironment>[0] & {
    githubApp: { installCliShim: ReturnType<typeof mock> };
  } {
    return {
      store: {
        getCodebase: mock(async () => ({
          id: 'codebase-1',
          name: 'demo',
          repository_url: repositoryUrl,
          default_cwd: '/tmp',
          kind: 'repo' as const,
        })),
      },
      githubApp: {
        resolveInstallationToken: mock(async () => 'ghs_dispatch'),
        installCliShim: mock(() => '/archon/bin/gh-shim'),
        folderHasTokenReach: async () => false,
        installCredentialHelper: () => '/archon/bin/git-credential-archon',
      },
      isPerUserGitHubEnabled: () => perUser !== undefined,
      getUserGithubToken: mock(async () => perUser?.token),
    };
  }

  it.skipIf(process.platform === 'win32')(
    'puts the shim first on PATH when a credential source port is set',
    async () => {
      process.env[GIT_CREDENTIAL_PORT_ENV] = '3090';
      const deps = githubDeps();
      const environment = await resolveWorkflowGithubEnvironment(deps, 'codebase-1', undefined, {
        envVars: { PATH: '/run/bin' },
      });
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
    delete process.env[GIT_CREDENTIAL_PORT_ENV];
    const previous = process.env.GITHUB_URL;
    process.env.GITHUB_URL = 'https://github.example.com';
    try {
      const enterprise = githubDeps(undefined, 'git@github.example.com:acme/demo.git');
      const environment = await resolveWorkflowGithubEnvironment(
        enterprise,
        'codebase-1',
        undefined,
        {}
      );
      expect(environment.envVars).toEqual({
        GIT_CONFIG_PARAMETERS: startTokenHelper,
        GH_TOKEN: 'ghs_dispatch',
        GITHUB_TOKEN: 'ghs_dispatch',
        GH_ENTERPRISE_TOKEN: 'ghs_dispatch',
        GITHUB_ENTERPRISE_TOKEN: 'ghs_dispatch',
      });
      expect(enterprise.githubApp.resolveInstallationToken).toHaveBeenCalledWith('acme', 'demo');

      // A github.com repository is not the App's host here, so it gets no App token.
      const dotcom = githubDeps();
      const inherited = await resolveWorkflowGithubEnvironment(dotcom, 'codebase-1', undefined, {});
      expect(inherited.envVars).toEqual({});
      expect(dotcom.githubApp.resolveInstallationToken).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.GITHUB_URL;
      else process.env.GITHUB_URL = previous;
    }
  });

  it.skipIf(process.platform === 'win32')(
    'keeps the dispatch token and warns once without a credential source',
    async () => {
      delete process.env[GIT_CREDENTIAL_PORT_ENV];
      const deps = githubDeps();
      mockLogFn.mockClear();
      const environment = await resolveWorkflowGithubEnvironment(deps, 'codebase-1', undefined, {});
      expect(environment.envVars).toEqual({
        GIT_CONFIG_PARAMETERS: startTokenHelper,
        GH_TOKEN: 'ghs_dispatch',
        GITHUB_TOKEN: 'ghs_dispatch',
      });
      expect(deps.githubApp.installCliShim).not.toHaveBeenCalled();
      const warnings = (mockLogFn.mock.calls as unknown[][]).filter(
        call => call[1] === 'workflow.gh_token_refresh_unavailable'
      );
      expect(warnings).toEqual([
        [
          { remote: 'https://github.com/acme/demo', reason: 'credential_source_unset' },
          'workflow.gh_token_refresh_unavailable',
        ],
      ]);
    }
  );

  for (const [name, token, expected] of [
    ['a per-user token', 'gho_user', 'gho_user'],
    ['the per-user scrub', undefined, ''],
  ] as const) {
    it(`leaves ${name} unrefreshed`, async () => {
      process.env[GIT_CREDENTIAL_PORT_ENV] = '3090';
      const deps = githubDeps({ token });
      const environment = await resolveWorkflowGithubEnvironment(deps, 'codebase-1', 'u-1', {});
      expect(environment.envVars?.GH_TOKEN).toBe(expected);
      expect(environment.envVars).not.toHaveProperty('PATH');
      expect(environment.envVars).not.toHaveProperty('ARCHON_GITHUB_APP_REPO');
      expect(deps.githubApp.installCliShim).not.toHaveBeenCalled();
    });
  }

  it('hides stored logins from the per-user scrub without redacting its config values', async () => {
    const environment = await resolveWorkflowGithubEnvironment(
      githubDeps({ token: undefined }),
      'codebase-1',
      'u-1',
      {}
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
});

describe('githubAppProject', () => {
  it('names a folder project by its storage slug and a repository project by owner/repo', () => {
    const base = { default_cwd: '/w' };
    expect(
      githubAppProject({ ...base, kind: 'folder', name: 'My Services', repository_url: null })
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
