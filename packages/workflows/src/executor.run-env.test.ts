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
  mocked,
  recordedEvents,
  resetExecutorMocks,
  resumeOf,
  startWorkflow,
} from './executor/test-utils';
import { GIT_CREDENTIAL_PORT_ENV } from '@archon/paths/github-token-env';
import { removeTempTree } from '@archon/paths/test-utils';
import { afterEach, beforeEach, describe, expect, it, mock, spyOn, type Mock } from 'bun:test';
import type { CredentialStatus } from '@archon/provider-contract';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'path';
import type { RunCredentialSelection, WorkflowDeps } from './deps';
import {
  assertRunCredentials,
  prepareRunAiConfiguration,
  StoredCredentialDeliveryError,
  WorkflowCredentialPreflightError,
} from './run-preflight';
import type { IWorkflowStore } from './store';
import { hashGitCredentialSecret } from './run-git-credential-binding';
import type { WorkflowRun } from './schemas/workflow-run';
import { currentRunScope } from './workflow-variables';
import * as forgeAccess from './run-forge-access';

/** The environment a run's nodes see: DB env vars, selected credentials and credential preflight. */

beforeEach(resetExecutorMocks);

const asUser = { conversationId: 'db-c1', userId: 'u-1' };
/** The App's helper install, for runs of repository projects. */
const repositoryOnlyApp = {
  installCredentialHelper: (): string => '/archon/bin/git-credential-archon',
};
const usable = async (): Promise<CredentialStatus> => ({ state: 'usable', source: 'archon' });
const stored = (
  name: string,
  scope: 'project' | 'install',
  kind: 'api_key' | 'oauth' = 'api_key',
  getStatus: () => Promise<CredentialStatus> = usable
): RunCredentialSelection => ({ state: 'stored', name, scope, kind, getStatus });

type Deliver = NonNullable<WorkflowDeps['deliverRunCredentials']>;
/** A delivery of `env` to the Claude provider. */
const providerEnv = (env: Record<string, string>, protectedValues = Object.values(env)) =>
  mock<Deliver>(async () => ({
    providers: { claude: { env, userCredentials: [] } },
    protectedValues,
  }));
/** Deps whose runs spend the install default `work` (any vendor), delivered by `deliverRunCredentials`. */
const withProviderEnv = (deliverRunCredentials: Deliver, deps = makeDeps()): WorkflowDeps => ({
  ...deps,
  selectRunCredential: mock(async () => stored('work', 'install')),
  deliverRunCredentials,
});

/**
 * The install's stored credentials and defaults, selected the way the real rule does:
 * the project's default, else the install's; a default whose credential is gone refuses
 * rather than falling back; with no default, a vendor with stored credentials refuses
 * and one without any authenticates natively. Projects are keyed by codebaseId.
 */
interface CredentialBook {
  stored: Record<string, string[]>;
  install: Record<string, string>;
  projects: Record<string, Record<string, string>>;
}

function useCommand(vendor: string, scope: 'project' | 'install'): string {
  return `archon credential use --vendor ${vendor} --name <name>${scope === 'project' ? ' --project <id|name|key>' : ''}`;
}

function selectFrom(book: CredentialBook): Mock<NonNullable<WorkflowDeps['selectRunCredential']>> {
  return mock(async (codebaseId, vendor) => {
    const project = codebaseId ? book.projects[codebaseId]?.[vendor] : undefined;
    const chosen: [string, 'project' | 'install'] | undefined = project
      ? [project, 'project']
      : book.install[vendor]
        ? [book.install[vendor], 'install']
        : undefined;
    if (!chosen) {
      return book.stored[vendor]?.length
        ? {
            state: 'refused',
            message: `No default ${vendor} credential is set. Set one with: ${useCommand(vendor, 'install')}`,
          }
        : { state: 'native' };
    }
    const [name, scope] = chosen;
    if (!book.stored[vendor]?.includes(name)) {
      return {
        state: 'refused',
        message: `The ${scope} default ${vendor} credential '${name}' no longer exists. Store it again, or set another with: ${useCommand(vendor, scope)}`,
      };
    }
    return stored(name, scope);
  });
}

/** Delivers each selected credential as an env value naming it, to every destination. */
function deliverNamed(): Mock<Deliver> {
  return mock<Deliver>(async (selected, destinations) => {
    const env = Object.fromEntries(
      selected.map(({ vendor, name }) => [`${vendor.toUpperCase()}_KEY`, `${vendor}:${name}`])
    );
    return {
      providers: Object.fromEntries(
        destinations.map(destination => [destination, { env, userCredentials: [] }])
      ),
      protectedValues: Object.values(env),
    };
  });
}

/** The `data` of every `run_credential_sources` event the run persisted. */
function credentialSourceEvents(store: IWorkflowStore): unknown[] {
  return mocked(store.persistWorkflowEvent)
    .mock.calls.map(([event]) => event)
    .filter(event => event.event_type === 'run_credential_sources')
    .map(event => event.data);
}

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

describe('the credential each project spends', () => {
  const cases = [
    {
      vendor: 'anthropic',
      provider: 'claude',
      workflow: () => makeWorkflow(),
    },
    {
      vendor: 'openai',
      provider: 'codex',
      workflow: () => makeWorkflow({ provider: 'codex' }),
    },
  ] as const;

  /** `work` is the install default and `client` project B's. */
  const twoCredentials = (vendor: string): CredentialBook => ({
    stored: { [vendor]: ['work', 'client'] },
    install: { [vendor]: 'work' },
    projects: { 'project-b': { [vendor]: 'client' } },
  });

  for (const { vendor, provider, workflow } of cases) {
    it(`a ${provider} run spends its project's default ${vendor} credential, else the install's`, async () => {
      const deliver = deliverNamed();
      for (const [codebaseId, name, scope] of [
        ['project-a', 'work', 'install'],
        ['project-b', 'client', 'project'],
      ] as const) {
        resetExecutorMocks();
        deliver.mockClear();
        const store = makeStore();
        const result = await startWorkflow({
          deps: {
            ...makeDeps(store),
            selectRunCredential: selectFrom(twoCredentials(vendor)),
            deliverRunCredentials: deliver,
          },
          workflow: workflow(),
          options: { codebaseId },
        });
        expect(result.success).toBe(true);
        expect(deliver).toHaveBeenCalledWith([{ vendor, name }], [provider]);
        expect(dagCall()?.config.providerCredentials?.[provider]?.env).toEqual({
          [`${vendor.toUpperCase()}_KEY`]: `${vendor}:${name}`,
        });
        expect(credentialSourceEvents(store)).toEqual([
          { credentials: [{ provider, vendor, source: 'archon', name, scope }] },
        ]);
      }
    });

    it(`a project whose default ${vendor} credential was removed refuses before its first node, never spending the install's`, async () => {
      const book = twoCredentials(vendor);
      book.stored[vendor] = ['work'];
      const store = makeStore();
      const deliver = deliverNamed();
      const result = await startWorkflow({
        deps: {
          ...makeDeps(store),
          selectRunCredential: selectFrom(book),
          deliverRunCredentials: deliver,
        },
        workflow: workflow(),
        options: { codebaseId: 'project-b' },
      });
      if (result.success) throw new Error('Expected credential refusal');
      const message = `The project default ${vendor} credential 'client' no longer exists. Store it again, or set another with: ${useCommand(vendor, 'project')}`;
      expect(result.error).toBe(
        `Credential preflight failed for provider '${provider}' (vendor '${vendor}'): ${message}`
      );
      expect(result.error).toContain('archon credential use');
      expect(deliver).not.toHaveBeenCalled();
      expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
      expect(credentialSourceEvents(store)).toEqual([]);
      expect(store.failWorkflowRun).toHaveBeenCalledWith(
        'run-123',
        result.error,
        expect.anything()
      );
    });
  }

  it('the refusal is a WorkflowCredentialPreflightError carrying the selection message', async () => {
    const message = "The project default anthropic credential 'client' no longer exists.";
    const select = mock<NonNullable<WorkflowDeps['selectRunCredential']>>(async () => ({
      state: 'refused',
      message,
    }));
    const deps = { ...makeDeps(), selectRunCredential: select };
    const prepared = await prepareRunAiConfiguration(deps, makeWorkflow(), '/tmp', {
      codebaseId: 'project-b',
    });
    const check = assertRunCredentials(deps, prepared, { cwd: '/tmp' });
    await expect(check).rejects.toBeInstanceOf(WorkflowCredentialPreflightError);
    await expect(check).rejects.toThrow(message);
    expect(select).toHaveBeenCalledWith('project-b', 'anthropic');
  });

  it('a resume spends the install default chosen since the run started and records it', async () => {
    const book: CredentialBook = {
      stored: { anthropic: ['work', 'client'] },
      install: { anthropic: 'work' },
      projects: {},
    };
    const store = makeStore();
    const deliver = deliverNamed();
    const deps = {
      ...makeDeps(store),
      selectRunCredential: selectFrom(book),
      deliverRunCredentials: deliver,
    };
    expect((await startWorkflow({ deps, options: { codebaseId: 'project-a' } })).success).toBe(
      true
    );
    book.install.anthropic = 'client';
    const resumed = await startWorkflow({
      deps,
      options: {
        codebaseId: 'project-a',
        ...resumeOf(makeRun({ status: 'paused' }), [['completed', { output: 'done' }]]),
      },
    });
    expect(resumed.success).toBe(true);
    expect(deliver.mock.calls.map(([selected]) => selected)).toEqual([
      [{ vendor: 'anthropic', name: 'work' }],
      [{ vendor: 'anthropic', name: 'client' }],
    ]);
    const named = (name: string) => ({
      credentials: [
        { provider: 'claude', vendor: 'anthropic', source: 'archon', name, scope: 'install' },
      ],
    });
    expect(credentialSourceEvents(store)).toEqual([named('work'), named('client')]);
  });

  it('a vendor with no stored credential authenticates natively, recorded as native', async () => {
    const store = makeStore();
    const deliver = deliverNamed();
    const result = await startWorkflow({
      deps: {
        ...makeDeps(store),
        selectRunCredential: selectFrom({ stored: {}, install: {}, projects: {} }),
        deliverRunCredentials: deliver,
      },
      options: { codebaseId: 'project-a' },
    });
    expect(result.success).toBe(true);
    expect(deliver).not.toHaveBeenCalled();
    expect(dagCall()?.config.providerCredentials).toBeUndefined();
    expect(credentialSourceEvents(store)).toEqual([
      { credentials: [{ provider: 'claude', vendor: 'anthropic', source: 'native' }] },
    ]);
  });
});

describe('provider credential delivery', () => {
  it('does not select or deliver for a deterministic-only graph', async () => {
    const deliver = mock<Deliver>(async (): Promise<never> => {
      throw new Error('unused vault unavailable');
    });
    const deps = withProviderEnv(deliver);
    const result = await startWorkflow({
      deps,
      workflow: makeWorkflow({
        nodes: [{ id: 'exec', kind: 'exec', runtime: 'sh', script: 'true' }],
      }),
    });
    expect(result.success).toBe(true);
    expect(deps.selectRunCredential).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("keeps the delivered provider env out of the run env, for its provider's requests only", async () => {
    const store = makeStore({
      getCodebaseEnvVars: mock(async () => ({
        DATABASE_URL: 'db_val',
        BASE_BRANCH: 'reserved-db-secret',
        SHARED_KEY: 'db',
      })),
    });
    await startWorkflow({
      deps: withProviderEnv(
        providerEnv({ SHARED_KEY: 'stored_wins', STORED_KEY: 's_val' }),
        makeDeps(store)
      ),
      options: { codebaseId: 'codebase-1' },
    });
    const config = dagCall()?.config;
    // Shells, scripts and every provider read envVars; the delivered env is not in it.
    expect(config?.envVars).toEqual({
      DATABASE_URL: 'db_val',
      BASE_BRANCH: 'reserved-db-secret',
      SHARED_KEY: 'db',
    });
    expect(config?.providerCredentials).toEqual({
      claude: { env: { SHARED_KEY: 'stored_wins', STORED_KEY: 's_val' }, userCredentials: [] },
    });
    // The database's SHARED_KEY now reaches the run env, so it is scrubbed too.
    expect(config?.protectedCredentialValues).toEqual([
      'db_val',
      'reserved-db-secret',
      'db',
      'stored_wins',
      's_val',
    ]);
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
      storage_key: null,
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
        githubApp: () => ({
          resolveInstallationToken: mock(async () => 'bot-token'),
          installCliShim: () => '/archon/bin/gh-shim',
          ...repositoryOnlyApp,
        }),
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
    expect(config?.protectedCredentialValues).toEqual(['provider-token']);
    expect(getUserGithubAuthor).toHaveBeenCalledTimes(1);
    expect(getUserGithubAuthor).toHaveBeenCalledWith('u-1');
  });

  it.each([
    ['connected their account', 'user-token'],
    ['has no usable token', undefined],
  ])(
    "gives no App git credential, nor the engine's, when the user %s",
    async (_case, userToken) => {
      const store = makeStore({ getCodebase: demoCodebase('https://github.com/acme/demo') });
      await startWorkflow({
        deps: {
          ...makeDeps(store),
          githubApp: () => ({
            resolveInstallationToken: mock(async () => 'bot-token'),
            installCliShim: () => '/archon/bin/gh-shim',
            ...repositoryOnlyApp,
          }),
          isPerUserGitHubEnabled: () => true,
          getUserGithubToken: mock(async () => userToken),
        },
        origin: asUser,
        options: { codebaseId: 'codebase-1' },
      });
      // Empty rather than absent: a run's processes inherit what is absent.
      expect(dagCall()?.config.envVars?.ARCHON_GIT_CREDENTIAL).toBe('');
      expect(store.updateWorkflowRunMetadataIfRunning).toHaveBeenCalledWith(makeRun().id, {
        git_credential_sha256: null,
      });
    }
  );

  it("a connected user's run starts on their token while the App's token lookup fails", async () => {
    const resolveInstallationToken = mock(async (): Promise<string> => {
      throw new Error('installation token unavailable');
    });
    await startWorkflow({
      deps: {
        ...makeDeps(makeStore({ getCodebase: demoCodebase('https://github.com/acme/demo') })),
        githubApp: () => ({
          resolveInstallationToken,
          installCliShim: () => '/archon/bin/gh-shim',
          ...repositoryOnlyApp,
        }),
        isPerUserGitHubEnabled: () => true,
        getUserGithubToken: mock(async () => 'user-token'),
      },
      origin: asUser,
      options: { codebaseId: 'codebase-1' },
    });
    expect(dagCall()?.config.envVars?.GH_TOKEN).toBe('user-token');
    expect(resolveInstallationToken).not.toHaveBeenCalled();
  });

  it('each execution of a run gets its own git credential, of which only the hash is stored', async () => {
    const recordHash = mock(async (_id: string, _metadata: Record<string, unknown>) => true);
    const store = makeStore({
      getCodebase: demoCodebase('https://github.com/acme/demo'),
      updateWorkflowRunMetadataIfRunning: recordHash,
    });
    const deps: WorkflowDeps = {
      ...makeDeps(store),
      githubApp: () => ({
        resolveInstallationToken: mock(async () => 'bot-token'),
        installCliShim: () => '/archon/bin/gh-shim',
        ...repositoryOnlyApp,
      }),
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
      storage_key: null,
      kind: 'folder' as const,
    }));
    const folderRun = async (deps: Partial<WorkflowDeps> = {}) => {
      const resolveInstallationToken = mock(async () => 'bot-token');
      await startWorkflow({
        deps: {
          ...makeDeps(makeStore({ getCodebase: folderCodebase })),
          githubApp: () => ({
            resolveInstallationToken,
            installCliShim: () => '/archon/bin/gh-shim',
            installCredentialHelper: () => '/archon/bin/git-credential-archon',
          }),
          ...deps,
        },
        origin: asUser,
        options: { codebaseId: 'codebase-1' },
      });
      return { envVars: dagCall()?.config.envVars, resolveInstallationToken };
    };

    // With or without a tokenRepositories entry: the source, not the env, enforces its reach.
    it('gets Archon’s git helper and its credential, and no GH_TOKEN', async () => {
      const { envVars, resolveInstallationToken } = await folderRun();
      expect(resolveInstallationToken).not.toHaveBeenCalled();
      expect(envVars).not.toHaveProperty('GH_TOKEN');
      expect(envVars?.ARCHON_GIT_CREDENTIAL).toStartWith(`${makeRun().id}.`);
      expect(envVars?.GIT_CONFIG_PARAMETERS).toContain(
        "'credential.https://github.com.helper=!'\\''/archon/bin/git-credential-archon'\\'' --stop-on-failure'"
      );
      expect(dagCall()?.config.protectedEnvKeys).toContain('GIT_CONFIG_PARAMETERS');
    });

    it("leaves a per-user run's GitHub identity to its user", async () => {
      const { envVars } = await folderRun({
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
        githubApp: () => ({
          resolveInstallationToken: mock(async () => 'bot-token'),
          installCliShim: () => '/archon/bin/gh-shim',
          ...repositoryOnlyApp,
        }),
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
          number: 7,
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
        githubApp: () => ({
          resolveInstallationToken,
          installCliShim: () => '/archon/bin/gh-shim',
          ...repositoryOnlyApp,
        }),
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
          githubApp: () => ({
            resolveInstallationToken,
            installCliShim: () => '/archon/bin/gh-shim',
            ...repositoryOnlyApp,
          }),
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
    'blocks a %s continuation on an unusable project credential before DAG entry',
    async status => {
      const store = makeStore();
      const selectRunCredential = mock(
        async (): Promise<RunCredentialSelection> =>
          stored('client', 'project', 'api_key', async () => ({
            state: 'unusable',
            source: 'archon',
            evidence: 'stored credential unreadable',
          }))
      );
      const result = await startWorkflow({
        deps: { ...makeDeps(store), selectRunCredential },
        options: {
          codebaseId: 'project-b',
          ...resumeOf(makeRun({ status }), [['completed', { output: 'done' }]]),
        },
      });
      if (result.success) throw new Error('Expected credential refusal');
      expect(result.error).toBe(
        "Credential preflight failed for provider 'claude' (vendor 'anthropic'): credential cannot be used: stored credential unreadable"
      );
      expect(selectRunCredential).toHaveBeenCalledWith('project-b', 'anthropic');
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
    const deliver = mock<Deliver>(async (): Promise<never> => {
      throw new Error('delivery must not be asked for an unconsumed credential');
    });
    const result = await startWorkflow({
      deps: {
        ...withProviderEnv(deliver),
        selectRunCredential: mock(
          async (): Promise<RunCredentialSelection> =>
            stored('work', 'install', 'oauth', storedStatus)
        ),
        getAgentProvider: nativeAuth('usable').getAgentProvider,
      },
      workflow: makeWorkflow({ provider: 'pi', model: 'anthropic/claude-sonnet-4-5' }),
    });
    expect(result.success).toBe(true);
    expect(storedStatus).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(mockExecuteDagWorkflow).toHaveBeenCalledTimes(1);
  });

  it('a Pi node on a stored subscription gets its grant as request data, never env', async () => {
    const grant = {
      vendor: 'openai',
      kind: 'oauth',
      grant: { access: 'pi-grant-access', refresh: 'pi-grant-refresh' },
    } as const;
    const current = async (): Promise<typeof grant> => grant;
    const deliver = mock<Deliver>(async () => ({
      providers: { pi: { env: {}, userCredentials: [grant], current } },
      protectedValues: ['pi-grant-access', 'pi-grant-refresh'],
    }));
    const result = await startWorkflow({
      deps: {
        ...withProviderEnv(deliver),
        selectRunCredential: mock(
          async (): Promise<RunCredentialSelection> => stored('work', 'install', 'oauth')
        ),
        getAgentProvider: nativeAuth('unusable').getAgentProvider,
      },
      workflow: makeWorkflow({ provider: 'pi', model: 'openai-codex/gpt-5.5' }),
    });
    expect(result.success).toBe(true);
    expect(deliver).toHaveBeenCalledWith([{ vendor: 'openai', name: 'work' }], ['pi']);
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
        preCreatedRun: makeRun({ status: 'pending' }),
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

  it('a model listing that could not be read starts the run and records a warning event', async () => {
    const store = makeStore();
    const listRunModels = mock(async () => ({
      state: 'failed' as const,
      reason: 'discovery is down',
    }));
    const result = await startWorkflow({
      deps: { ...makeDeps(store), listRunModels },
      workflow: makeWorkflow({ model: 'sonnet', effort: 'high' }),
    });
    expect(result.success).toBe(true);
    expect(listRunModels).toHaveBeenCalledWith('claude', []);
    expect(recordedEvents(store, 'model_effort_check_inconclusive')).toEqual([
      {
        workflow_run_id: 'run-123',
        event_type: 'model_effort_check_inconclusive',
        data: { provider: 'claude', reason: 'discovery is down' },
      },
    ]);
  });

  it('a delivery refusal after a successful check blocks rather than using ambient credentials', async () => {
    const deliver = mock<Deliver>(async () => {
      throw new StoredCredentialDeliveryError('anthropic', {
        state: 'check_failed',
        source: 'archon',
        evidence: 'refresh unavailable',
      });
    });
    const result = await startWorkflow({ deps: withProviderEnv(deliver) });
    if (result.success) throw new Error('Expected credential refusal');
    expect(result.error).toBe(
      "Credential preflight failed for provider 'claude' (vendor 'anthropic'): could not verify: refresh unavailable"
    );
    expect(deliver).toHaveBeenCalledWith([{ vendor: 'anthropic', name: 'work' }], ['claude']);
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
  });

  it('a stored check that stays inconclusive at delivery refuses without a run-started warning', async () => {
    const store = makeStore();
    const inconclusive = {
      state: 'check_failed',
      source: 'archon',
      evidence: 'refresh unavailable',
    } as const;
    const deliver = mock<Deliver>(async () => {
      throw new StoredCredentialDeliveryError('anthropic', inconclusive);
    });
    const result = await startWorkflow({
      deps: {
        ...withProviderEnv(deliver, makeDeps(store)),
        selectRunCredential: mock(
          async (): Promise<RunCredentialSelection> =>
            stored('work', 'install', 'oauth', async () => inconclusive)
        ),
      },
    });
    if (result.success) throw new Error('Expected credential refusal');
    expect(result.error).toEndWith('could not verify: refresh unavailable');
    expect(recordedEvents(store, 'credential_check_inconclusive')).toEqual([]);
    expect(credentialSourceEvents(store)).toEqual([]);
    expect(mockExecuteDagWorkflow).not.toHaveBeenCalled();
  });
});

describe("the run's repository for its exec nodes", () => {
  /** What the run's exec nodes receive: the value in scope while its DAG executes. */
  async function delivered(input: Parameters<typeof startWorkflow>[0]): Promise<unknown> {
    let value: string | undefined;
    mockExecuteDagWorkflow.mockImplementation(async () => {
      value = currentRunScope()?.repository;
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
        storage_key: null,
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
        preCreatedRun: makeRun({ status: 'pending' }),
        execContext: { kind: 'container', containerId: 'cid' },
        container: { envId: 'env-x', writeBack: 'approve', backend: containerBackend() },
      },
    });
    expect(value).toBe('');
    expect(store.getCodebase).not.toHaveBeenCalled();
  });
});
