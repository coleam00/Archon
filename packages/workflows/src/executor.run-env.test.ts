// @archon-test-isolated
import {
  configWith,
  containerBackend,
  cwdPath,
  dagCall,
  makeDeps,
  makeRun,
  makeStore,
  makeWorkflow,
  mockExecuteDagWorkflow,
  mockLogFn,
  recordedEvents,
  resetExecutorMocks,
  resumeOf,
  startWorkflow,
} from './executor/test-utils';
import { GIT_CREDENTIAL_PORT_ENV } from '@archon/paths/github-token-env';
import { removeTempTree } from '@archon/paths/test-utils';
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'path';
import type { StoredProviderCredential, WorkflowDeps } from './deps';
import { StoredCredentialDeliveryError } from './run-preflight';
import { hashGitCredentialSecret } from './run-git-credential-binding';
import type { WorkflowRun } from './schemas/workflow-run';
import { currentRunRepository } from './workflow-variables';
import * as forgeAccess from './run-forge-access';

/** The environment a run's nodes see: DB env vars, per-user credentials and credential preflight. */

beforeEach(resetExecutorMocks);

const asUser = { conversationId: 'db-c1', userId: 'u-1' };
/** The App's folder-project half, for runs of repository projects. */
const repositoryOnlyApp = {
  folderHasTokenReach: async (): Promise<boolean> => false,
  installCredentialHelper: (): string => '/archon/bin/git-credential-archon',
};
/** A delivery of `env` to the Claude provider. */
const providerEnv = (env: Record<string, string>, protectedValues = Object.values(env)) =>
  mock(async () => ({ providers: { claude: { env, userCredentials: [] } }, protectedValues }));
const withProviderEnv = (
  getUserProviderCredentials: WorkflowDeps['getUserProviderCredentials'],
  deps = makeDeps()
): WorkflowDeps => ({ ...deps, getUserProviderCredentials });

describe('DB env var merge', () => {
  it('merges DB env vars on top of file config envVars when codebaseId provided', async () => {
    const store = makeStore({ getCodebaseEnvVars: mock(async () => ({ DB_KEY: 'db_val' })) });
    await startWorkflow({
      deps: { ...makeDeps(store), loadConfig: configWith({ envVars: { FILE_KEY: 'file_val' } }) },
      options: { codebaseId: 'codebase-1' },
    });
    expect(store.getCodebaseEnvVars).toHaveBeenCalledWith('codebase-1');
    expect(dagCall()?.config.envVars).toEqual({ FILE_KEY: 'file_val', DB_KEY: 'db_val' });
  });

  it('does not call getCodebaseEnvVars when no codebaseId', async () => {
    const store = makeStore();
    await startWorkflow({ store });
    expect(store.getCodebaseEnvVars).not.toHaveBeenCalled();
  });
});

describe('user provider env injection', () => {
  it('does not read credential delivery for a deterministic-only graph', async () => {
    const getUserProviderCredentials = mock(async (): Promise<never> => {
      throw new Error('unused vault unavailable');
    });
    const result = await startWorkflow({
      deps: withProviderEnv(getUserProviderCredentials),
      workflow: makeWorkflow({
        nodes: [{ id: 'exec', kind: 'exec', runtime: 'sh', script: 'true' }],
      }),
      origin: asUser,
    });
    expect(result.success).toBe(true);
    expect(getUserProviderCredentials).not.toHaveBeenCalled();
  });

  it('skips injection when no user is known', async () => {
    const getUserProviderCredentials = providerEnv({ SHOULD_NOT_APPEAR: '1' });
    await startWorkflow({
      deps: withProviderEnv(getUserProviderCredentials),
      origin: { conversationId: 'db-c1' },
    });
    expect(getUserProviderCredentials).not.toHaveBeenCalled();
  });

  it("keeps the user's provider env out of the run env, for its provider's requests only", async () => {
    const store = makeStore({
      getCodebaseEnvVars: mock(async () => ({
        DATABASE_URL: 'db_val',
        BASE_BRANCH: 'reserved-db-secret',
        SHARED_KEY: 'db',
      })),
    });
    await startWorkflow({
      deps: withProviderEnv(
        providerEnv({ SHARED_KEY: 'user_wins', USER_KEY: 'u_val' }),
        makeDeps(store)
      ),
      origin: asUser,
      options: { codebaseId: 'codebase-1' },
    });
    const config = dagCall()?.config;
    // Shells, scripts and every provider read envVars; the user's env is not in it.
    expect(config?.envVars).toEqual({
      DATABASE_URL: 'db_val',
      BASE_BRANCH: 'reserved-db-secret',
      SHARED_KEY: 'db',
    });
    expect(config?.providerCredentials).toEqual({
      claude: { env: { SHARED_KEY: 'user_wins', USER_KEY: 'u_val' }, userCredentials: [] },
    });
    // The database's SHARED_KEY now reaches the run env, so it is scrubbed too.
    expect(config?.protectedCredentialValues).toEqual([
      'db_val',
      'reserved-db-secret',
      'db',
      'user_wins',
      'u_val',
    ]);
  });

  it('uses the persisted user identity to rebuild credential provenance on resume', async () => {
    const getUserProviderCredentials = providerEnv({ CODEX_HOME: '/run/codex-home' }, [
      'persisted-user-token',
    ]);
    await startWorkflow({
      deps: withProviderEnv(getUserProviderCredentials),
      origin: { conversationId: 'db-c1', userId: 'transient-resumer' },
      options: { preCreatedRun: makeRun({ user_id: 'persisted-user' }) },
    });
    // The run's AI-node providers are the destinations; nothing goes to a file.
    expect(getUserProviderCredentials).toHaveBeenCalledWith(
      'persisted-user',
      ['claude'],
      ['anthropic'],
      ['anthropic']
    );
    expect(dagCall()?.config.protectedCredentialValues).toEqual(['persisted-user-token']);
  });

  it('removes credential files an older build left before a credential refresh failure', async () => {
    const artifactsDir = cwdPath('/tmp', 'artifacts', 'runs', 'run-123');
    const authPaths = ['codex-home', 'pi-home'].map(home => join(artifactsDir, home, 'auth.json'));
    for (const path of authPaths) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, 'stale-secret');
    }
    const deps = withProviderEnv(
      mock(async () => {
        throw new Error('network down');
      })
    );
    try {
      const result = await startWorkflow({ deps, origin: asUser });
      expect(result.success).toBe(false);
      expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
      for (const path of authPaths) await expect(readFile(path, 'utf8')).rejects.toThrow();
    } finally {
      for (const path of authPaths) await removeTempTree(dirname(path));
    }
  });
});

describe('GitHub credentials', () => {
  // An App-mode run is executed by a process serving a git credential source; without its
  // port the run is refused (run-credential-env.test.ts proves that).
  let previousPort: string | undefined;
  beforeEach(() => {
    previousPort = process.env[GIT_CREDENTIAL_PORT_ENV];
    process.env[GIT_CREDENTIAL_PORT_ENV] = '3090';
  });
  afterEach(() => {
    if (previousPort === undefined) delete process.env[GIT_CREDENTIAL_PORT_ENV];
    else process.env[GIT_CREDENTIAL_PORT_ENV] = previousPort;
  });

  const demoCodebase = (repositoryUrl: string) =>
    mock(async () => ({
      id: 'codebase-1',
      name: 'demo',
      repository_url: repositoryUrl,
      default_cwd: '/tmp',
      kind: 'repo' as const,
    }));

  for (const [enabled, userId] of [
    [false, 'u-1'],
    [true, undefined],
  ] as const) {
    it(`does not resolve a commit author with per-user=${enabled} and user=${userId}`, async () => {
      const author = mock(async () => ({ name: 'other-user', email: 'other@example.test' }));
      await startWorkflow({
        deps: { ...makeDeps(), isPerUserGitHubEnabled: () => enabled, getUserGithubAuthor: author },
        origin: { conversationId: 'db-c1', userId },
      });
      expect(author).not.toHaveBeenCalled();
      expect(dagCall()?.config.envVars).not.toHaveProperty('GIT_AUTHOR_NAME');
      expect(dagCall()?.config.envVars).not.toHaveProperty('GIT_AUTHOR_EMAIL');
    });
  }

  it('protects bot and per-user GitHub credentials beside provider credentials', async () => {
    const store = makeStore({
      getCodebaseEnvVars: mock(async () => ({
        GIT_AUTHOR_NAME: 'wrong-user',
        GIT_AUTHOR_EMAIL: 'wrong@example.test',
      })),
      getCodebase: demoCodebase('https://github.com/acme/demo'),
    });
    const getUserGithubAuthor = mock(async () => ({
      name: 'connected-author',
      email: '42+connected-author@users.noreply.github.com',
    }));
    await startWorkflow({
      deps: {
        ...withProviderEnv(providerEnv({ ANTHROPIC_API_KEY: 'provider-token' }), makeDeps(store)),
        githubApp: {
          resolveInstallationToken: mock(async () => 'bot-token'),
          installCliShim: () => '/archon/bin/gh-shim',
          ...repositoryOnlyApp,
        },
        isPerUserGitHubEnabled: () => true,
        getUserGithubToken: mock(async () => 'user-token'),
        getUserGithubAuthor,
      },
      origin: asUser,
      options: { codebaseId: 'codebase-1' },
    });

    const config = dagCall()?.config;
    expect(config?.envVars).toMatchObject({
      GH_TOKEN: 'user-token',
      GITHUB_TOKEN: 'user-token',
      GH_ENTERPRISE_TOKEN: '',
      GITHUB_ENTERPRISE_TOKEN: '',
      COPILOT_GITHUB_TOKEN: '',
      GIT_AUTHOR_NAME: 'connected-author',
      GIT_AUTHOR_EMAIL: '42+connected-author@users.noreply.github.com',
    });
    expect(config?.envVars).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(config?.protectedEnvKeys).toEqual([
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'GH_ENTERPRISE_TOKEN',
      'GITHUB_ENTERPRISE_TOKEN',
      'COPILOT_GITHUB_TOKEN',
      'GIT_AUTHOR_NAME',
      'GIT_AUTHOR_EMAIL',
      'ARCHON_GIT_CREDENTIAL',
    ]);
    expect(config?.providerCredentials).toEqual({
      claude: { env: { ANTHROPIC_API_KEY: 'provider-token' }, userCredentials: [] },
    });
    const gitCredential = config?.envVars?.ARCHON_GIT_CREDENTIAL;
    expect(gitCredential).toStartWith(`${makeRun().id}.`);
    expect(config?.protectedCredentialValues).toEqual(['provider-token', gitCredential ?? '']);
    expect(getUserGithubAuthor).toHaveBeenCalledTimes(1);
    expect(getUserGithubAuthor).toHaveBeenCalledWith('u-1');
  });

  it('each execution of a run gets its own git credential, of which only the hash is stored', async () => {
    const recordHash = mock(async (_id: string, _metadata: Record<string, unknown>) => true);
    const store = makeStore({
      getCodebase: demoCodebase('https://github.com/acme/demo'),
      updateWorkflowRunMetadataIfRunning: recordHash,
    });
    const deps: WorkflowDeps = {
      ...makeDeps(store),
      githubApp: {
        resolveInstallationToken: mock(async () => 'bot-token'),
        installCliShim: () => '/archon/bin/gh-shim',
        ...repositoryOnlyApp,
      },
    };
    const credentials: string[] = [];
    for (let execution = 0; execution < 2; execution++) {
      await startWorkflow({ deps, options: { codebaseId: 'codebase-1' } });
      credentials.push(String(dagCall(execution)?.config.envVars?.ARCHON_GIT_CREDENTIAL));
    }

    const runId = makeRun().id;
    const [first, second] = credentials.map(value => {
      const [holder, secret] = value.split('.');
      return { holder, secret };
    });
    expect(first?.holder).toBe(runId);
    expect(second?.holder).toBe(runId);
    expect(first?.secret).not.toBe(second?.secret);
    // The stored metadata holds each execution's hash, never the secret itself.
    const writes = recordHash.mock.calls;
    expect(writes.map(([id]) => id)).toEqual([runId, runId]);
    expect(writes.map(([, metadata]) => metadata)).toEqual([
      { git_credential_sha256: hashGitCredentialSecret(first?.secret ?? '') },
      { git_credential_sha256: hashGitCredentialSecret(second?.secret ?? '') },
    ]);
    expect(JSON.stringify(writes)).not.toContain(first?.secret);
  });

  describe('a folder project', () => {
    const folderCodebase = mock(async () => ({
      id: 'codebase-1',
      name: 'services',
      repository_url: null,
      default_cwd: '/tmp/services',
      kind: 'folder' as const,
    }));
    const folderRun = async (reach: boolean, deps: Partial<WorkflowDeps> = {}) => {
      const folderHasTokenReach = mock(async (_slug: string) => reach);
      const resolveInstallationToken = mock(async () => 'bot-token');
      await startWorkflow({
        deps: {
          ...makeDeps(makeStore({ getCodebase: folderCodebase })),
          githubApp: {
            resolveInstallationToken,
            installCliShim: () => '/archon/bin/gh-shim',
            folderHasTokenReach,
            installCredentialHelper: () => '/archon/bin/git-credential-archon',
          },
          ...deps,
        },
        origin: asUser,
        options: { codebaseId: 'codebase-1' },
      });
      return { envVars: dagCall()?.config.envVars, folderHasTokenReach, resolveInstallationToken };
    };

    it('with a token reach, gets Archon’s git helper and its credential, and no GH_TOKEN', async () => {
      const { envVars, folderHasTokenReach, resolveInstallationToken } = await folderRun(true);
      expect(folderHasTokenReach).toHaveBeenCalledWith('services');
      expect(resolveInstallationToken).not.toHaveBeenCalled();
      expect(envVars).not.toHaveProperty('GH_TOKEN');
      expect(envVars?.ARCHON_GIT_CREDENTIAL).toStartWith(`${makeRun().id}.`);
      expect(envVars?.GIT_CONFIG_PARAMETERS).toContain(
        "'credential.https://github.com.helper=!'\\''/archon/bin/git-credential-archon'\\'' --stop-on-failure'"
      );
      expect(dagCall()?.config.protectedEnvKeys).toContain('GIT_CONFIG_PARAMETERS');
    });

    it('without a token reach, gets no helper', async () => {
      const { envVars } = await folderRun(false);
      expect(envVars).not.toHaveProperty('GIT_CONFIG_PARAMETERS');
    });

    it("leaves a per-user run's GitHub identity to its user", async () => {
      const { envVars } = await folderRun(true, {
        isPerUserGitHubEnabled: () => true,
        getUserGithubToken: mock(async () => 'user-token'),
      });
      expect(envVars?.GH_TOKEN).toBe('user-token');
      expect(envVars?.GIT_CONFIG_PARAMETERS).not.toContain('git-credential-archon');
    });
  });

  it('a run that stopped running before its credential was stored does not start', async () => {
    const store = makeStore({
      getCodebase: demoCodebase('https://github.com/acme/demo'),
      updateWorkflowRunMetadataIfRunning: mock(async () => false),
    });
    const result = await startWorkflow({
      deps: {
        ...makeDeps(store),
        githubApp: {
          resolveInstallationToken: mock(async () => 'bot-token'),
          installCliShim: () => '/archon/bin/gh-shim',
          ...repositoryOnlyApp,
        },
      },
      options: { codebaseId: 'codebase-1' },
    });
    expect(result.success).toBe(false);
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
  });

  /** The env of every forge call the run's end makes, with a host token beside the run's. */
  async function forgeEnvsAtRunEnd(
    deps: (store: ReturnType<typeof makeStore>) => WorkflowDeps,
    options: NonNullable<Parameters<typeof startWorkflow>[0]>['options'] = {}
  ): Promise<NodeJS.ProcessEnv[]> {
    const forgeEnvs: NodeJS.ProcessEnv[] = [];
    const forgeCall = spyOn(forgeAccess, 'forgeThroughCli').mockImplementation(
      async (_op, _request, { env }) => {
        forgeEnvs.push(env);
        return { unanswered: 'not asked' };
      }
    );
    const saved = { cli: process.env.ARCHON_CLI_COMMAND, token: process.env.GH_TOKEN };
    process.env.ARCHON_CLI_COMMAND = JSON.stringify([process.execPath]);
    process.env.GH_TOKEN = 'host-token';
    try {
      const store = makeStore({
        createWorkflowRun: mock(async () => makeRun({ item_id: 'item-1', user_id: 'u-1' })),
        getWorkflowRunStatus: mock(async () => 'failed' as const),
        getCodebase: demoCodebase('https://github.com/acme/demo'),
        getItem: mock(async () => ({ id: 'item-1', projectKey: 'p', key: 'order' })),
        getItemChange: mock(async () => ({
          change: 'https://github.com/acme/demo/pull/7',
          recordedAt: '2026-11-30T12:00:00.000Z',
          fromRun: null,
        })),
        getItemMerge: mock(async () => null),
      });
      await startWorkflow({ deps: deps(store), origin: asUser, options });
    } finally {
      forgeCall.mockRestore();
      for (const [key, value] of [
        ['ARCHON_CLI_COMMAND', saved.cli],
        ['GH_TOKEN', saved.token],
      ] as const) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
    }
    return forgeEnvs;
  }

  it("reads the item's merge at the run's end with the run's GitHub credential, not the host's", async () => {
    mockExecuteDagWorkflow.mockImplementationOnce(async options => {
      await options.observeItemMerge?.();
      return undefined;
    });
    const forgeEnvs = await forgeEnvsAtRunEnd(store => ({
      ...makeDeps(store),
      isPerUserGitHubEnabled: () => true,
      getUserGithubToken: mock(async () => 'user-token'),
    }));
    expect(forgeEnvs.length).toBeGreaterThan(0);
    expect(forgeEnvs.every(env => env.GH_TOKEN === 'user-token')).toBe(true);
  });

  it('reads nothing at the end of a run whose GitHub credential could not be prepared', async () => {
    const resolveInstallationToken = mock(async (): Promise<string> => {
      throw new Error('installation token unavailable');
    });
    const forgeEnvs = await forgeEnvsAtRunEnd(
      store => ({
        ...makeDeps(store),
        githubApp: {
          resolveInstallationToken,
          installCliShim: () => '/archon/bin/gh-shim',
          ...repositoryOnlyApp,
        },
      }),
      { codebaseId: 'codebase-1' }
    );
    expect(resolveInstallationToken).toHaveBeenCalled();
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
    // Not even with the host's token: the run's own credential never existed.
    expect(forgeEnvs).toEqual([]);
  });

  for (const [repositoryUrl, expected] of [
    ['ssh://git@github.com/acme/demo.git', 'token'],
    ['https://x-access-token@github.com/acme/demo.git', 'token'],
    ['github.com:acme/demo', 'token'],
    ['https://me@corp.example:synthetic-secret@github.com/acme/demo', 'token'],
    ['svn://github.com/acme/demo', 'token'],
    ['https://github.com/acme/demo.GIT', 'token'],
    ['https://github.com/acme//demo', 'token'],
    ['ssh://git@github.com/acme/demo#x.git', 'fail'],
    ['ssh://git@github.com/acme/demo?synthetic-secret', 'fail'],
    ['https://github.com/acme/demo/tree/main', 'fail'],
    ['https://github.com/a/../acme/demo', 'fail'],
    ['git@github.com:acme', 'fail'],
    ['git@github.com:', 'fail'],
    ['https://gitlab.example:port/acme/demo', 'fail'],
    // An HTTP client can reach github.com through each of these.
    ['https://u:synthetic-secret@github%2Ecom/acme/demo', 'fail'],
    ['https:///github.com/acme/demo', 'fail'],
    ['https://github。com/acme/demo', 'fail'],
    ['https://gitlab.com/acme/demo', 'inherit'],
  ] as const) {
    it(`resolves the App token for ${repositoryUrl} as ${expected}`, async () => {
      const resolveInstallationToken = mock(async () => 'bot-token');
      const result = await startWorkflow({
        deps: {
          ...makeDeps(makeStore({ getCodebase: demoCodebase(repositoryUrl) })),
          githubApp: {
            resolveInstallationToken,
            installCliShim: () => '/archon/bin/gh-shim',
            ...repositoryOnlyApp,
          },
        },
        origin: { conversationId: 'db-c1' },
        options: { codebaseId: 'codebase-1' },
      });
      expect(Bun.inspect([result, mockLogFn.mock.calls], { depth: 10 })).not.toContain(
        'synthetic-secret'
      );

      if (expected === 'fail') {
        // A github.com remote without a resolvable owner/repo must not run on whatever
        // GitHub credential the host process happens to hold.
        expect(result.success).toBe(false);
        expect(resolveInstallationToken).not.toHaveBeenCalled();
        expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
        return;
      }
      const envVars = dagCall()?.config.envVars;
      if (expected === 'token') {
        expect(resolveInstallationToken).toHaveBeenCalledWith('acme', 'demo');
        expect(envVars).toMatchObject({ GH_TOKEN: 'bot-token', GITHUB_TOKEN: 'bot-token' });
      } else {
        expect(resolveInstallationToken).not.toHaveBeenCalled();
        expect(envVars).not.toHaveProperty('GH_TOKEN');
      }
    });
  }
});

describe('credential preflight lifecycle', () => {
  const nativeAuth = (state: string) => {
    const checkCredential = mock(async () => ({ state, source: 'native' }));
    const getAgentProvider = mock(() => ({
      run: mock(async () => {}),
      checkCredential,
    })) as unknown as WorkflowDeps['getAgentProvider'];
    return { checkCredential, getAgentProvider };
  };

  it.each(['paused', 'failed'] as const)(
    'blocks a %s continuation using its originating identity before DAG entry',
    async status => {
      const store = makeStore();
      const getUserProviderCredential = mock(
        async (): Promise<StoredProviderCredential> => ({
          kind: 'api_key',
          getStatus: async () => ({
            state: 'unusable',
            source: 'archon',
            evidence: 'stored credential unreadable',
          }),
        })
      );
      const result = await startWorkflow({
        deps: {
          ...makeDeps(store),
          getUserProviderCredential,
        },
        origin: { conversationId: 'db', userId: 'resumer' },
        options: resumeOf(makeRun({ status, user_id: 'origin' }), [
          ['completed', { output: 'done' }],
        ]),
      });
      if (result.success) throw new Error('Expected credential refusal');
      expect(result.error).toBe(
        "Credential preflight failed for provider 'claude' (vendor 'anthropic'): credential cannot be used: stored credential unreadable"
      );
      expect(getUserProviderCredential).toHaveBeenCalledWith('origin', 'anthropic');
      expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
      expect(store.failWorkflowRun).toHaveBeenCalledWith(
        'run-123',
        result.error,
        expect.anything()
      );
    }
  );

  it('a Pi-only run with its own login neither refreshes nor delivers a stored Claude subscription', async () => {
    const storedStatus = mock(async (): Promise<never> => {
      throw new Error('unused credential must not be refreshed');
    });
    const getUserProviderCredentials = mock(async (): Promise<never> => {
      throw new Error('delivery must not be asked for an unconsumed credential');
    });
    const result = await startWorkflow({
      deps: {
        ...withProviderEnv(getUserProviderCredentials),
        getUserProviderCredential: mock(
          async () => ({ kind: 'oauth', getStatus: storedStatus }) as const
        ),
        getAgentProvider: nativeAuth('usable').getAgentProvider,
      },
      workflow: makeWorkflow({ provider: 'pi', model: 'anthropic/claude-sonnet-4-5' }),
      origin: { conversationId: 'db', userId: 'origin' },
    });
    expect(result.success).toBe(true);
    expect(storedStatus).not.toHaveBeenCalled();
    expect(getUserProviderCredentials).not.toHaveBeenCalled();
    expect(mockExecuteDagWorkflow).toHaveBeenCalledTimes(1);
  });

  it("a Pi node on a connected subscription gets the user's grant as request data, never env", async () => {
    const grant = {
      vendor: 'openai',
      kind: 'oauth',
      grant: { access: 'pi-grant-access', refresh: 'pi-grant-refresh' },
    } as const;
    const current = async (): Promise<typeof grant> => grant;
    const getUserProviderCredentials = mock<
      NonNullable<WorkflowDeps['getUserProviderCredentials']>
    >(async () => ({
      providers: { pi: { env: {}, userCredentials: [grant], current } },
      protectedValues: ['pi-grant-access', 'pi-grant-refresh'],
    }));
    const result = await startWorkflow({
      deps: {
        ...withProviderEnv(getUserProviderCredentials),
        getUserProviderCredential: mock(
          async (): Promise<StoredProviderCredential> => ({
            kind: 'oauth',
            getStatus: async () => ({ state: 'usable', source: 'archon' }),
          })
        ),
        getAgentProvider: nativeAuth('unusable').getAgentProvider,
      },
      workflow: makeWorkflow({ provider: 'pi', model: 'openai-codex/gpt-5.5' }),
      origin: { conversationId: 'db', userId: 'origin' },
    });
    expect(result.success).toBe(true);
    expect(getUserProviderCredentials).toHaveBeenCalledWith(
      'origin',
      ['pi'],
      ['openai'],
      ['openai']
    );
    const config = dagCall()?.config;
    // Shells, scripts and every provider read envVars; only Pi's requests read its credentials.
    expect(JSON.stringify(config?.envVars ?? {})).not.toContain('pi-grant');
    expect(config?.providerCredentials).toEqual({
      pi: { env: {}, userCredentials: [grant], current },
    });
    expect(config?.protectedCredentialValues).toContain('pi-grant-refresh');
  });

  it('checks native authentication in the run checkout and container before DAG entry', async () => {
    const store = makeStore();
    const { checkCredential, getAgentProvider } = nativeAuth('not_connected');
    const execContext = { kind: 'container', containerId: 'cid' } as const;
    const result = await startWorkflow({
      deps: { ...makeDeps(store), getAgentProvider },
      cwd: '/tmp/run-checkout',
      options: {
        execContext,
        container: { envId: 'env-x', writeBack: 'approve', backend: containerBackend() },
      },
    });
    if (result.success) throw new Error('Expected credential refusal');
    expect(result.error).toStartWith("Credential preflight failed for provider 'claude'");
    expect(checkCredential).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: '/tmp/run-checkout', execContext })
    );
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
    expect(store.failWorkflowRun).toHaveBeenCalledWith('run-123', result.error, expect.anything());
  });

  it('an inconclusive native check starts the run and records a warning event with its evidence', async () => {
    const store = makeStore();
    const getAgentProvider = mock(() => ({
      run: mock(async () => {}),
      checkCredential: mock(async () => ({
        state: 'check_failed',
        source: 'native',
        evidence: 'workspace routing discovery failed',
      })),
    })) as unknown as WorkflowDeps['getAgentProvider'];
    const result = await startWorkflow({ deps: { ...makeDeps(store), getAgentProvider } });
    expect(result.success).toBe(true);
    expect(mockExecuteDagWorkflow).toHaveBeenCalledTimes(1);
    expect(recordedEvents(store, 'credential_check_inconclusive')).toEqual([
      {
        workflow_run_id: 'run-123',
        event_type: 'credential_check_inconclusive',
        data: {
          provider: 'claude',
          vendor: 'anthropic',
          source: 'native',
          evidence: 'workspace routing discovery failed',
        },
      },
    ]);
  });

  it('a delivery refusal after a successful check blocks rather than using ambient credentials', async () => {
    const getUserProviderCredentials = mock<
      NonNullable<WorkflowDeps['getUserProviderCredentials']>
    >(async () => {
      throw new StoredCredentialDeliveryError('anthropic', {
        state: 'check_failed',
        source: 'archon',
        evidence: 'refresh unavailable',
      });
    });
    const result = await startWorkflow({
      deps: withProviderEnv(getUserProviderCredentials),
      origin: { conversationId: 'db', userId: 'origin' },
    });
    if (result.success) throw new Error('Expected credential refusal');
    expect(result.error).toBe(
      "Credential preflight failed for provider 'claude' (vendor 'anthropic'): could not verify: refresh unavailable"
    );
    expect(getUserProviderCredentials.mock.calls[0]?.slice(2)).toEqual([
      ['anthropic'],
      ['anthropic'],
    ]);
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
  });

  it('a stored check that stays inconclusive at delivery refuses without a run-started warning', async () => {
    const store = makeStore();
    const inconclusive = {
      state: 'check_failed',
      source: 'archon',
      evidence: 'refresh unavailable',
    } as const;
    const getUserProviderCredentials = mock<
      NonNullable<WorkflowDeps['getUserProviderCredentials']>
    >(async () => {
      throw new StoredCredentialDeliveryError('anthropic', inconclusive);
    });
    const result = await startWorkflow({
      deps: {
        ...withProviderEnv(getUserProviderCredentials, makeDeps(store)),
        getUserProviderCredential: mock(
          async (): Promise<StoredProviderCredential> => ({
            kind: 'oauth',
            getStatus: async () => inconclusive,
          })
        ),
      },
      origin: { conversationId: 'db', userId: 'origin' },
    });
    if (result.success) throw new Error('Expected credential refusal');
    expect(result.error).toEndWith('could not verify: refresh unavailable');
    expect(recordedEvents(store, 'credential_check_inconclusive')).toEqual([]);
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
  });
});

describe("the run's repository for its exec nodes", () => {
  /** What the run's exec nodes receive: the value in scope while its DAG executes. */
  async function delivered(input: Parameters<typeof startWorkflow>[0]): Promise<unknown> {
    let value: string | undefined;
    mockExecuteDagWorkflow.mockImplementation(async () => {
      value = currentRunRepository();
      return undefined;
    });
    await startWorkflow(input);
    return value;
  }
  const registered = (
    metadata: WorkflowRun['metadata'] = {},
    codebase_id: string | null = 'cb-1'
  ) =>
    makeStore({
      createWorkflowRun: mock(async () => makeRun({ codebase_id, metadata })),
      getCodebase: mock(async () => ({
        id: 'cb-1',
        name: 'project',
        repository_url: 'https://github.com/o/r.git',
        default_cwd: '/tmp',
        kind: 'repo' as const,
      })),
    });
  const naming = makeWorkflow({
    pack: {
      key: 'factory',
      workflow: 'test-workflow',
      source: 'project',
      forge: { operations: ['pr.view'], repository: { host: 'repo_host', path: 'repo_path' } },
    },
  });

  it("is the registered repository when the pack's inputs could name one but the run sets neither", async () => {
    expect(await delivered({ store: registered(), workflow: naming })).toBe(
      JSON.stringify({ remote: 'https://github.com/o/r.git' })
    );
  });

  it.each([
    ['over the registered one', 'cb-1'],
    ['in an unregistered project', null],
  ] as const)(
    'is the repository the pack inputs name when the run sets both, %s',
    async (_l, codebase_id) => {
      const inputs_values = { repo_host: 'github.com', repo_path: 'o/target' };
      const store = registered({ inputs_values }, codebase_id);
      expect(await delivered({ store, workflow: naming })).toBe(
        JSON.stringify({ repo: { host: 'github.com', path: 'o/target' } })
      );
    }
  );

  it('is empty in a container, which cannot reach the host forge', async () => {
    const store = registered();
    const value = await delivered({
      store,
      options: {
        execContext: { kind: 'container', containerId: 'cid' },
        container: { envId: 'env-x', writeBack: 'approve', backend: containerBackend() },
      },
    });
    expect(value).toBe('');
    expect(store.getCodebase).not.toHaveBeenCalled();
  });
});
