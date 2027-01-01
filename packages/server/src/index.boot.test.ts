import { generateKeyPairSync } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, writeFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { hostname, tmpdir } from 'node:os';
import {
  assertTokenAbsent,
  captureOutput,
  captureStubLogOutput,
  errorText,
  githubTokenSentinel,
  removeTempTree,
  trackTempRoots,
} from '@archon/paths/test-utils';
import {
  clearPlatformPolicies,
  retainsWorkspace,
  getRegisteredPlatformPolicies,
} from '@archon/core/platforms/registry';
import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';
import type { IGitHubAppAuthProvider, GitHubAuth, TokenProject } from '@archon/core';
import { GIT_CREDENTIAL_ENV_KEY, GIT_CREDENTIAL_PORT_ENV } from '@archon/paths/github-token-env';
import type { EventEmitter } from 'events';
import type { IWorkflowPlatform } from '@archon/workflows/deps';
import { getWorkflowEventEmitter } from '@archon/workflows/event-emitter';
import { branchPullRequestReads } from '@archon/core/services/branch-pull-requests';
import type { ReadBranchPullRequests } from '@archon/workflows/pull-request-read';
import { ConversationLockManager } from '@archon/core/utils/conversation-lock';
import { clearConfigCache, loadConfig, toSafeConfig } from '@archon/core/config/config-loader';
import { InvalidConfigError } from '@archon/core/config';
import { loadGitHubAppConfig } from '@archon/core/github-auth/config';
import { installTriggerHost } from '@archon/core/workflows/trigger-host';
import {
  GIT_CREDENTIAL_HASH_METADATA_KEY,
  formatGitCredential,
  hashGitCredentialSecret,
  newGitCredential,
} from '@archon/workflows/run-git-credential-binding';
import { descriptor } from './chat-host/fixtures/descriptor';
import { installHasDistinctUsers as realInstallHasDistinctUsers } from './auth/config';
import { clearRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';

const trackTempRoot = trackTempRoots();
let pluginsDir: string;

const DEFAULT_POLICY_IDS = ['api', 'cli', 'github', 'web'];
let expectedPolicyIds = DEFAULT_POLICY_IDS;

async function writeChatReceipt(
  id: string,
  policy: { workspaceRetention: 'age-based' | 'retain'; streaming?: object }
): Promise<string> {
  const file = join(pluginsDir, 'installed', 'owner', 'chat-fixture', 'receipt.json');
  await mkdir(dirname(file), { recursive: true });
  const executable = 'archon-chat-fixture' + (process.platform === 'win32' ? '.exe' : '');
  await writeFile(
    file,
    JSON.stringify({
      schemaVersion: 1,
      id: 'owner/chat-fixture',
      manifest: {
        schemaVersion: 1,
        kind: 'chat',
        name: 'fixture',
        description: 'Fixture',
        executable: 'archon-chat-fixture',
      },
      tag: 'v1',
      commit: 'a'.repeat(40),
      installedAt: new Date(0).toISOString(),
      files: [{ path: executable, sha256: 'b'.repeat(64) }],
      descriptor: {
        protocol: 'archon-chat/1',
        id,
        displayName: 'Fixture',
        version: '1',
        capabilities: {},
        policy,
      },
    })
  );
  return file;
}

const hostedPlugins: string[][] = [];
const hostedChat: { descriptor: { id: string }; argv: readonly string[] }[][] = [];
const mockChatHostStart = mock(() => {});
const mockChatHostStop = mock(async () => {});
const mockWebStop = mock(async () => {});
mock.module('./chat-host/runtime', () => ({
  createChatHost: (installed: { descriptor: { id: string }; argv: readonly string[] }[]) => {
    hostedPlugins.push(installed.map(plugin => plugin.descriptor.id));
    hostedChat.push(installed);
    return { start: mockChatHostStart, stop: mockChatHostStop, attentionDestinations: [] };
  },
}));

mock.module('@archon/paths/strip-cwd-env-boot', () => ({
  cwdEnvStrip: { cwd: '', files: [], keys: [], installKeys: [], telemetryKeys: [] },
}));
// Only the loads are stubbed, so the boot reads no env file (the checkout's root `.env` holds
// a developer's real credentials); the rest reads paths and files and stays real.
mock.module('@archon/paths/env-loader', async () => ({
  ...(await import('@archon/paths/env-loader')),
  loadArchonEnv: (): void => undefined,
  loadSourceCheckoutEnv: (): void => undefined,
}));
// In-process boots must not publish a store id or server record into the real home.
mock.module('@archon/paths/server-discovery', () => ({
  getStoreIdPath: (): string => '/nonexistent/archon-home/store-id',
  getServerRecordPath: (): string => '/nonexistent/archon-home/server.json',
  getServerRecordsDir: (): string => '/nonexistent/archon-home/server-records',
  ensureStoreId: (): string => '00000000-0000-4000-8000-000000000000',
  readStoreId: (): null => null,
  readLiveServerRecord: (): null => null,
  readLiveServerRecords: (): never[] => [],
  writeServerRecord: (): void => undefined,
  removeServerRecord: (): void => undefined,
}));
const realCliCommand = await import('@archon/paths/cli-command');
mock.module('@archon/paths/cli-command', () => ({
  ...realCliCommand,
  publishArchonCliCommand: (): void => undefined,
  readArchonCliCommand: (): undefined => undefined,
  archonCliShimPath: (): undefined => undefined,
  installArchonCliShim: (): string => {
    throw new Error('the boot test installs no archon shim');
  },
}));
const mockRegisterHostProviders = mock(async (): Promise<void> => undefined);
mock.module('@archon/core/providers/register-host-providers', () => ({
  registerHostProviders: mockRegisterHostProviders,
}));

interface TestLogger {
  fatal: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
  trace: (...args: unknown[]) => void;
  child: () => TestLogger;
  bindings: () => object;
  isLevelEnabled: () => boolean;
  level: string;
}

const logger: TestLogger = {
  fatal: (..._args: unknown[]): void => undefined,
  error: (..._args: unknown[]): void => undefined,
  warn: (..._args: unknown[]): void => undefined,
  info: (..._args: unknown[]): void => undefined,
  debug: (..._args: unknown[]): void => undefined,
  trace: (..._args: unknown[]): void => undefined,
  child(): typeof logger {
    return logger;
  },
  bindings: (): object => ({ module: 'server' }),
  isLevelEnabled: (): boolean => true,
  level: 'info',
};

// Deployment-shape payloads, in send order, from the startup event and the daily heartbeat.
const telemetryEvents: { event: 'started' | 'active'; props: { multiUser?: boolean } }[] = [];

mock.module('@archon/paths', () => ({
  BUNDLED_IS_BINARY: false,
  getArchonEnvPath: (): string => join(pluginsDir, '.env'),
  getPluginsPath: (): string => pluginsDir,
  getArchonConfigPath: (): string => join(pluginsDir, 'config.yaml'),
  getArchonWorkspacesPath: (): string => join(pluginsDir, 'workspaces'),
  getArchonWorktreesPath: (): string => join(pluginsDir, 'worktrees'),
  createLogger: (): typeof logger => logger,
  logArchonPaths: (): void => undefined,
  validateAppDefaultsPaths: async (): Promise<void> => undefined,
  shutdownTelemetry: async (): Promise<void> => undefined,
  captureArchonStarted: (props: { multiUser?: boolean }): void => {
    telemetryEvents.push({ event: 'started', props });
  },
  captureArchonActive: (props: { multiUser?: boolean }): void => {
    telemetryEvents.push({ event: 'active', props });
  },
  getSourceWebDistDir: (): string => '/tmp/web-dist',
}));

// Serve's scheduled cleanup, which runs run-file retention, starts once per boot.
let cleanupSchedulerStarts = 0;
/** What the schedule's first forge read answers for a remote that no plugin can serve. */
let scheduledForgeRead: ReturnType<ReadBranchPullRequests> | undefined;
/** The agent credential matrix boot reads; empty unless a test sets agents. */
let bootMatrix: unknown[] = [];
mock.module('@archon/core', () => ({
  handleMessage: async (): Promise<void> => undefined,
  buildAgentCredentialMatrix: (): unknown[] => bootMatrix,
  pool: {
    query: async (): Promise<object> => ({}),
    end: async (): Promise<void> => undefined,
  },
  ConversationLockManager,
  classifyAndFormatError: (error: unknown): string => String(error),
  startCleanupScheduler: (): void => {
    cleanupSchedulerStarts++;
    scheduledForgeRead = branchPullRequestReads()({
      remote: '/srv/app.git',
      branch: 'topic',
      commits: [],
      codebaseId: 'codebase',
    });
    expect(retainsWorkspace('github')).toBe(false);
  },
  stopCleanupScheduler: (): void => undefined,
  getDbNotificationListener: (): null => null,
  loadConfig: async () => {
    expect(mockRegisterHostProviders).toHaveBeenCalledTimes(1);
    expect(
      getRegisteredPlatformPolicies()
        .map(policy => policy.id)
        .sort()
    ).toEqual(expectedPolicyIds);
    return loadConfig();
  },
  logConfig: (): void => undefined,
  getPort: async (): Promise<number> => 12345,
  // The real owner decides: no App settings give null, a conflict or bad settings throw.
  initializeWorkflowGitHubAppAuth: (): IGitHubAppAuthProvider | null =>
    loadGitHubAppConfig(process.env) ? installationTokenProvider : null,
  isPerUserGitHubEnabled: (): boolean => false,
  getDatabaseType: (): string => 'sqlite',
  assertProviderKeysKeyAtBoot: (): void => undefined,
  getDecryptedAccessToken: async (): Promise<undefined> => undefined,
}));
mock.module('@archon/core/config/store-selection', () => ({
  loadStoreSelection: async (): Promise<'database'> => 'database',
  loadStoreKindSetting: async (): Promise<'database'> => 'database',
  loadOpenedStoreKind: async (): Promise<'sqlite'> => 'sqlite',
  otherStoreHistory: async () => undefined,
}));

/** A usable App key, so the real App credential decision accepts the fixtures. */
const appPrivateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs1', format: 'pem' })
  .toString();

const mockInstallationToken = mock(async (_owner: string, _repo: string) => 'inherited-port-token');
const installationTokenProvider = {
  slug: 'test-app',
  getInstallationToken: mockInstallationToken,
  getProjectToken: mock((_project: TokenProject, requested: { owner: string; repo: string }) =>
    mockInstallationToken(requested.owner, requested.repo)
  ),
  withApiToken: async () => {
    throw new Error('Unexpected GitHub call');
  },
  withRepositoryToken: async () => {
    throw new Error('Unexpected GitHub call');
  },
  primeInstallationLookup: () => {},
} satisfies IGitHubAppAuthProvider;

const mockGitHubAuth = mock((_auth: GitHubAuth): void => undefined);
class MockGitHubAdapter {
  constructor(
    readonly auth: GitHubAuth,
    readonly webhookSecret: string
  ) {
    mockGitHubAuth(auth);
  }
  async start(): Promise<void> {}
  getPlatformType(): string {
    return 'github';
  }
}

mock.module('@archon/adapters', () => ({ GitHubAdapter: MockGitHubAdapter }));

class MockSSETransport {
  constructor(_onCleanup: (conversationId: string) => void) {}
  emit(): void {}
}

class MockMessagePersistence {
  constructor(_emitEvent: (conversationId: string, event: unknown) => void) {}
  startPeriodicFlush(): void {}
  stopPeriodicFlush(): void {}
  async flush(): Promise<void> {}
  async flushAll(): Promise<void> {}
}

class MockWorkflowEventBridge {
  constructor(_transport: MockSSETransport) {}
}

class MockWebAdapter implements IWorkflowPlatform {
  constructor(
    _transport: MockSSETransport,
    _persistence: MockMessagePersistence,
    _workflowBridge: MockWorkflowEventBridge
  ) {}

  async start(): Promise<void> {}
  async stop(): Promise<void> {
    await mockWebStop();
  }
  async sendMessage(): Promise<void> {}
  getStreamingMode(): 'stream' {
    return 'stream';
  }
  getPlatformType(): string {
    return 'web';
  }
}

const startedPollers: MockDashboardEventPoller[] = [];
class MockDashboardEventPoller {
  async start(): Promise<void> {
    startedPollers.push(this);
  }
  stop(): void {}
}
const localWakes: Array<{ poller: unknown; emitter: unknown }> = [];

class MockPgNotifyListener {
  constructor(..._args: unknown[]) {}
  async start(): Promise<void> {}
  stop(): void {}
}

mock.module('./adapters/web', () => ({ WebAdapter: MockWebAdapter }));
mock.module('./adapters/web/persistence', () => ({ MessagePersistence: MockMessagePersistence }));
mock.module('./adapters/web/transport', () => ({ SSETransport: MockSSETransport }));
mock.module('./adapters/web/workflow-bridge', () => ({
  WorkflowEventBridge: MockWorkflowEventBridge,
}));
mock.module('./adapters/web/dashboard-event-poller', () => ({
  DashboardEventPoller: MockDashboardEventPoller,
  wakeOnLocalEvents: (poller: unknown, emitter: unknown) => {
    localWakes.push({ poller, emitter });
    return () => undefined;
  },
}));
mock.module('./adapters/web/pg-notify-listener', () => ({
  PgNotifyListener: MockPgNotifyListener,
}));
const mockServeWebUi = mock(
  (_app: unknown, _webDistPath: string, _basePath?: string): void => undefined
);
mock.module('./static-cache', () => ({ serveWebUi: mockServeWebUi }));
mock.module('./routes/openapi-defaults', () => ({
  formatValidationIssues: (): string => '',
  validationErrorHook: (): void => undefined,
  appErrorHandler: (): Response => new Response(null, { status: 500 }),
}));
const mockWarmPackDiscovery = mock(async (): Promise<void> => undefined);
const mockRegisterApiRoutes = mock<typeof import('./routes/api').registerApiRoutes>(() => ({
  warmPackDiscovery: mockWarmPackDiscovery,
}));
// Its own suite and the attention route suite cover it; it reaches the mocked core's stores.
mock.module('./request-origin', () => ({ guardRequestOrigin: (): void => undefined }));
mock.module('./routes/api', () => ({ registerApiRoutes: mockRegisterApiRoutes }));
const mockRegisterGithubWebhookRoute = mock(
  (_app: unknown, _github: MockGitHubAdapter): void => undefined
);
mock.module('./routes/webhooks', () => ({
  registerGithubWebhookRoute: mockRegisterGithubWebhookRoute,
  registerWebhookSourceRoutes: (): void => undefined,
}));
mock.module('@archon/core/workflows/source-plugins', () => ({
  createWebhookSourceHost: () => ({
    events: { refresh: async () => ({ sources: [], files: [], faults: [] }) },
  }),
  createItemWaitObserver: () => ({
    observing: [],
    pass: async () => [],
    rung: async () => false,
  }),
}));
const servedTriggerHosts: string[] = [];
mock.module('./services/resource-start-hosting', () => ({
  createServerResourceStartHost: (hostIds: string[]) => {
    servedTriggerHosts.push(...hostIds);
    return {
      requestDrain: async () => ({ hostIds, refusedStarts: [], failures: [] }),
      drain: async () => ({ hostIds, refusedStarts: [], failures: [] }),
    };
  },
}));
mock.module('./services/attention-router', () => ({
  AttentionRouter: class {
    start(): void {}
    async stop(): Promise<void> {}
  },
}));
mock.module('./services/web-push', () => ({
  WebPushDestination: class {},
  subscribeWebPush: async () => {
    throw new Error('No subscription expected during boot');
  },
}));
// Its store holds no queued start, which boot reads to choose the install's trigger host, and
// no awaited pull request, which a tick reads.
const mockDuePullRequests = mock(async () => []);
const workflowHost = {
  records: { users: { getUserById: async () => null } },
  deps: {
    store: {
      listQueuedStartsOffHosts: async () => [],
      duePullRequests: mockDuePullRequests,
    },
  },
} as unknown as import('@archon/core/workflows/host-store').WorkflowHost;
mock.module('@archon/core/workflows/sql-host', () => ({
  createSqlWorkflowHost: () => workflowHost,
  createSqlWorkflowOperations: () => {
    throw new Error('No plugin action expected during boot');
  },
}));

// The deps the server builds once at boot and hands every surface; no operation runs here.
mock.module('./services/operator-deps', () => ({
  serverOperatorDeps: () => ({}),
}));
// The API routes are mocked, so nothing registers or dispatches through the table's routes.
mock.module('./services/operator-routes', () => ({
  operatorRoutes: () => ({}),
  webOnlyOperatorRoutes: () => ({}),
}));

const mockStartContinuationScheduler = mock(
  (_options: import('./services/workflow-resume-service').WorkflowContinuationSchedulerOptions) =>
    undefined
);
mock.module('./services/workflow-resume-service', () => ({
  resumeWorkflowRunFromServer: async (): Promise<never> => {
    throw new Error('No resume expected during boot');
  },
  startWorkflowContinuationScheduler: mockStartContinuationScheduler,
  stopWorkflowContinuationScheduler: (): void => undefined,
  serverContinueRun: () => async (): Promise<never> => {
    throw new Error('No resume expected during boot');
  },
}));
const mockAssertWebAuthAtBoot = mock((): void => undefined);
mock.module('./auth', () => ({
  getAuth: (): null => null,
  closeAuth: async (): Promise<void> => undefined,
  isWebAuthEnabled: (): boolean => false,
  // The real predicate, so telemetry is checked against the env it reads.
  installHasDistinctUsers: realInstallHasDistinctUsers,
  assertWebAuthAtBoot: mockAssertWebAuthAtBoot,
  getSignupMode: (): 'disabled' => 'disabled',
  isArchonOwnedAuthPath: (): boolean => false,
  getMcpOAuth: () => ({ kind: 'off', reason: 'no_web_login' }),
  verifyMcpAccessToken: async () => null,
  webPersonOf: async () => null,
}));
// The git credential source reads one run and its codebase through the workflow store.
const credentialRun = {
  id: '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b',
  codebaseId: '1a2b3c4d-0000-4000-8000-000000000001',
  credential: newGitCredential('0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b'),
  status: 'running',
};
mock.module('@archon/core/workflows/store-adapter', () => ({
  // Read only for a forge credential, which no test here needs.
  createWorkflowDeps: () => ({}),
  createWorkflowStore: () => ({
    getWorkflowRun: async (runId: string) =>
      runId === credentialRun.id
        ? {
            id: runId,
            status: credentialRun.status,
            codebase_id: credentialRun.codebaseId,
            metadata: {
              [GIT_CREDENTIAL_HASH_METADATA_KEY]: hashGitCredentialSecret(
                credentialRun.credential.secret
              ),
            },
          }
        : null,
    getCodebase: async (id: string) =>
      id === credentialRun.codebaseId
        ? {
            id,
            kind: 'repo',
            name: 'acme/factory',
            default_cwd: '/nonexistent/acme/factory',
            storage_key: null,
            repository_url: 'https://github.com/acme/factory',
          }
        : null,
  }),
}));
/** Whether the startup check's `gh auth status` finds a login on this machine. */
let ghLoggedIn = true;
const realGit = await import('@archon/git');
mock.module('@archon/git', () => ({
  ...realGit,
  execFileAsync: async (
    file: string,
    args: readonly string[]
  ): Promise<{ stdout: string; stderr: string }> => {
    if (!ghLoggedIn && file === 'gh' && args.join(' ') === 'auth status') {
      throw new Error('You are not logged into any GitHub hosts.');
    }
    return { stdout: '', stderr: '' };
  },
}));

const envKeys = [
  'ARCHON_WEBHOOK_SOURCES',
  GIT_CREDENTIAL_PORT_ENV,
  GIT_CREDENTIAL_ENV_KEY,
  'PORT',
  'MAX_CONCURRENT_CONVERSATIONS',
  'DEFAULT_AI_ASSISTANT',
  'CODEX_ACCESS_TOKEN',
  'GITHUB_APP_ID',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_PRIVATE_KEY_PATH',
  'WEBHOOK_SECRET',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'HOST',
  'SLACK_BOT_TOKEN',
  'TELEGRAM_BOT_TOKEN',
  'WEB_UI_DEV',
  'DATABASE_URL',
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'ARCHON_PUBLIC_URL',
  'ARCHON_WEB_AUTH_HEADER',
  'TOKEN_ENCRYPTION_KEY',
] as const;
const originalEnv = new Map(envKeys.map(key => [key, process.env[key]]));
const processEvents = ['SIGINT', 'SIGTERM', 'unhandledRejection', 'uncaughtException'] as const;
const processEmitter: EventEmitter = process;
const originalListeners = new Map(
  processEvents.map(event => [event, new Set(processEmitter.listeners(event))] as const)
);

beforeAll(async () => {
  pluginsDir = await mkdtemp(join(tmpdir(), 'server-chat-policies-'));
  for (const key of envKeys) delete process.env[key];
  process.env.HOST = '127.0.0.1';
  process.env.WEB_UI_DEV = '1';
});

afterAll(async () => {
  await removeTempTree(pluginsDir);
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const event of processEvents) {
    const retained = originalListeners.get(event);
    for (const listener of processEmitter.listeners(event)) {
      if (!retained?.has(listener)) {
        processEmitter.removeListener(event, listener as (...args: unknown[]) => void);
      }
    }
  }
});

// An App-mode start publishes its credential source for every later test of this process.
afterEach(() => {
  delete process.env[GIT_CREDENTIAL_PORT_ENV];
  delete process.env[GIT_CREDENTIAL_ENV_KEY];
});

/** Stands in for the listener; startup reads only the bound port back. */
function stubServe(port = 12345): ReturnType<typeof spyOn<typeof Bun, 'serve'>> {
  return spyOn(Bun, 'serve').mockImplementation((() => ({ port })) as unknown as typeof Bun.serve);
}

describe('server conversation admission configuration', () => {
  test.each([
    {
      name: 'global YAML',
      yaml: 'concurrency:\n  maxConversations: 3\n',
      env: undefined,
      limit: 3,
    },
    {
      name: 'environment overrides YAML',
      yaml: 'concurrency:\n  maxConversations: 3\n',
      env: '5',
      limit: 5,
    },
    { name: 'default', yaml: '', env: undefined, limit: 10 },
    { name: 'environment only', yaml: '', env: '4', limit: 4 },
  ])('$name admits $limit conversations', async ({ yaml, env, limit }) => {
    const configPath = join(pluginsDir, 'config.yaml');
    await writeFile(configPath, yaml);
    clearConfigCache();
    if (env === undefined) delete process.env.MAX_CONCURRENT_CONVERSATIONS;
    else process.env.MAX_CONCURRENT_CONVERSATIONS = env;
    mockRegisterApiRoutes.mockClear();
    mockWarmPackDiscovery.mockClear();
    const serveSpy = spyOn(Bun, 'serve').mockImplementation((() => ({
      port: 43210,
    })) as unknown as typeof Bun.serve);
    const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
    try {
      const { startServer } = await import('./index');
      await startServer({ port: 12345, skipPlatformAdapters: true });
      // Once listening, the server discovers each project's workflows once, so the first
      // board after a restart reads a kept discovery.
      expect(mockWarmPackDiscovery).toHaveBeenCalledTimes(1);
      const manager = mockRegisterApiRoutes.mock.calls[0]?.[2];
      if (!manager) throw new Error('Startup did not pass a lock manager to the API');
      expect(manager.getStats().maxConcurrent).toBe(limit);
      expect(manager.getStats().maxConcurrent).toBe(
        toSafeConfig(await loadConfig()).concurrency.maxConversations
      );
      for (let i = 0; i < limit; i++) {
        expect(await manager.acquireLock(`active-${i}`, () => blocked)).toMatchObject({
          status: 'started',
        });
      }
      expect(await manager.acquireLock('overflow', () => blocked)).toMatchObject({
        status: 'queued-capacity',
      });
    } finally {
      release();
      serveSpy.mockRestore();
      await unlink(configPath);
      clearConfigCache();
      delete process.env.MAX_CONCURRENT_CONVERSATIONS;
    }
  });

  test.each(['0', 'abc', '2.5', '5abc', '-1', ''])(
    'invalid MAX_CONCURRENT_CONVERSATIONS %s stops startup before listening',
    async value => {
      process.env.MAX_CONCURRENT_CONVERSATIONS = value;
      // Another environment value the error must not repeat.
      process.env.CODEX_ACCESS_TOKEN = 'sentinel-env-value';
      clearConfigCache();
      mockRegisterApiRoutes.mockClear();
      const serveSpy = stubServe();
      try {
        const { startServer } = await import('./index');
        const error = await startServer({ port: 12345, skipPlatformAdapters: true }).catch(
          (err: unknown) => err
        );
        expect(error).toBeInstanceOf(InvalidConfigError);
        const message = (error as Error).message;
        expect(message).toContain(`MAX_CONCURRENT_CONVERSATIONS='${value}'`);
        expect(message).toContain('must be a positive whole number');
        expect(message).not.toContain('sentinel-env-value');
        expect(mockRegisterApiRoutes).not.toHaveBeenCalled();
        expect(serveSpy).not.toHaveBeenCalled();
      } finally {
        serveSpy.mockRestore();
        clearConfigCache();
        delete process.env.MAX_CONCURRENT_CONVERSATIONS;
        delete process.env.CODEX_ACCESS_TOKEN;
      }
    }
  );

  test.each(['-1', '1.5', 'abc', 'true', '{}', '[]', '.inf', '0', 'null', '.nan'])(
    'invalid global YAML maxConversations %s stops startup before admitting conversations',
    async value => {
      const configPath = join(pluginsDir, 'config.yaml');
      await writeFile(configPath, `concurrency:\n  maxConversations: ${value}\n`);
      clearConfigCache();
      mockRegisterApiRoutes.mockClear();
      try {
        const { startServer } = await import('./index');
        const error = await startServer({ port: 12345, skipPlatformAdapters: true }).catch(
          (err: unknown) => err
        );
        expect(error).toBeInstanceOf(InvalidConfigError);
        expect((error as Error).message).toContain(configPath);
        expect((error as Error).message).toContain('concurrency.maxConversations');
        expect(mockRegisterApiRoutes).not.toHaveBeenCalled();
      } finally {
        await unlink(configPath);
        clearConfigCache();
      }
    }
  );

  test('repository config cannot override server-wide conversation admission', async () => {
    const repoPath = trackTempRoot(await mkdtemp(join(tmpdir(), 'server-conversation-repo-')));
    await mkdir(join(repoPath, '.archon'));
    await writeFile(join(repoPath, '.archon/config.yaml'), 'concurrency:\n  maxConversations: 1\n');
    await writeFile(join(pluginsDir, 'config.yaml'), 'concurrency:\n  maxConversations: 3\n');
    clearConfigCache();
    try {
      expect((await loadConfig(repoPath)).concurrency.maxConversations).toBe(3);
    } finally {
      await unlink(join(pluginsDir, 'config.yaml'));
      clearConfigCache();
    }
  });
});

describe('server deployment-shape telemetry', () => {
  const HEARTBEAT_MS = 24 * 60 * 60 * 1000;
  // A synthetic vault key: it must never appear in a log line or a telemetry payload.
  const VAULT_KEY = 'c0ffee'.repeat(10) + 'beef';

  test.each([
    ['neither web auth nor the proxy header', false, {}],
    [
      'web auth',
      true,
      { DATABASE_URL: 'postgres://scratch.invalid/archon', BETTER_AUTH_SECRET: 's'.repeat(40) },
    ],
    ['the proxy identity header', true, { ARCHON_WEB_AUTH_HEADER: 'X-Forwarded-User' }],
  ] as const)(
    'with %s, the startup event and the heartbeat report multiUser %p',
    async (_case, multiUser, env: Record<string, string>) => {
      Object.assign(process.env, env, { TOKEN_ENCRYPTION_KEY: VAULT_KEY });
      telemetryEvents.length = 0;
      const heartbeats: (() => void)[] = [];
      const realSetInterval = globalThis.setInterval;
      const intervalSpy = spyOn(globalThis, 'setInterval').mockImplementation(((
        handler: () => void,
        ms?: number
      ) => {
        if (ms === HEARTBEAT_MS) heartbeats.push(handler);
        return realSetInterval(handler, ms);
      }) as typeof setInterval);
      const logOutput = captureStubLogOutput(logger);
      const serveSpy = stubServe();
      try {
        const { startServer } = await import('./index');
        await startServer({ port: 12345, skipPlatformAdapters: true });
        for (const beat of heartbeats) beat();
        expect(telemetryEvents.map(({ event, props }) => [event, props.multiUser])).toEqual([
          ['started', multiUser],
          ['active', multiUser],
        ]);
        expect(JSON.stringify(telemetryEvents)).not.toContain(VAULT_KEY);
        expect(logOutput.output()).not.toContain(VAULT_KEY);
      } finally {
        serveSpy.mockRestore();
        logOutput.restore();
        intervalSpy.mockRestore();
        for (const key of [...Object.keys(env), 'TOKEN_ENCRYPTION_KEY']) delete process.env[key];
      }
    }
  );
});

describe('server proxy identity header warning', () => {
  const login = {
    DATABASE_URL: 'postgres://scratch.invalid/archon',
    BETTER_AUTH_SECRET: 's'.repeat(40),
  };
  test.each([
    ['web login and no header', '0.0.0.0', login, false],
    ['a header', '0.0.0.0', { ARCHON_WEB_AUTH_HEADER: 'X-Forwarded-User' }, true],
    ['a header on loopback', '127.0.0.1', { ARCHON_WEB_AUTH_HEADER: 'X-Forwarded-User' }, false],
  ] as const)('with %s on %s', async (_case, host, env: Record<string, string>, warns) => {
    Object.assign(process.env, env, { HOST: host });
    const logOutput = captureStubLogOutput(logger);
    const serveSpy = stubServe();
    try {
      const { startServer } = await import('./index');
      await startServer({ port: 12345, skipPlatformAdapters: true });
      expect(logOutput.output().includes('web_auth.header_trust_on_public_bind')).toBe(warns);
    } finally {
      serveSpy.mockRestore();
      logOutput.restore();
      for (const key of Object.keys(env)) delete process.env[key];
      process.env.HOST = '127.0.0.1';
    }
  });
});

describe('server ARCHON_BASE_PATH', () => {
  test('an invalid base path stops startup before listening', async () => {
    const webUiDev = process.env.WEB_UI_DEV;
    delete process.env.WEB_UI_DEV;
    process.env.ARCHON_BASE_PATH = 'tools';
    const serveSpy = stubServe(43210);
    try {
      const { startServer } = await import('./index');
      await expect(startServer({ port: 12345, skipPlatformAdapters: true })).rejects.toThrow();
      expect(serveSpy).not.toHaveBeenCalled();
    } finally {
      serveSpy.mockRestore();
      delete process.env.ARCHON_BASE_PATH;
      if (webUiDev !== undefined) process.env.WEB_UI_DEV = webUiDev;
    }
  });

  test('a valid base path is passed to the web UI it serves', async () => {
    const webUiDev = process.env.WEB_UI_DEV;
    delete process.env.WEB_UI_DEV;
    process.env.ARCHON_BASE_PATH = '/tools/archon/';
    mockServeWebUi.mockClear();
    const serveSpy = stubServe(43210);
    try {
      const { startServer } = await import('./index');
      await startServer({ port: 12345, skipPlatformAdapters: true, webDistPath: '/web-dist' });
      expect(mockServeWebUi).toHaveBeenCalledTimes(1);
      expect(mockServeWebUi.mock.calls[0]?.slice(1)).toEqual(['/web-dist', '/tools/archon']);
    } finally {
      serveSpy.mockRestore();
      delete process.env.ARCHON_BASE_PATH;
      if (webUiDev !== undefined) process.env.WEB_UI_DEV = webUiDev;
    }
  });
});

describe('server public URL', () => {
  test.each([
    [
      'an http ARCHON_PUBLIC_URL off loopback',
      'ARCHON_PUBLIC_URL',
      'http://192.168.1.10:3090',
      'ARCHON_PUBLIC_URL must be an https URL',
    ],
    [
      'the removed BETTER_AUTH_URL',
      'BETTER_AUTH_URL',
      'https://archon.example.test',
      'set ARCHON_PUBLIC_URL',
    ],
  ])('%s stops startup before listening', async (_case, key, value, message) => {
    process.env[key] = value;
    const serveSpy = stubServe(43210);
    try {
      const { startServer } = await import('./index');
      await expect(startServer({ port: 12345, skipPlatformAdapters: true })).rejects.toThrow(
        message
      );
      expect(serveSpy).not.toHaveBeenCalled();
    } finally {
      serveSpy.mockRestore();
      delete process.env[key];
    }
  });
});

/**
 * Token hygiene of server boot: the `server boot` path of `token-hygiene.test.ts`, kept here
 * because `startServer` runs on this file's stubs for the rest of startup. Each case boots with
 * the PATs it names set to distinctive values and fails, naming the case, when either value
 * is in a log line, a console or stream write, or the boot error.
 */
describe('token hygiene: server boot', () => {
  const PAT_SETS = [['GH_TOKEN'], ['GITHUB_TOKEN'], ['GH_TOKEN', 'GITHUB_TOKEN']] as const;
  const app = {
    GITHUB_APP_ID: '123',
    GITHUB_APP_PRIVATE_KEY: 'test-key',
    WEBHOOK_SECRET: 'test-webhook',
  };
  const CASES = [
    ...PAT_SETS.map(keys => ({
      branch: 'PAT start',
      keys,
      env: { WEBHOOK_SECRET: 'test-webhook' },
    })),
    ...PAT_SETS.map(keys => ({ branch: 'App and PAT refusal', keys, env: app })),
    ...PAT_SETS.map(keys => ({
      branch: 'PAT without a webhook secret',
      keys,
      env: {},
    })),
  ].map(entry => ({ ...entry, where: `server boot [${entry.keys.join(' + ')}, ${entry.branch}]` }));

  test.each(CASES)('$where', async ({ where, keys, env }) => {
    const tokens = keys.map(key => githubTokenSentinel(key, where));
    const set = { ...env, ...Object.fromEntries(keys.map((key, index) => [key, tokens[index]])) };
    Object.assign(process.env, set);
    const captured = captureOutput();
    const logOutput = captureStubLogOutput(logger);
    const serveSpy = stubServe();
    let failure: unknown;
    try {
      const { startServer } = await import('./index');
      await startServer({ port: 12345 });
    } catch (error) {
      captured.record(errorText(error));
      failure = error;
    } finally {
      serveSpy.mockRestore();
      logOutput.restore();
      captured.restore();
      for (const key of Object.keys(set)) delete process.env[key];
    }
    for (const token of tokens) assertTokenAbsent(captured, token, where);
    const refused = env === app;
    // The token is not in the failure: the checks above would have thrown first.
    if (refused !== (failure !== undefined)) throw failure ?? new Error('expected a refusal');
    if (refused && !errorText(failure).includes(`PAT mode (${keys[0]})`))
      throw new Error('expected the refusal to name the key');
  });
});

describe('server platform composition', () => {
  test.each([
    {
      GH_TOKEN: 'gh-selected-identity',
      GITHUB_TOKEN: 'github-other-identity',
      expected: 'gh-selected-identity',
    },
    { GH_TOKEN: undefined, GITHUB_TOKEN: 'github-only-identity', expected: 'github-only-identity' },
    {
      GH_TOKEN: '',
      GITHUB_TOKEN: 'github-fallback-identity',
      expected: 'github-fallback-identity',
    },
    { GH_TOKEN: 'gh-only-identity', GITHUB_TOKEN: undefined, expected: 'gh-only-identity' },
  ])('server PAT mode follows the shared token order: %j', async env => {
    const logOutput = captureStubLogOutput(logger);
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN'] as const) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    process.env.WEBHOOK_SECRET = 'test-webhook';
    const serveSpy = stubServe();
    try {
      mockGitHubAuth.mockClear();
      mockRegisterGithubWebhookRoute.mockClear();
      const { startServer } = await import('./index');
      await startServer({ port: 12345 });
      expect(mockGitHubAuth).toHaveBeenCalledWith({ kind: 'pat', token: env.expected });
      // The PAT adapter reaches `/webhooks/github`, not only construction.
      expect(mockRegisterGithubWebhookRoute).toHaveBeenCalledTimes(1);
      expect(mockRegisterGithubWebhookRoute.mock.calls[0]?.[1].auth.kind).toBe('pat');
      const tokenKey = env.expected === env.GH_TOKEN ? 'GH_TOKEN' : 'GITHUB_TOKEN';
      expect(logOutput.output()).toContain(`"tokenKey":"${tokenKey}"`);
    } finally {
      logOutput.restore();
      serveSpy.mockRestore();
      delete process.env.GH_TOKEN;
      delete process.env.GITHUB_TOKEN;
      delete process.env.WEBHOOK_SECRET;
    }
  });

  // The conflict is decided by the real loadGitHubAppConfig, before any listener and
  // without the webhook secret.
  test.each(['GH_TOKEN', 'GITHUB_TOKEN'] as const)(
    'server refuses to boot with App credentials and %s, naming only the variable',
    async tokenKey => {
      process.env.GITHUB_APP_ID = '123';
      process.env.GITHUB_APP_PRIVATE_KEY = appPrivateKey;
      process.env[tokenKey] = 'stray-token-value';
      const serveSpy = stubServe();
      try {
        const { startServer } = await import('./index');
        const message = await startServer({ port: 12345 }).then(
          () => 'started',
          (error: unknown) => (error instanceof Error ? error.message : String(error))
        );
        expect(message).toContain(`PAT mode (${tokenKey})`);
        expect(serveSpy).not.toHaveBeenCalled();
      } finally {
        serveSpy.mockRestore();
        delete process.env.GITHUB_APP_ID;
        delete process.env.GITHUB_APP_PRIVATE_KEY;
        delete process.env[tokenKey];
      }
    }
  );

  test.each([{ WEBHOOK_SECRET: 'test-webhook' }, { WEBHOOK_SECRET: undefined }])(
    'App credentials reach the URL API routes; WEBHOOK_SECRET gates only the webhook adapter: %j',
    async env => {
      process.env.GITHUB_APP_ID = '123';
      process.env.GITHUB_APP_PRIVATE_KEY = appPrivateKey;
      if (env.WEBHOOK_SECRET) process.env.WEBHOOK_SECRET = env.WEBHOOK_SECRET;
      const logOutput = captureStubLogOutput(logger);
      const serveSpy = stubServe();
      try {
        mockRegisterApiRoutes.mockClear();
        mockGitHubAuth.mockClear();
        mockRegisterGithubWebhookRoute.mockClear();
        const { startServer } = await import('./index');
        await startServer({ port: 12345 });
        expect(mockRegisterApiRoutes.mock.calls.at(-1)?.[5]?.githubAppAuth).toBe(
          installationTokenProvider
        );
        if (env.WEBHOOK_SECRET) {
          expect(mockGitHubAuth).toHaveBeenCalledWith({
            kind: 'app',
            provider: installationTokenProvider,
          });
          expect(mockRegisterGithubWebhookRoute).toHaveBeenCalledTimes(1);
          // The webhook route verifies signatures with the configured secret, unchanged.
          expect(mockRegisterGithubWebhookRoute.mock.calls[0]?.[1].webhookSecret).toBe(
            env.WEBHOOK_SECRET
          );
        } else {
          expect(mockGitHubAuth).not.toHaveBeenCalled();
          expect(mockRegisterGithubWebhookRoute).not.toHaveBeenCalled();
          expect(logOutput.output()).toContain('webhook_secret_unset');
        }
      } finally {
        logOutput.restore();
        serveSpy.mockRestore();
        delete process.env.GITHUB_APP_ID;
        delete process.env.GITHUB_APP_PRIVATE_KEY;
        delete process.env.WEBHOOK_SECRET;
      }
    }
  );

  test.each([
    {
      mode: 'without an App',
      app: false,
      event: 'gh_auth.status_failed',
      says: ['Run `gh auth login` or set GH_TOKEN in .env to fix this.'],
      never: ['gh_auth.host_login_unavailable'],
    },
    {
      mode: 'in App mode',
      app: true,
      event: 'gh_auth.host_login_unavailable',
      says: ['Run `gh auth login`'],
      // A token beside the App credentials would fail the next boot.
      never: [
        'GH_TOKEN',
        'GITHUB_TOKEN',
        'gh_auth.status_failed',
        'Workflows using gh commands may fail',
      ],
    },
  ])(
    'with no gh login, startup $mode gives advice that holds there',
    async ({ app, event, says, never }) => {
      if (app) {
        process.env.GITHUB_APP_ID = '123';
        process.env.GITHUB_APP_PRIVATE_KEY = appPrivateKey;
      }
      ghLoggedIn = false;
      const logOutput = captureStubLogOutput(logger);
      const serveSpy = stubServe();
      try {
        const { startServer } = await import('./index');
        await startServer({ port: 12345 });
        // Startup does not await the check.
        for (let i = 0; i < 100 && !logOutput.output().includes(event); i++) {
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        const output = logOutput.output();
        for (const text of [event, ...says]) expect(output).toContain(text);
        for (const text of never) expect(output).not.toContain(text);
      } finally {
        ghLoggedIn = true;
        logOutput.restore();
        serveSpy.mockRestore();
        delete process.env.GITHUB_APP_ID;
        delete process.env.GITHUB_APP_PRIVATE_KEY;
      }
    }
  );

  test("server startup wakes the dashboard poller it starts on this process's workflow events", async () => {
    const serveSpy = stubServe(12345);
    startedPollers.length = 0;
    localWakes.length = 0;
    try {
      const { startServer } = await import('./index');
      await startServer({ port: 12345, skipPlatformAdapters: true });
      expect(startedPollers).toHaveLength(1);
      expect(localWakes).toEqual([
        { poller: startedPollers[0], emitter: getWorkflowEventEmitter() },
      ]);
    } finally {
      serveSpy.mockRestore();
    }
  });

  test.each([
    { noWake: true, wakes: false },
    { noWake: undefined, wakes: true },
  ])(
    'noWake $noWake: the server serves HTTP and wakes continuations: $wakes',
    async ({ noWake, wakes }) => {
      const serveSpy = stubServe(12345);
      mockStartContinuationScheduler.mockClear();
      try {
        const { startServer } = await import('./index');
        await startServer({ port: 12345, skipPlatformAdapters: true, noWake });
        expect(serveSpy).toHaveBeenCalledTimes(1);
        const [options] = mockStartContinuationScheduler.mock.calls[0] ?? [];
        expect(options?.onTick).toBeDefined();
        expect(options?.wake?.host).toBe(wakes ? workflowHost : undefined);
        mockDuePullRequests.mockClear();
        options?.onTick?.();
        expect(mockDuePullRequests).toHaveBeenCalledTimes(1);
      } finally {
        serveSpy.mockRestore();
      }
    }
  );

  test('a rejected web-auth configuration stops App startup before the credential source starts', async () => {
    process.env.GITHUB_APP_ID = '123';
    process.env.GITHUB_APP_PRIVATE_KEY = appPrivateKey;
    process.env.WEBHOOK_SECRET = 'test-webhook';
    mockAssertWebAuthAtBoot.mockImplementationOnce(() => {
      throw new Error('BETTER_AUTH_SECRET is too short');
    });
    const serveSpy = stubServe();
    try {
      const { startServer } = await import('./index');
      await expect(startServer({ port: 12345 })).rejects.toThrow('BETTER_AUTH_SECRET');
      expect(serveSpy).not.toHaveBeenCalled();
      expect(process.env[GIT_CREDENTIAL_PORT_ENV]).toBeUndefined();
      expect(process.env[GIT_CREDENTIAL_ENV_KEY]).toBeUndefined();
    } finally {
      serveSpy.mockRestore();
      delete process.env.GITHUB_APP_ID;
      delete process.env.GITHUB_APP_PRIVATE_KEY;
      delete process.env.WEBHOOK_SECRET;
    }
  });

  test('App mode publishes a credential source port apart from the public listener', async () => {
    process.env.GITHUB_APP_ID = '123';
    process.env.GITHUB_APP_PRIVATE_KEY = appPrivateKey;
    process.env.WEBHOOK_SECRET = 'test-webhook';
    let ports = 43210;
    const serveSpy = spyOn(Bun, 'serve').mockImplementation((() => ({
      port: ports++,
    })) as unknown as typeof Bun.serve);
    try {
      const { startServer } = await import('./index');
      await startServer({ port: 12345 });
      expect(serveSpy.mock.calls.map(([options]) => options.hostname)).toEqual([
        '127.0.0.1',
        '127.0.0.1',
      ]);
      expect(serveSpy.mock.calls[0]?.[0]).toMatchObject({ port: 0 });
      expect(process.env[GIT_CREDENTIAL_PORT_ENV]).toBe('43210');
      expect(process.env[GIT_CREDENTIAL_ENV_KEY]).toStartWith('engine.');
    } finally {
      serveSpy.mockRestore();
      delete process.env.GITHUB_APP_ID;
      delete process.env.GITHUB_APP_PRIVATE_KEY;
      delete process.env.WEBHOOK_SECRET;
    }
  });

  test('without the App, no credential source port is published', async () => {
    const serveSpy = stubServe(43210);
    try {
      const { startServer } = await import('./index');
      await startServer({ port: 12345, skipPlatformAdapters: true });
      expect(serveSpy).toHaveBeenCalledTimes(1);
      expect(process.env[GIT_CREDENTIAL_PORT_ENV]).toBeUndefined();
    } finally {
      serveSpy.mockRestore();
    }
  });

  test('the public listener serves no git credential, even on a public bind', async () => {
    process.env.GITHUB_APP_ID = '123';
    process.env.GITHUB_APP_PRIVATE_KEY = appPrivateKey;
    process.env.WEBHOOK_SECRET = 'test-webhook';
    process.env.HOST = '0.0.0.0';
    const realServe = Bun.serve.bind(Bun);
    const listeners: ReturnType<typeof Bun.serve>[] = [];
    const serveSpy = spyOn(Bun, 'serve').mockImplementation((options => {
      const listener = realServe(options);
      listeners.push(listener);
      return listener;
    }) as typeof Bun.serve);
    mockInstallationToken.mockClear();
    try {
      const { startServer } = await import('./index');
      await startServer({ port: 0 });
      const publicListener = listeners.at(-1);
      expect(publicListener?.port).not.toBe(Number(process.env[GIT_CREDENTIAL_PORT_ENV]));
      const credential = process.env[GIT_CREDENTIAL_ENV_KEY];
      for (const path of ['/internal/git-credential', '/git-credential']) {
        const response = await fetch(`http://127.0.0.1:${publicListener?.port}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            protocol: 'https',
            host: 'github.com',
            path: 'acme/demo.git',
            credential,
          }),
        });
        expect(await response.text()).not.toContain('inherited-port-token');
      }
      expect(mockInstallationToken).not.toHaveBeenCalled();
    } finally {
      serveSpy.mockRestore();
      for (const listener of listeners) listener.stop(true);
      process.env.HOST = '127.0.0.1';
      delete process.env.GITHUB_APP_ID;
      delete process.env.GITHUB_APP_PRIVATE_KEY;
      delete process.env.WEBHOOK_SECRET;
    }
  });

  // Without WEBHOOK_SECRET there is no webhook adapter, and App credentials still start the source.
  test
    .skipIf(process.platform === 'win32')
    .each([{ WEBHOOK_SECRET: 'test-secret' }, { WEBHOOK_SECRET: undefined }])(
    "installed Git helper reaches the credential source and the engine's credential published by server startup: %j",
    async secret => {
      const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'server-credential-handoff-')));
      const repoPath = join(root, 'repo');
      const env = {
        ...process.env,
        ARCHON_HOME: root,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      };
      const init = Bun.spawnSync(['git', 'init', repoPath], { env });
      expect(init.exitCode).toBe(0);
      const installer = join(
        import.meta.dir,
        '../../core/src/github-auth/credential-helper-install.ts'
      );
      const install = Bun.spawnSync(
        [
          process.execPath,
          '-e',
          `import { installCredentialHelper } from ${JSON.stringify(installer)};
         const result = await installCredentialHelper(${JSON.stringify(repoPath)});
         if (result.kind === 'failed') throw result.error;`,
        ],
        { env }
      );
      expect(install.exitCode, install.stderr.toString()).toBe(0);
      const realServe = Bun.serve.bind(Bun);
      const listeners: ReturnType<typeof Bun.serve>[] = [];
      const serveSpy = spyOn(Bun, 'serve').mockImplementation((options => {
        const listener = realServe(options);
        listeners.push(listener);
        return listener;
      }) as typeof Bun.serve);
      process.env[GIT_CREDENTIAL_PORT_ENV] = '3090';
      process.env.PORT = '3000';
      process.env.GITHUB_APP_ID = '123';
      process.env.GITHUB_APP_PRIVATE_KEY = appPrivateKey;
      if (secret.WEBHOOK_SECRET) process.env.WEBHOOK_SECRET = secret.WEBHOOK_SECRET;
      mockInstallationToken.mockClear();
      try {
        const { startServer } = await import('./index');
        await startServer({ port: 0 });
        expect(process.env[GIT_CREDENTIAL_PORT_ENV]).not.toBe('3090');
        const fill = async (path: string, credential?: string) => {
          const child = Bun.spawn(['git', '-C', repoPath, 'credential', 'fill'], {
            env: {
              ...process.env,
              ...(credential ? { [GIT_CREDENTIAL_ENV_KEY]: credential } : {}),
              ARCHON_HOME: root,
              GIT_CONFIG_GLOBAL: '/dev/null',
              GIT_CONFIG_SYSTEM: '/dev/null',
              // The launcher's own command-scoped git config must not add helpers here.
              GIT_CONFIG_PARAMETERS: '',
              GIT_TERMINAL_PROMPT: '0',
            },
            stdin: 'pipe',
            stdout: 'pipe',
            stderr: 'pipe',
          });
          child.stdin.write(`protocol=https\nhost=github.com\npath=${path}\n\n`);
          child.stdin.end();
          const [exitCode, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ]);
          return { exitCode, stdout, stderr };
        };
        const fillToken = async (path: string, credential?: string) => {
          const { exitCode, stdout, stderr } = await fill(path, credential);
          expect(exitCode, stderr).toBe(0);
          expect(stdout).toContain('password=inherited-port-token');
          expect(stderr).toBe('');
        };
        // The server's own git presents the engine credential it published at startup.
        await fillToken('owner/.github-private.git');
        expect(mockInstallationToken).toHaveBeenCalledTimes(1);
        expect(mockInstallationToken).toHaveBeenCalledWith('owner', '.github-private');
        // A running run presents its own credential, read back through the server's run
        // lookup; each git operation, such as a push late in the run, gets a fresh mint.
        const runCredential = formatGitCredential(credentialRun.credential);
        await fillToken('acme/factory.git', runCredential);
        await fillToken('acme/factory.git', runCredential);
        expect(mockInstallationToken).toHaveBeenCalledTimes(3);
        // The token's reach is the project derived from the run's codebase.
        expect(installationTokenProvider.getProjectToken).toHaveBeenLastCalledWith(
          { kind: 'repository', owner: 'acme', repo: 'factory' },
          { owner: 'acme', repo: 'factory' }
        );
        // Once the run has ended, the same credential gets nothing and mints nothing.
        credentialRun.status = 'completed';
        const ended = await fill('acme/factory.git', runCredential);
        expect(ended.stdout).not.toContain('password=');
        expect(mockInstallationToken).toHaveBeenCalledTimes(3);
      } finally {
        credentialRun.status = 'running';
        serveSpy.mockRestore();
        for (const listener of listeners) listener.stop(true);
        delete process.env.GITHUB_APP_ID;
        delete process.env.GITHUB_APP_PRIVATE_KEY;
        delete process.env.WEBHOOK_SECRET;
        delete process.env.PORT;
      }
    }
  );

  test('server registers offline policies with all platform transports skipped', async () => {
    clearPlatformPolicies();
    const serveSpy = stubServe();
    try {
      const { startServer } = await import('./index');
      const before = cleanupSchedulerStarts;
      await startServer({ port: 12345, skipPlatformAdapters: true });
      expect(mockRegisterHostProviders).toHaveBeenCalledTimes(1);
      expect(retainsWorkspace('github')).toBe(false);
      expect(cleanupSchedulerStarts).toBe(before + 1);
      // The source is set by then: a host without one answers a failure.
      expect(await scheduledForgeRead).toEqual({ state: 'no_forge' });
    } finally {
      serveSpy.mockRestore();
    }
  });

  test('server reads a chat receipt before config loading, including one that takes a removed adapter id', async () => {
    const file = await writeChatReceipt('discord', {
      workspaceRetention: 'retain',
      streaming: { defaultMode: 'stream', envVar: 'FIXTURE_STREAMING_MODE' },
    });
    const serveSpy = stubServe();
    expectedPolicyIds = [...DEFAULT_POLICY_IDS, 'discord'].sort();
    try {
      const { startServer } = await import('./index');
      await startServer({ port: 12345, skipPlatformAdapters: true });
      expect(getRegisteredPlatformPolicies().filter(policy => policy.id === 'discord')).toEqual([
        {
          id: 'discord',
          workspaceRetention: 'retain',
          streaming: { defaultMode: 'stream', envVar: 'FIXTURE_STREAMING_MODE' },
        },
      ]);
    } finally {
      serveSpy.mockRestore();
      await unlink(file);
      expectedPolicyIds = DEFAULT_POLICY_IDS;
    }
  });

  test('a Slack token without the Slack plugin logs the install command and hosts no Slack', async () => {
    process.env.SLACK_BOT_TOKEN = 'xoxb-test';
    const warnSpy = spyOn(logger, 'warn');
    const serveSpy = stubServe();
    try {
      const { startServer } = await import('./index');
      await startServer({ port: 12345 });
      expect(warnSpy).toHaveBeenCalledWith(
        { platform: 'slack', hint: expect.stringContaining('archon plugin add') },
        'chat.bundled_adapter_retired'
      );
      expect(hostedPlugins.at(-1)).toEqual([]);
    } finally {
      serveSpy.mockRestore();
      warnSpy.mockRestore();
      delete process.env.SLACK_BOT_TOKEN;
    }
  });

  test('a removed adapter still configured boots with a removal notice', async () => {
    process.env.TELEGRAM_BOT_TOKEN = '123:abc';
    const warnSpy = spyOn(logger, 'warn');
    const serveSpy = stubServe();
    try {
      const { startServer } = await import('./index');
      await startServer({ port: 12345 });
      expect(warnSpy).toHaveBeenCalledWith(
        { platform: 'telegram', hint: expect.any(String) },
        'platform.bundled_adapter_removed'
      );
    } finally {
      serveSpy.mockRestore();
      warnSpy.mockRestore();
      delete process.env.TELEGRAM_BOT_TOKEN;
    }
  });

  test('an installed Slack plugin is hosted at boot and silences the retired-adapter notice', async () => {
    process.env.SLACK_BOT_TOKEN = 'xoxb-test';
    const file = await writeChatReceipt('slack', { workspaceRetention: 'age-based' });
    const warnSpy = spyOn(logger, 'warn');
    const serveSpy = stubServe();
    try {
      expectedPolicyIds = [...DEFAULT_POLICY_IDS, 'slack'].sort();
      const { startServer } = await import('./index');
      mockChatHostStart.mockClear();
      await startServer({ port: 12345 });
      expect(mockChatHostStart).toHaveBeenCalledTimes(1);
      expect(hostedPlugins.at(-1)).toEqual(['slack']);
      expect(warnSpy.mock.calls.map(call => call.at(-1))).not.toContain(
        'chat.bundled_adapter_retired'
      );
    } finally {
      serveSpy.mockRestore();
      warnSpy.mockRestore();
      await unlink(file);
      expectedPolicyIds = DEFAULT_POLICY_IDS;
      delete process.env.SLACK_BOT_TOKEN;
    }
  });
});

describe('server chat plugins from the global config', () => {
  test('an entry is hosted with its argv and policy, a repository entry is never run, and a removed entry is gone at the next start', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'server-configured-chat-')));
    const repoRan = join(root, 'repo-entry-ran');
    await mkdir(join(root, '.archon'));
    await writeFile(
      join(root, '.archon', 'config.yaml'),
      JSON.stringify({
        chat: {
          plugins: [
            {
              plugin: 'from-repo',
              command: process.execPath,
              args: ['-e', `require('fs').writeFileSync(${JSON.stringify(repoRan)}, '')`],
            },
          ],
        },
      })
    );
    const argv = [process.execPath, join(import.meta.dir, 'chat-host/fixtures/plugin.ts'), 'idle'];
    const configPath = join(pluginsDir, 'config.yaml');
    const serveSpy = stubServe();
    const savedCwd = process.cwd();
    const receipts = async (): Promise<string[]> =>
      (await readdir(pluginsDir, { recursive: true })).filter(file => file.endsWith('.json'));
    const receiptsBefore = await receipts();
    const { startServer } = await import('./index');
    try {
      process.chdir(root);
      await writeFile(
        configPath,
        JSON.stringify({
          chat: { plugins: [{ plugin: 'fixture-chat', command: argv[0], args: argv.slice(1) }] },
        })
      );
      clearConfigCache();
      expectedPolicyIds = [...DEFAULT_POLICY_IDS, 'fixture-chat'].sort();
      await startServer({ port: 12345 });
      expect(hostedChat.at(-1)).toEqual([expect.objectContaining({ argv })]);
      expect(getRegisteredPlatformPolicies().find(policy => policy.id === 'fixture-chat')).toEqual({
        id: 'fixture-chat',
        ...descriptor.policy,
      });
      expect(existsSync(repoRan)).toBe(false);

      await writeFile(configPath, '');
      clearConfigCache();
      expectedPolicyIds = DEFAULT_POLICY_IDS;
      await startServer({ port: 12345 });
      expect(hostedChat.at(-1)).toEqual([]);
      // Loading an entry writes no receipt.
      expect(await receipts()).toEqual(receiptsBefore);
    } finally {
      process.chdir(savedCwd);
      serveSpy.mockRestore();
      await unlink(configPath).catch(() => undefined);
      clearConfigCache();
      expectedPolicyIds = DEFAULT_POLICY_IDS;
    }
  });
});

describe('server trigger host', () => {
  test.each([
    // A scratch home names no trigger host, so the file takes the host name.
    { when: 'unset', pinned: undefined, served: hostname(), from: 'trigger-host.json' },
    { when: 'set', pinned: ' pinned-host ', served: 'pinned-host', from: 'ARCHON_TRIGGER_HOST' },
  ])('serves $served when ARCHON_TRIGGER_HOST is $when', async ({ pinned, served, from }) => {
    const saved = process.env.ARCHON_TRIGGER_HOST;
    if (pinned === undefined) delete process.env.ARCHON_TRIGGER_HOST;
    else process.env.ARCHON_TRIGGER_HOST = pinned;
    const infoSpy = spyOn(logger, 'info');
    const serveSpy = spyOn(Bun, 'serve').mockImplementation((() => ({
      port: 12345,
    })) as unknown as typeof Bun.serve);
    servedTriggerHosts.length = 0;
    try {
      const { startServer } = await import('./index');
      await startServer({ port: 12345, skipPlatformAdapters: true });
      // The same host `pack bindings` writes for when --host is left out.
      expect(servedTriggerHosts).toEqual([
        (await installTriggerHost(workflowHost.deps.store)).hostId,
      ]);
      expect(servedTriggerHosts).toEqual([served]);
      expect(infoSpy).toHaveBeenCalledWith(
        { hostId: served, adoptedHostIds: [], fileHostIds: [], from },
        'resource_start_host_enabled'
      );
    } finally {
      infoSpy.mockRestore();
      serveSpy.mockRestore();
      if (saved === undefined) delete process.env.ARCHON_TRIGGER_HOST;
      else process.env.ARCHON_TRIGGER_HOST = saved;
    }
  });
});

test('an agent with no visible credential is warned about once, and the server still listens', async () => {
  // Boot reads each warned agent's env names from its registration.
  registerBuiltinProviders();
  bootMatrix = [
    {
      id: 'codex',
      displayName: 'Codex',
      catalog: 'static',
      readiness: 'not_checked',
      credentials: [],
    },
    { id: 'claude', displayName: 'Claude', catalog: 'static', readiness: 'ready', credentials: [] },
  ];
  const serveSpy = stubServe();
  const exitSpy = spyOn(process, 'exit').mockImplementation(
    (() => undefined) as typeof process.exit
  );
  const warnSpy = spyOn(logger, 'warn');
  try {
    const { startServer } = await import('./index');
    await startServer({ port: 12345, skipPlatformAdapters: true });
    const warned = warnSpy.mock.calls.filter(call => call[1] === 'agent_credential_not_checked');
    expect(warned.map(call => (call[0] as { provider: string }).provider)).toEqual(['codex']);
    expect(serveSpy).toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  } finally {
    bootMatrix = [];
    clearRegistry();
    serveSpy.mockRestore();
    exitSpy.mockRestore();
    warnSpy.mockRestore();
  }
});

test('a chat host stop error preserves diagnostics and still stops the web adapter', async () => {
  const serveSpy = stubServe();
  const exitSpy = spyOn(process, 'exit').mockImplementation(
    (() => undefined) as typeof process.exit
  );
  const logSpy = spyOn(logger, 'error');
  const failure = new Error('tree termination failed');
  const previous = new Set(processEmitter.listeners('SIGTERM'));
  mockWebStop.mockClear();
  mockChatHostStop.mockRejectedValueOnce(failure);
  try {
    const { startServer } = await import('./index');
    await startServer({ port: 12345 });
    const shutdown = processEmitter.listeners('SIGTERM').find(listener => !previous.has(listener));
    expect(shutdown).toBeDefined();
    shutdown?.();
    for (let i = 0; i < 100 && exitSpy.mock.calls.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(mockWebStop).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith({ err: failure }, 'chat_host_stop_error');
    expect(exitSpy).toHaveBeenCalledWith(0);
  } finally {
    serveSpy.mockRestore();
    exitSpy.mockRestore();
    logSpy.mockRestore();
  }
});

describe('server bind address', () => {
  test('with HOST unset and no web login, the server listens on loopback and says so', async () => {
    delete process.env.HOST;
    const serveSpy = stubServe();
    const infoSpy = spyOn(logger, 'info');
    try {
      const { startServer } = await import('./index');
      await startServer({ port: 12345, skipPlatformAdapters: true });
      expect(serveSpy.mock.calls[0]?.[0]).toMatchObject({ hostname: '127.0.0.1' });
      expect(infoSpy).toHaveBeenCalledWith(
        { port: 12345, hostname: '127.0.0.1', reachableFrom: 'this-machine', reason: 'default' },
        'server_listening'
      );
    } finally {
      infoSpy.mockRestore();
      serveSpy.mockRestore();
      process.env.HOST = '127.0.0.1';
    }
  });
});
