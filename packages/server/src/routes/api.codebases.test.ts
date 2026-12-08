import {
  ActiveContainerEnvironmentsError,
  ActiveWorktreeEnvironmentsError,
  WorktreeRegistrationChangedError,
} from '@archon/core/db/codebase-delete-error';
import { mkdtemp, writeFile, unlink, stat, rm as realRm } from 'fs/promises';
import { tmpdir } from 'os';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import { join } from 'path';
import { isPathInside } from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  toRepoPath,
  toBranchName,
  toWorktreePath,
  findRepoRoot as realFindRepoRoot,
  isWorktreeRegistered as realIsWorktreeRegistered,
  removeWorktree as realRemoveWorktree,
} from '@archon/git';
import { readCheckoutHolders as realReadCheckoutHolders } from '@archon/core/db/isolation-env-users';
import {
  withCheckoutRemoval,
  create as realCreateEnvironment,
  getById as realGetEnvironment,
  listByCodebase as realListEnvironments,
} from '@archon/core/db/isolation-environments';
import * as connection from '@archon/core/db/connection';
import { SqliteAdapter, sqliteDialect } from '@archon/core/db/adapters/sqlite';
import {
  deleteCodebase,
  createCodebase as realCreateCodebase,
  getCodebase as realGetCodebase,
} from '@archon/core/db/codebases';
import { ProjectRegistrationError } from '@archon/core/handlers/clone';
import type { ProjectBaseBranchInspection } from '@archon/core';
import { describe, test, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { ConversationLockManager } from '@archon/core';
import type { WebAdapter } from '../adapters/web';
import { validationErrorHook } from './openapi-defaults';
import { makeIdleLockStats } from '../test/conversation-lock-fixtures';
import { makeListDashboardRunsMock, mockAllWorkflowModules } from '../test/workflow-mock-factories';

// ---------------------------------------------------------------------------
// Mock setup — must be declared before any dynamic imports of mocked modules
// ---------------------------------------------------------------------------

// Capture before Bun replaces the shared export with the route mock.
const workspacesRoot = join(tmpdir(), '.archon', 'workspaces');
const insidePath = isPathInside;
const canonicalForReal = canonicalPath;
const detectRealRepoRoot = realFindRepoRoot;
const removeRealWorktree = realRemoveWorktree;
const checkRealRegistration = realIsWorktreeRegistered;
const removeRealDirectory = realRm;
const readHoldersForReal = realReadCheckoutHolders;
const realEnvironmentStore = {
  create: realCreateEnvironment,
  getById: realGetEnvironment,
  listByCodebase: realListEnvironments,
  withCheckoutRemoval,
};
const realCodebaseStore = {
  createCodebase: realCreateCodebase,
  getCodebase: realGetCodebase,
  deleteCodebase,
};
const fsPromises = await import('fs/promises');
const mockRm = mock<typeof realRm>(removeRealDirectory);
const realStat = stat;
const mockStat = mock<typeof stat>(realStat);
mock.module('fs/promises', () => ({ ...fsPromises, rm: mockRm, stat: mockStat }));

const mockGetCodebase = mock(
  async (_id: string) =>
    null as null | {
      id: string;
      name: string;
      repository_url: string | null;
      default_cwd: string;
      ai_assistant_type: string;
      commands: Record<string, unknown> | string;
      created_at: string;
      updated_at: string;
    }
);
type MockCodebase = Omit<typeof MOCK_CODEBASE, 'repository_url'> & {
  repository_url: string | null;
};
const mockListCodebaseClaims = mock(async (): Promise<readonly MockCodebase[]> => []);
const mockDeleteCodebase = mock<typeof deleteCodebase>(async () => {});
const mockRenameCodebase = mock(async (_id: string, _name: string) => ({
  ...MOCK_CODEBASE,
  name: _name,
}));
class CodebaseNotFoundError extends Error {}
class CodebaseNameTakenError extends Error {}
class CodebaseStorageIdentityChangeError extends Error {}
const mockCloneRepository = mock(async (_url: string) => ({
  codebaseId: 'clone-uuid-1',
  alreadyExisted: false,
}));
const mockRegisterRepository = mock(async (_path: string, _options?: unknown) => ({
  codebaseId: 'register-uuid-1',
  alreadyExisted: false,
}));
const mockRegisterFolder = mock(async (_path: string, _name?: unknown, _options?: unknown) => ({
  codebaseId: 'folder-uuid-1',
  alreadyExisted: false,
}));
// Default: a resolvable repo root so local-path registration routes to
// registerRepository. Folder-fallback tests override this to resolve null.
const mockFindRepoRoot = mock(async (p: string) => p as string | null);
const mockListByCodebase = mock(async (_id: string) => [] as unknown[]);
const mockRemoveWorktree = mock<typeof realRemoveWorktree>(async () => {});
/** Observes the registration a removal claim retires. */
const mockMarkDestroyed = mock(async (_observed: Parameters<typeof withCheckoutRemoval>[0]) => {});
const mockWithCheckoutRemoval = mock<typeof withCheckoutRemoval>(
  async (observed, _lease, remove) => ({
    kind: 'claimed',
    result: await remove(() => mockMarkDestroyed(observed)),
  })
);
const mockReadCheckoutHolders = mock<typeof realReadCheckoutHolders>(async () => ({
  holder: null,
  releasedRun: null,
}));
/** Removal through the real lease on the spied database, still observed by mockMarkDestroyed. */
function useRealLease(): void {
  mockReadCheckoutHolders.mockImplementation(readHoldersForReal);
  mockWithCheckoutRemoval.mockImplementation((observed, lease, remove) =>
    realEnvironmentStore.withCheckoutRemoval(observed, lease, markDestroyed =>
      remove(async () => {
        await mockMarkDestroyed(observed);
        await markDestroyed();
      })
    )
  );
}
const mockIsWorktreeRegistered = mock<typeof realIsWorktreeRegistered>(async () => false);

const mockInspectBaseBranch = mock(
  async (): Promise<ProjectBaseBranchInspection> => ({
    kind: 'repo',
    defaultBranch: 'dev',
    reason: null,
  })
);
// Registration of a local path runs the real one rule in core and records
// which register function it reached.
const realClone = await import('@archon/core/handlers/clone');
mock.module('@archon/core/handlers/clone', () => ({
  ...realClone,
  registerRepository: (_codebases: unknown, path: string, options: unknown) =>
    mockRegisterRepository(path, options),
  registerFolder: (_codebases: unknown, path: string, name: unknown, options: unknown) =>
    mockRegisterFolder(path, name, options),
  inspectProjectBaseBranch: mockInspectBaseBranch,
}));
const mockFindRegisteredCheckout = mock(
  async (_root: string): Promise<MockCodebase | null> => null
);
const realResolver = await import('@archon/core/services/codebase-checkout-resolver');
mock.module('@archon/core/services/codebase-checkout-resolver', () => ({
  ...realResolver,
  findRegisteredCheckout: (root: string) => mockFindRegisteredCheckout(root),
}));
// Identity by default; a test that needs the submitted and canonical paths to differ overrides it.
const mockCanonicalize = mock(async (path: string) => path);
const mockFindCodebaseByDefaultCwd = mock(
  async (_cwd: string): Promise<MockCodebase | null> => null
);

mock.module('@archon/core', () => ({
  handleMessage: mock(async () => {}),
  getDatabaseType: () => 'sqlite',
  loadConfig: mock(async () => ({})),
  ProjectRegistrationError,
  inspectProjectBaseBranch: mockInspectBaseBranch,
  cloneRepository: mockCloneRepository,
  registerRepository: mockRegisterRepository,
  registerFolder: mockRegisterFolder,
  ConversationNotFoundError: class ConversationNotFoundError extends Error {
    constructor(id: string) {
      super(`Conversation not found: ${id}`);
      this.name = 'ConversationNotFoundError';
    }
  },
  getArchonWorkspacesPath: () => workspacesRoot,
  generateTitleForUser: mock(async () => {}),
  resolveTitleRequest: mock(async () => ({ provider: 'claude', options: {} })),
  createLogger: () => ({
    fatal: mock(() => undefined),
    error: mock(() => undefined),
    warn: mock(() => undefined),
    info: mock(() => undefined),
    debug: mock(() => undefined),
    trace: mock(() => undefined),
    child: mock(function (this: unknown) {
      return this;
    }),
    bindings: mock(() => ({ module: 'test' })),
    isLevelEnabled: mock(() => true),
    level: 'info',
  }),
}));

const realCanonicalPath = await import('@archon/paths/canonical-path');
mock.module('@archon/paths/canonical-path', () => ({
  ...realCanonicalPath,
  canonicalPath: (path: string) => mockCanonicalize(path),
}));
mock.module('@archon/paths', () => ({
  isInsideArchonWorkspaces: (path: string) => insidePath(workspacesRoot, path),
  createLogger: () => ({
    fatal: mock(() => undefined),
    error: mock(() => undefined),
    warn: mock(() => undefined),
    info: mock(() => undefined),
    debug: mock(() => undefined),
    trace: mock(() => undefined),
    child: mock(function (this: unknown) {
      return this;
    }),
    bindings: mock(() => ({ module: 'test' })),
    isLevelEnabled: mock(() => true),
    level: 'info',
  }),
  getWorkflowFolderSearchPaths: mock(() => ['.archon/workflows']),
  getCommandFolderSearchPaths: mock(() => ['.archon/commands']),
  getBundledWorkflowsPath: mock(() => '/tmp/.archon-test-nonexistent/workflows'),
  getArchonWorkspacesPath: () => workspacesRoot,
}));

mockAllWorkflowModules();

mock.module('@archon/git', () => ({
  removeSafeDirectory: mock(async () => undefined),
  removeWorktree: mockRemoveWorktree,
  isWorktreeRegistered: mockIsWorktreeRegistered,
  toRepoPath: (p: string) => p,
  toWorktreePath: (p: string) => p,
  findRepoRoot: mockFindRepoRoot,
  trustRegisteredPath: mock(async () => {}),
}));

mock.module('@archon/core/db/conversations', () => ({
  findConversationByPlatformId: mock(async () => null),
  listConversations: mock(async () => []),
  getOrCreateConversation: mock(async () => ({
    id: 'internal-uuid-123',
    platform_conversation_id: 'web-test-abc',
    title: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    platform_type: 'web',
    deleted_at: null,
    codebase_id: null,
  })),
  softDeleteConversation: mock(async () => {}),
  updateConversationTitle: mock(async () => {}),
  getConversationById: mock(async () => null),
}));

const mockListItemPacks = mock(async () => new Map<string, string[]>());
const realItems = await import('@archon/core/db/items');
mock.module('@archon/core/db/items', () => ({ ...realItems, listItemPacks: mockListItemPacks }));

/** Rows as the list returns them when no project has an item on a pack stage. */
const listed = <T extends object>(rows: T[]): (T & { item_packs: string[] })[] =>
  rows.map(row => ({ ...row, item_packs: [] }));

mock.module('@archon/core/db/codebases', () => ({
  listCodebaseClaims: mockListCodebaseClaims,
  findCodebaseByDefaultCwd: mockFindCodebaseByDefaultCwd,
  getCodebase: mockGetCodebase,
  deleteCodebase: mockDeleteCodebase,
  renameCodebase: mockRenameCodebase,
  CodebaseNotFoundError,
  CodebaseNameTakenError,
  CodebaseStorageIdentityChangeError,
}));

mock.module('@archon/core/db/isolation-environments', () => ({
  listByCodebase: mockListByCodebase,
  // Project deletion reads every active registration for one inside a managed clone.
  listActive: mock(async () => []),
  withCheckoutRemoval: (...args: Parameters<typeof withCheckoutRemoval>) =>
    mockWithCheckoutRemoval(...args),
}));
const envUsers = await import('@archon/core/db/isolation-env-users');
mock.module('@archon/core/db/isolation-env-users', () => ({
  ...envUsers,
  readCheckoutHolders: mockReadCheckoutHolders,
}));

mock.module('@archon/core/db/workflows', () => ({
  pauseWorkflowRunForOperator: mock(async () => ({ paused: false })),
  requestOperatorPause: mock(async () => undefined),
  getRunIdsByIsolationEnvId: mock(async (): Promise<string[]> => []),
  getWorkflowRunsByIds: mock(async () => []),
  getWorkflowRunForAttention: mock(async () => null),
  listWorkflowRuns: mock(async () => []),
  listDashboardRuns: makeListDashboardRunsMock(),
  getWorkflowRun: mock(async () => null),
  cancelWorkflowRun: mock(async () => {}),
  getWorkflowRunByWorkerPlatformId: mock(async () => null),
}));

mock.module('@archon/core/db/workflow-events', () => ({
  listRunNodeActivity: mock(async () => new Map()),
  listLatestEventTimes: mock(async () => new Map()),
  listLatestAgentMessages: mock(async () => new Map()),
  listWorkflowEvents: mock(async () => []),
}));

mock.module('@archon/core/db/messages', () => ({
  addMessage: mock(async () => ({
    id: 'msg-1',
    conversation_id: 'conv-1',
    role: 'user',
    content: 'hello',
    metadata: '{}',
    created_at: new Date().toISOString(),
  })),
  listMessages: mock(async () => []),
}));

mock.module('@archon/core/utils/commands', () => ({
  findCommandFiles: mock(async () => []),
}));

// Import the module under test AFTER all mock.module() calls
import { registerApiRoutes } from './api';
import * as registrationIdentity from '@archon/core/services/project-registration-identity';
import { getLog } from './api-route-kit';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const MOCK_CODEBASE = {
  id: 'codebase-uuid-1',
  name: 'my-project',
  repository_url: 'https://github.com/user/repo',
  default_cwd: '/home/user/projects/my-project',
  ai_assistant_type: 'claude',
  kind: 'repo',
  commands: {},
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

const MOCK_CODEBASE_WITH_STRING_COMMANDS = {
  ...MOCK_CODEBASE,
  id: 'codebase-uuid-2',
  commands: '{"plan":{"path":"/cmds/plan.md","description":"Plan"}}',
};

const MOCK_ENV = {
  provider: 'worktree',
  id: 'env-uuid-1',
  codebase_id: 'codebase-uuid-1',
  working_path: '/tmp/worktrees/feature-branch',
  status: 'active',
  metadata: {},
  workflow_type: 'implement',
  workflow_id: 'wf-1',
  branch_name: 'feature-branch',
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

function makeApp(dependencies?: Parameters<typeof registerApiRoutes>[5]): OpenAPIHono {
  const app = new OpenAPIHono({ defaultHook: validationErrorHook });
  const mockWebAdapter = {
    emitSSE: mock(async () => {}),
    emitLockEvent: mock(async () => {}),
  } as unknown as WebAdapter;
  const mockLockManager = {
    acquireLock: mock(async (_id: string, fn: () => Promise<void>) => {
      await fn();
      return { status: 'started' };
    }),
    getStats: mock(makeIdleLockStats),
  } as unknown as ConversationLockManager;
  registerApiRoutes(app, mockWebAdapter, mockLockManager, undefined, undefined, dependencies);
  return app;
}

// ---------------------------------------------------------------------------
// Tests: GET /api/codebases
// ---------------------------------------------------------------------------

describe('GET /api/codebases', () => {
  beforeEach(() => {
    mockListCodebaseClaims.mockReset();
  });

  test('each project lists the packs with a run on one of its items, and no other project does', async () => {
    const row = (id: string, name: string) => ({
      ...MOCK_CODEBASE,
      id,
      name,
      repository_url: null,
      default_cwd: `/projects/${id}`,
    });
    const staged = row('staged', 'acme/staged');
    mockListCodebaseClaims.mockResolvedValueOnce([staged, row('plain', 'acme/plain')]);
    mockListItemPacks.mockResolvedValueOnce(
      new Map([[projectKeyForCodebase(staged, staged.default_cwd), ['flow']]])
    );
    const body = (await (await makeApp().request('/api/codebases')).json()) as {
      id: string;
      item_packs: string[];
    }[];
    expect(body.map(codebase => [codebase.id, codebase.item_packs])).toEqual([
      ['plain', []],
      ['staged', ['flow']],
    ]);
  });

  test('a pack scan that fails leaves item_packs unknown, not the whole list failed', async () => {
    mockListCodebaseClaims.mockResolvedValueOnce([MOCK_CODEBASE]);
    mockListItemPacks.mockRejectedValueOnce(new Error('item runs unreadable'));
    const response = await makeApp().request('/api/codebases');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { id: string; item_packs: string[] | null }[];
    expect(body.map(codebase => [codebase.id, codebase.item_packs])).toEqual([
      [MOCK_CODEBASE.id, null],
    ]);
  });

  test('returns list of codebases sorted by name', async () => {
    mockListCodebaseClaims.mockImplementationOnce(async () => [
      { ...MOCK_CODEBASE, id: 'b', name: 'zebra-project', repository_url: null },
      { ...MOCK_CODEBASE, id: 'a', name: 'alpha-project', repository_url: null },
    ]);

    const app = makeApp();
    const response = await app.request('/api/codebases');
    expect(response.status).toBe(200);

    const body = (await response.json()) as Array<{ name: string }>;
    expect(body[0]?.name).toBe('alpha-project');
    expect(body[1]?.name).toBe('zebra-project');
  });

  test('deduplicates GitHub transport spellings and keeps the newest row regardless of order', async () => {
    const variants = [
      'https://github.com/user/repo',
      'https://github.com/user/repo/',
      'https://github.com/user/repo.git',
      'https://github.com/user/repo.git/',
      'git@github.com:user/repo.git',
      'ssh://git@github.com/user/repo',
      'https://GitHub.com/USER/Repo',
    ].map((repository_url, index) => ({
      ...MOCK_CODEBASE,
      id: `variant-${String(index)}`,
      name: 'zebra-project',
      repository_url,
      updated_at: '2024-01-01T00:00:00Z',
    }));
    const newest = {
      ...MOCK_CODEBASE,
      id: 'newest',
      name: 'zebra-project',
      updated_at: '2024-06-01T00:00:00Z',
    };
    const unrelated = {
      ...MOCK_CODEBASE,
      id: 'unrelated',
      name: 'alpha-project',
      repository_url: 'https://github.com/user/other',
    };
    mockListCodebaseClaims.mockImplementationOnce(async () => [
      ...variants.slice(0, 1),
      newest,
      ...variants.slice(1),
      unrelated,
    ]);

    const response = await makeApp().request('/api/codebases');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(listed([unrelated, newest]));
  });

  test('keeps URL-bearing folders separate from each other and repository owners', async () => {
    const repo = { ...MOCK_CODEBASE, id: 'repo', name: 'repo' };
    const folders = ['first', 'second'].map(id => ({
      ...MOCK_CODEBASE,
      id,
      name: `folder-${id}`,
      kind: 'folder',
      repository_url: 'git@github.com:user/repo.git',
    }));
    mockListCodebaseClaims.mockResolvedValueOnce([repo, ...folders]);

    const response = await makeApp().request('/api/codebases');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(listed([...folders, repo]));
  });

  test('deduplicates equivalent absolute local paths and retains the newer original row', async () => {
    const root = await mkdtemp(join(tmpdir(), 'archon-list-local-'));
    try {
      const older = {
        ...MOCK_CODEBASE,
        id: 'older',
        repository_url: `${root}/segment/../missing.git`,
        updated_at: '2024-01-01T00:00:00Z',
      };
      const newer = {
        ...older,
        id: 'newer',
        repository_url: join(root, 'missing.git'),
        updated_at: '2024-06-01T00:00:00Z',
      };
      mockListCodebaseClaims.mockResolvedValueOnce([older, newer]);

      const response = await makeApp().request('/api/codebases');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(listed([newer]));
    } finally {
      await removeTempTree(root);
    }
  });

  test('retains invalid stored checkout paths alongside healthy rows with per-row validation warnings', async () => {
    const invalid = [
      { id: 'first', kind: 'repo', repository_url: '../remote.git' },
      { id: 'second', kind: 'repo', repository_url: '../remote.git' },
      { id: 'network', kind: 'repo', repository_url: MOCK_CODEBASE.repository_url },
      { id: 'url-less', kind: 'repo', repository_url: null },
      { id: 'folder-url', kind: 'folder', repository_url: MOCK_CODEBASE.repository_url },
      { id: 'folder-url-less', kind: 'folder', repository_url: null },
    ].map(row => ({
      ...MOCK_CODEBASE,
      ...row,
      name: `broken-${row.id}`,
      default_cwd: 'relative/checkout',
    }));
    const healthy = { ...MOCK_CODEBASE, id: 'healthy', name: 'healthy' };
    const rows = [...invalid, healthy].sort((a, b) => a.name.localeCompare(b.name));
    mockListCodebaseClaims.mockResolvedValueOnce(rows);
    const warningSpy = spyOn(getLog(), 'warn');
    warningSpy.mockClear();
    try {
      const response = await makeApp().request('/api/codebases');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(listed(rows));
      expect(warningSpy).toHaveBeenCalledTimes(invalid.length);
      for (const row of invalid) {
        expect(warningSpy).toHaveBeenCalledWith(
          {
            err: expect.objectContaining({
              name: 'InvalidCodebaseDefaultCwdError',
              project: row.name,
              defaultCwd: row.default_cwd,
            }),
            codebaseId: row.id,
            codebaseName: row.name,
          },
          'list_codebases_remote_identity_unavailable'
        );
      }
    } finally {
      warningSpy.mockRestore();
    }
  });

  test('keeps different hosts and case-sensitive non-GitHub repository paths separate', async () => {
    const rows = [
      'https://example.com/user/repo',
      'https://other.example/user/repo',
      'https://example.com/User/Repo',
    ].map((repository_url, index) => ({
      ...MOCK_CODEBASE,
      id: `distinct-${String(index)}`,
      repository_url,
    }));
    mockListCodebaseClaims.mockImplementationOnce(async () => rows);

    const response = await makeApp().request('/api/codebases');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(listed(rows));
  });

  test('retains every unresolved and URL-less row, warning with each original error', async () => {
    const unresolved = ['first', 'second'].map(id => ({
      ...MOCK_CODEBASE,
      id,
      name: `broken-${id}`,
      repository_url: '../unreadable.git',
      default_cwd: `/projects/${id}`,
    }));
    const urlLess = ['folder-one', 'folder-two'].map(id => ({
      ...MOCK_CODEBASE,
      id,
      name: 'folder',
      repository_url: null,
    }));
    const healthy = {
      ...MOCK_CODEBASE,
      id: 'healthy',
      name: 'healthy',
      updated_at: '2024-06-01T00:00:00Z',
    };
    const older = {
      ...healthy,
      id: 'older',
      repository_url: 'git@github.com:user/repo.git',
      updated_at: '2024-01-01T00:00:00Z',
    };
    const rows = [healthy, ...unresolved, older, ...urlLess];
    mockListCodebaseClaims.mockImplementationOnce(async () => rows);
    const originalError = new Error('local remote access denied');
    const realIdentity = registrationIdentity.remoteIdentity;
    const identitySpy = spyOn(registrationIdentity, 'remoteIdentity').mockImplementation(
      async (url, cwd) => {
        if (url === '../unreadable.git') throw originalError;
        return realIdentity(url, cwd);
      }
    );
    const warningSpy = spyOn(getLog(), 'warn');
    warningSpy.mockClear();
    try {
      const response = await makeApp().request('/api/codebases');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(listed([...unresolved, ...urlLess, healthy]));
      expect(identitySpy).toHaveBeenCalledTimes(4);
      for (const row of [healthy, ...unresolved, older]) {
        expect(identitySpy).toHaveBeenCalledWith(row.repository_url, row.default_cwd);
      }
      expect(warningSpy).toHaveBeenCalledTimes(2);
      for (const row of unresolved) {
        expect(warningSpy).toHaveBeenCalledWith(
          { err: originalError, codebaseId: row.id, codebaseName: row.name },
          'list_codebases_remote_identity_unavailable'
        );
      }
    } finally {
      identitySpy.mockRestore();
      warningSpy.mockRestore();
    }
  });

  test('parses commands when stored as JSON string', async () => {
    mockListCodebaseClaims.mockImplementationOnce(async () => [MOCK_CODEBASE_WITH_STRING_COMMANDS]);

    const app = makeApp();
    const response = await app.request('/api/codebases');
    expect(response.status).toBe(200);

    const body = (await response.json()) as Array<{ commands: unknown }>;
    // Should be parsed object, not a string
    expect(typeof body[0]?.commands).toBe('object');
    expect(body[0]?.commands).not.toBeNull();
  });

  test('returns 500 when DB throws', async () => {
    mockListCodebaseClaims.mockImplementationOnce(async () => {
      throw new Error('DB unavailable');
    });

    const app = makeApp();
    const response = await app.request('/api/codebases');
    expect(response.status).toBe(500);

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Failed to list codebases');
  });
});

// ---------------------------------------------------------------------------
// Tests: GET /api/codebases/:id
// ---------------------------------------------------------------------------

describe('GET /api/codebases/:id', () => {
  beforeEach(() => {
    mockGetCodebase.mockReset();
  });

  test('returns codebase when found', async () => {
    mockGetCodebase.mockImplementationOnce(async () => MOCK_CODEBASE);

    const app = makeApp();
    const response = await app.request('/api/codebases/codebase-uuid-1');
    expect(response.status).toBe(200);

    const body = (await response.json()) as { id: string; name: string };
    expect(body.id).toBe('codebase-uuid-1');
    expect(body.name).toBe('my-project');
  });

  test('returns 404 when codebase not found', async () => {
    mockGetCodebase.mockImplementationOnce(async () => null);

    const app = makeApp();
    const response = await app.request('/api/codebases/unknown-id');
    expect(response.status).toBe(404);

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('not found');
  });

  test('parses commands when stored as JSON string', async () => {
    mockGetCodebase.mockImplementationOnce(async () => MOCK_CODEBASE_WITH_STRING_COMMANDS);

    const app = makeApp();
    const response = await app.request('/api/codebases/codebase-uuid-2');
    expect(response.status).toBe(200);

    const body = (await response.json()) as { commands: unknown };
    expect(typeof body.commands).toBe('object');
    expect(body.commands).not.toBeNull();
  });

  test('returns empty commands object when JSON is corrupted', async () => {
    mockGetCodebase.mockImplementationOnce(async () => ({
      ...MOCK_CODEBASE,
      commands: '{not valid json',
    }));

    const app = makeApp();
    const response = await app.request('/api/codebases/codebase-uuid-1');
    expect(response.status).toBe(200);

    const body = (await response.json()) as { commands: unknown };
    expect(body.commands).toEqual({});
  });

  test('returns 500 when DB throws', async () => {
    mockGetCodebase.mockImplementationOnce(async () => {
      throw new Error('Connection error');
    });

    const app = makeApp();
    const response = await app.request('/api/codebases/any-id');
    expect(response.status).toBe(500);

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Failed to get codebase');
  });
});

test('every response with a project hides the credential in its address', async () => {
  const stored = {
    ...MOCK_CODEBASE,
    repository_url: 'https://user:synthetic-secret@git.example/acme/app',
  };
  mockListCodebaseClaims.mockResolvedValueOnce([stored]);
  mockGetCodebase.mockResolvedValueOnce(stored).mockResolvedValueOnce(stored);
  mockCloneRepository.mockResolvedValueOnce({ codebaseId: stored.id, alreadyExisted: false });
  mockRenameCodebase.mockResolvedValueOnce(stored);
  const app = makeApp();
  const send = (path: string, method = 'GET', body?: unknown) =>
    app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const one = `/api/codebases/${stored.id}`;
  for (const response of [
    await send('/api/codebases'),
    await send(one),
    await send('/api/codebases', 'POST', { url: 'https://git.example/acme/app' }),
    await send(one, 'PATCH', { name: 'app' }),
  ]) {
    expect(response.ok).toBe(true);
    const body = await response.text();
    expect(body).toContain('"repository_url":"https://***@git.example/acme/app"');
    expect(body).not.toContain('synthetic-secret');
  }
});

// ---------------------------------------------------------------------------
// Tests: PATCH /api/codebases/:id
// ---------------------------------------------------------------------------

describe('PATCH /api/codebases/:id', () => {
  beforeEach(() => {
    mockRenameCodebase.mockReset();
  });

  async function patchName(body: unknown, id = 'codebase-uuid-1'): Promise<Response> {
    return makeApp().request(`/api/codebases/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  test('renames the codebase and returns it', async () => {
    mockRenameCodebase.mockImplementationOnce(async (_id, name) => ({ ...MOCK_CODEBASE, name }));

    const response = await patchName({ name: '  qes  ' });

    expect(response.status).toBe(200);
    expect(((await response.json()) as { name: string }).name).toBe('qes');
    expect(mockRenameCodebase).toHaveBeenCalledWith('codebase-uuid-1', 'qes');
  });

  test('returns 400 for an empty name', async () => {
    const response = await patchName({ name: '   ' });

    expect(response.status).toBe(400);
    expect(mockRenameCodebase).not.toHaveBeenCalled();
  });

  test('returns 400 for a name longer than 255 characters', async () => {
    const response = await patchName({ name: 'x'.repeat(256) });

    expect(response.status).toBe(400);
    expect(mockRenameCodebase).not.toHaveBeenCalled();
  });

  test('returns 400 when the request has no JSON body', async () => {
    const response = await makeApp().request('/api/codebases/codebase-uuid-1', {
      method: 'PATCH',
    });

    expect(response.status).toBe(400);
    expect(mockRenameCodebase).not.toHaveBeenCalled();
  });

  test('returns 404 when the codebase does not exist', async () => {
    mockRenameCodebase.mockImplementationOnce(async () => {
      throw new CodebaseNotFoundError('Codebase unknown-id not found');
    });

    const response = await patchName({ name: 'qes' }, 'unknown-id');

    expect(response.status).toBe(404);
  });

  test('returns 409 when another codebase uses the name', async () => {
    mockRenameCodebase.mockImplementationOnce(async () => {
      throw new CodebaseNameTakenError('A project named "qes" is already registered');
    });

    const response = await patchName({ name: 'qes' });

    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toContain('already registered');
  });

  test('returns 409 when the rename would move project storage', async () => {
    mockRenameCodebase.mockImplementationOnce(async () => {
      throw new CodebaseStorageIdentityChangeError('would move its Archon storage');
    });

    const response = await patchName({ name: 'repo' });

    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toContain('storage');
  });

  test('returns 500 when the DB throws', async () => {
    mockRenameCodebase.mockImplementationOnce(async () => {
      throw new Error('connection refused');
    });

    const response = await patchName({ name: 'qes' });

    expect(response.status).toBe(500);
    expect(((await response.json()) as { error: string }).error).toBe('Failed to rename codebase');
  });
});

// ---------------------------------------------------------------------------
// Tests: POST /api/codebases
// ---------------------------------------------------------------------------

describe('POST /api/codebases', () => {
  beforeEach(() => {
    mockGetCodebase.mockReset();
    mockCloneRepository.mockReset();
    mockRegisterRepository.mockReset();
    mockRegisterFolder.mockReset();
    // Restore the default "resolvable repo root" so a local path routes to
    // registerRepository unless a test opts into the folder fallback.
    mockFindRepoRoot.mockReset();
    mockFindRepoRoot.mockImplementation(async (p: string) => p);
  });

  test('passes the host App provider to URL registration and branch inspection', async () => {
    const githubAppAuth = { getInstallationToken: mock(async () => 'installation-secret') };
    mockCloneRepository.mockResolvedValueOnce({
      codebaseId: 'clone-uuid-1',
      alreadyExisted: false,
    });
    mockGetCodebase.mockResolvedValueOnce(MOCK_CODEBASE);
    const app = makeApp({ githubAppAuth });
    const response = await app.request('/api/codebases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://github.com/owner/repo', base_branch: 'dev' }),
    });
    expect(response.status).toBe(201);
    expect(mockCloneRepository).toHaveBeenCalledWith('https://github.com/owner/repo', {
      baseBranch: 'dev',
      githubAppAuth,
    });
    const inspection = await app.request('/api/codebases/base-branch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://github.com/owner/repo' }),
    });
    expect(inspection.status).toBe(200);
    expect(mockInspectBaseBranch).toHaveBeenCalledWith(
      { url: 'https://github.com/owner/repo' },
      { githubAppAuth }
    );
  });

  test('registers codebase by URL and returns 201', async () => {
    mockCloneRepository.mockImplementationOnce(async () => ({
      codebaseId: 'clone-uuid-1',
      alreadyExisted: false,
    }));
    mockGetCodebase.mockImplementationOnce(async () => MOCK_CODEBASE);

    const app = makeApp();
    const response = await app.request('/api/codebases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://github.com/user/repo' }),
    });
    expect(response.status).toBe(201);

    const body = (await response.json()) as { id: string };
    expect(body.id).toBe('codebase-uuid-1');
    expect(mockCloneRepository).toHaveBeenCalledWith('https://github.com/user/repo', {
      baseBranch: undefined,
    });
  });

  test('registers existing URL codebase with 200', async () => {
    mockCloneRepository.mockImplementationOnce(async () => ({
      codebaseId: 'clone-uuid-1',
      alreadyExisted: true,
    }));
    mockGetCodebase.mockImplementationOnce(async () => MOCK_CODEBASE);

    const app = makeApp();
    const response = await app.request('/api/codebases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://github.com/user/repo' }),
    });
    expect(response.status).toBe(200);
  });

  test('registers codebase by local path and returns 201', async () => {
    mockRegisterRepository.mockImplementationOnce(async () => ({
      codebaseId: 'register-uuid-1',
      alreadyExisted: false,
    }));
    mockGetCodebase.mockImplementationOnce(async () => ({
      ...MOCK_CODEBASE,
      id: 'register-uuid-1',
      repository_url: null,
    }));

    const app = makeApp();
    const response = await app.request('/api/codebases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/home/user/my-repo' }),
    });
    expect(response.status).toBe(201);
    expect(mockRegisterRepository).toHaveBeenCalledWith('/home/user/my-repo', {
      baseBranch: undefined,
    });
    expect(mockRegisterFolder).not.toHaveBeenCalled();
  });

  test('explicit folder choice skips git detection even for a git root', async () => {
    mockRegisterFolder.mockResolvedValueOnce({
      codebaseId: 'folder-uuid-1',
      alreadyExisted: false,
    });
    mockGetCodebase.mockResolvedValueOnce({ ...MOCK_CODEBASE, id: 'folder-uuid-1' });
    const response = await makeApp().request('/api/codebases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/repo', folder: true }),
    });
    expect(response.status).toBe(201);
    expect(mockFindRepoRoot).not.toHaveBeenCalled();
    expect(mockRegisterRepository).not.toHaveBeenCalled();
    expect(mockRegisterFolder).toHaveBeenCalledWith('/repo', undefined, { baseBranch: undefined });
  });

  test('URL registration rejects a folder override', async () => {
    const response = await makeApp().request('/api/codebases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/repo', folder: true }),
    });
    expect(response.status).toBe(400);
    expect(mockCloneRepository).not.toHaveBeenCalled();
  });

  test('refuses a path in no git repository without the folder choice', async () => {
    mockFindRepoRoot.mockResolvedValueOnce(null);
    const response = await makeApp().request('/api/codebases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/tmp/notes' }),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: 'Not a git repository: /tmp/notes',
      detail: 'Send "folder": true to register it as a folder project.',
    });
    expect(mockRegisterFolder).not.toHaveBeenCalled();
    expect(mockRegisterRepository).not.toHaveBeenCalled();
    expect(mockGetCodebase).not.toHaveBeenCalled();
  });

  test('names the canonical path in the refusal and registers nothing', async () => {
    mockCanonicalize.mockImplementation(async path =>
      path === '/link/notes' ? '/real/notes' : path
    );
    mockFindRepoRoot.mockResolvedValueOnce(null);
    try {
      const response = await makeApp().request('/api/codebases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: '/link/notes' }),
      });
      expect(response.status).toBe(422);
      expect(((await response.json()) as { error: string }).error).toBe(
        'Not a git repository: /real/notes'
      );
      expect(mockRegisterFolder).not.toHaveBeenCalled();
      expect(mockRegisterRepository).not.toHaveBeenCalled();
    } finally {
      mockCanonicalize.mockImplementation(async path => path);
    }
  });

  test('a subdirectory of a registered repository answers 200 with the root project', async () => {
    mockFindRepoRoot.mockResolvedValueOnce('/home/user/my-repo');
    mockRegisterRepository.mockResolvedValueOnce({
      codebaseId: 'root-uuid',
      alreadyExisted: true,
    });
    mockGetCodebase.mockResolvedValueOnce({
      ...MOCK_CODEBASE,
      id: 'root-uuid',
      default_cwd: '/home/user/my-repo',
    });
    const response = await makeApp().request('/api/codebases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/home/user/my-repo/packages/app' }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: 'root-uuid',
      default_cwd: '/home/user/my-repo',
    });
    expect(mockRegisterRepository).toHaveBeenCalledWith('/home/user/my-repo', expect.anything());
  });

  test('registers a repository subdirectory at the repository root', async () => {
    mockFindRepoRoot.mockResolvedValueOnce('/home/user/my-repo');
    mockRegisterRepository.mockResolvedValueOnce({
      codebaseId: 'register-uuid-1',
      alreadyExisted: false,
    });
    mockGetCodebase.mockResolvedValueOnce({ ...MOCK_CODEBASE, id: 'register-uuid-1' });
    const response = await makeApp().request('/api/codebases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/home/user/my-repo/packages/app' }),
    });
    expect(response.status).toBe(201);
    expect(mockRegisterRepository).toHaveBeenCalledWith('/home/user/my-repo', expect.anything());
    expect(mockRegisterFolder).not.toHaveBeenCalled();
  });

  test('when findRepoRoot throws for a missing path, returns 400 without registration', async () => {
    const missingPath = '/nonexistent-archon-test/ambiguous';
    mockFindRepoRoot.mockRejectedValueOnce(new Error('git: cannot change directory'));
    const response = await makeApp().request('/api/codebases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: missingPath }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: `Path does not exist: ${missingPath}` });
    expect(mockRegisterFolder).not.toHaveBeenCalled();
    expect(mockRegisterRepository).not.toHaveBeenCalled();
    expect(mockGetCodebase).not.toHaveBeenCalled();
  });

  for (const failure of ['not a git repository-bad-config', 'missing gitdir']) {
    test(`real Git ${failure} returns 500 without registration`, async () => {
      const projectPath = await mkdtemp(join(tmpdir(), `archon-${failure}-`));
      try {
        if (failure.endsWith('bad-config')) {
          const init = Bun.spawn(['git', '-C', projectPath, 'init'], {
            stdout: 'ignore',
            stderr: 'pipe',
          });
          expect(await init.exited).toBe(0);
          await writeFile(join(projectPath, '.git', 'config'), 'invalid config line\n');
        } else {
          await writeFile(join(projectPath, '.git'), `gitdir: ${join(projectPath, 'missing')}\n`);
        }
        mockFindRepoRoot.mockImplementationOnce(detectRealRepoRoot);
        const response = await makeApp().request('/api/codebases', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: projectPath }),
        });
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({
          error: expect.stringContaining('Nothing was registered'),
        });
        expect(mockRegisterFolder).not.toHaveBeenCalled();
        expect(mockRegisterRepository).not.toHaveBeenCalled();
        expect(mockGetCodebase).not.toHaveBeenCalled();
      } finally {
        await removeTempTree(projectPath);
      }
    });
  }

  test('when findRepoRoot throws for an EXISTING path, returns 500 and registers NOTHING', async () => {
    // A genuine git failure (git missing, timeout, permission) on a path that
    // exists is ambiguous — registering would permanently misclassify a real
    // repo as kind:'folder'. Fail fast instead.
    mockFindRepoRoot.mockRejectedValueOnce(new Error('git: command timed out'));

    const app = makeApp();
    // process.cwd() exists on every platform (real existsSync decides the branch).
    const response = await app.request('/api/codebases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: process.cwd() }),
    });

    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('git');
    expect(body.error).toContain('Nothing was registered');
    expect(mockRegisterFolder).not.toHaveBeenCalled();
    expect(mockRegisterRepository).not.toHaveBeenCalled();
  });

  test('returns 400 when both url and path are provided', async () => {
    const app = makeApp();
    const response = await app.request('/api/codebases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://github.com/x/y', path: '/local/path' }),
    });
    expect(response.status).toBe(400);

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('url');
    expect(body.error).toContain('path');
  });

  test('returns 400 when neither url nor path are provided', async () => {
    const app = makeApp();
    const response = await app.request('/api/codebases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(400);

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('url');
  });

  test('returns 400 for malformed JSON body', async () => {
    const app = makeApp();
    const response = await app.request('/api/codebases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not-json{{{',
    });
    expect(response.status).toBe(400);
  });

  test('returns 500 when codebase record not found after creation', async () => {
    mockCloneRepository.mockImplementationOnce(async () => ({
      codebaseId: 'clone-uuid-1',
      alreadyExisted: false,
    }));
    mockGetCodebase.mockImplementationOnce(async () => null);

    const app = makeApp();
    const response = await app.request('/api/codebases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://github.com/user/repo' }),
    });
    expect(response.status).toBe(500);
  });

  test('returns 500 when clone throws an error', async () => {
    mockCloneRepository.mockImplementationOnce(async () => {
      throw new Error('git clone failed: authentication required');
    });

    const app = makeApp();
    const response = await app.request('/api/codebases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://github.com/private/repo' }),
    });
    expect(response.status).toBe(500);

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('authentication required');
  });
});

// ---------------------------------------------------------------------------
// Tests: DELETE /api/codebases/:id
// ---------------------------------------------------------------------------

describe('DELETE /api/codebases/:id', () => {
  beforeEach(() => {
    // Deletion compares checkouts with Git's own registration, which needs the real form.
    mockCanonicalize.mockImplementation(canonicalForReal);
    // A managed clone's deletion reads every project for one registered inside it.
    mockListCodebaseClaims.mockResolvedValue([]);
    mockGetCodebase.mockReset();
    mockDeleteCodebase.mockReset();
    mockListByCodebase.mockReset();
    mockRemoveWorktree.mockReset();
    mockRemoveWorktree.mockResolvedValue(undefined);
    mockMarkDestroyed.mockReset();
    mockMarkDestroyed.mockResolvedValue(undefined);
    mockReadCheckoutHolders.mockReset();
    mockReadCheckoutHolders.mockResolvedValue({ holder: null, releasedRun: null });
    mockWithCheckoutRemoval.mockReset();
    mockWithCheckoutRemoval.mockImplementation(async (observed, _lease, remove) => ({
      kind: 'claimed',
      result: await remove(() => mockMarkDestroyed(observed)),
    }));
    mockIsWorktreeRegistered.mockReset();
    mockIsWorktreeRegistered.mockResolvedValue(false);
    mockStat.mockReset();
    mockStat.mockImplementation(realStat);
    mockRm.mockReset();
    mockRm.mockImplementation(removeRealDirectory);
  });
  // The other tests keep the identity form their fake paths are written in.
  afterEach(() => {
    mockCanonicalize.mockImplementation(async path => path);
  });

  test('deletes codebase with no isolation environments and returns success', async () => {
    mockGetCodebase.mockImplementationOnce(async () => MOCK_CODEBASE);
    mockListByCodebase.mockImplementationOnce(async () => []);
    mockDeleteCodebase.mockImplementationOnce(async () => {});

    const app = makeApp();
    const response = await app.request('/api/codebases/codebase-uuid-1', { method: 'DELETE' });
    expect(response.status).toBe(200);

    const body = (await response.json()) as { success: boolean };
    expect(body.success).toBe(true);
    expect(mockDeleteCodebase).toHaveBeenCalledWith('codebase-uuid-1');
  });

  test('refuses deletion before any cleanup when active containers remain', async () => {
    mockGetCodebase.mockResolvedValueOnce(MOCK_CODEBASE);
    mockListByCodebase.mockResolvedValueOnce([
      MOCK_ENV,
      { ...MOCK_ENV, id: 'container-one', provider: 'container' },
      { ...MOCK_ENV, id: 'container-two', provider: 'container' },
    ]);
    const response = await makeApp().request('/api/codebases/codebase-uuid-1', {
      method: 'DELETE',
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('container-one');
    expect(body.error).toContain('container-two');
    expect(body.error).toContain('archon isolation cleanup 0');
    expect(mockRemoveWorktree).not.toHaveBeenCalled();
    expect(mockMarkDestroyed).not.toHaveBeenCalled();
    expect(mockDeleteCodebase).not.toHaveBeenCalled();
  });

  test('removes worktrees and marks them destroyed before guarded database deletion', async () => {
    mockGetCodebase.mockResolvedValueOnce(MOCK_CODEBASE);
    mockListByCodebase.mockResolvedValueOnce([{ ...MOCK_ENV, working_path: process.cwd() }]);
    mockDeleteCodebase.mockImplementationOnce(async () => {
      expect(mockRemoveWorktree).toHaveBeenCalledWith(MOCK_CODEBASE.default_cwd, process.cwd());
      expect(mockMarkDestroyed).toHaveBeenCalledWith(
        expect.objectContaining({ id: MOCK_ENV.id, working_path: expect.any(String) })
      );
    });
    const response = await makeApp().request('/api/codebases/codebase-uuid-1', {
      method: 'DELETE',
    });
    expect(response.status).toBe(200);
    expect(mockDeleteCodebase).toHaveBeenCalledWith('codebase-uuid-1');
  });

  test('waits for the status write and keeps the project if it rejects', async () => {
    mockGetCodebase.mockResolvedValueOnce(MOCK_CODEBASE);
    mockListByCodebase.mockResolvedValueOnce([{ ...MOCK_ENV, working_path: process.cwd() }]);
    const started = Promise.withResolvers<void>();
    const write = Promise.withResolvers<void>();
    mockMarkDestroyed.mockImplementationOnce(() => {
      started.resolve();
      return write.promise;
    });
    const response = makeApp().request('/api/codebases/codebase-uuid-1', { method: 'DELETE' });
    await started.promise;
    expect(mockDeleteCodebase).not.toHaveBeenCalled();
    write.reject(new Error('status write failed'));
    expect((await response).status).toBe(500);
    expect(mockDeleteCodebase).not.toHaveBeenCalled();
  });

  test('keeps the project when the same record is re-registered during removal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'archon-delete-replacement-'));
    try {
      const repo = join(root, 'repo');
      const original = join(root, 'original');
      const replacement = join(root, 'replacement');
      const git = (...args: string[]) => {
        expect(Bun.spawnSync(['git', ...args]).exitCode).toBe(0);
      };
      git('init', repo);
      git(
        '-C',
        repo,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--allow-empty',
        '-m',
        'initial'
      );
      git('-C', repo, 'worktree', 'add', '-b', 'original', original);
      git('-C', repo, 'worktree', 'add', '-b', 'replacement', replacement);
      let current = { ...MOCK_ENV, working_path: original };
      mockGetCodebase.mockResolvedValueOnce({ ...MOCK_CODEBASE, default_cwd: repo });
      mockListByCodebase.mockImplementationOnce(async () => [{ ...current }]);
      mockRemoveWorktree.mockImplementationOnce(async (...args) => {
        await removeRealWorktree(...args);
        current = { ...current, working_path: replacement };
      });
      mockIsWorktreeRegistered.mockImplementation(checkRealRegistration);
      mockMarkDestroyed.mockImplementationOnce(async observed => {
        expect(observed.working_path).toBe(original);
        if (current.working_path !== observed.working_path)
          throw new WorktreeRegistrationChangedError(observed.id);
      });
      const response = await makeApp().request('/api/codebases/codebase-uuid-1', {
        method: 'DELETE',
      });
      expect(response.status).toBe(409);
      expect(current.status).toBe('active');
      expect(await checkRealRegistration(toRepoPath(repo), original)).toBe(false);
      expect(await checkRealRegistration(toRepoPath(repo), replacement)).toBe(true);
      expect((await stat(replacement)).isDirectory()).toBe(true);
      expect(mockDeleteCodebase).not.toHaveBeenCalled();
    } finally {
      await removeTempTree(root);
    }
  });

  test('keeps an absent linked checkout that is still registered with Git', async () => {
    const root = await mkdtemp(join(tmpdir(), 'archon-delete-registered-'));
    const repo = join(root, 'repo');
    const checkout = join(root, 'checkout');
    const git = (...args: string[]) => {
      expect(Bun.spawnSync(['git', ...args]).exitCode).toBe(0);
    };
    try {
      git('init', repo);
      git(
        '-C',
        repo,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--allow-empty',
        '-m',
        'initial'
      );
      git('-C', repo, 'worktree', 'add', '-b', 'missing-checkout', checkout);
      await removeRealDirectory(checkout, { recursive: true });
      mockGetCodebase.mockResolvedValueOnce({ ...MOCK_CODEBASE, default_cwd: repo });
      mockListByCodebase.mockResolvedValueOnce([{ ...MOCK_ENV, working_path: checkout }]);
      mockIsWorktreeRegistered.mockImplementation(checkRealRegistration);
      const response = await makeApp().request('/api/codebases/codebase-uuid-1', {
        method: 'DELETE',
      });
      expect(response.status).toBe(500);
      expect(await checkRealRegistration(toRepoPath(repo), checkout)).toBe(true);
      expect(mockMarkDestroyed).not.toHaveBeenCalled();
      expect(mockDeleteCodebase).not.toHaveBeenCalled();
    } finally {
      await removeTempTree(root);
    }
  });

  for (const [scenario, expectedStatus] of [
    ['unregistered file ancestor', 200],
    ['registered file ancestor', 500],
    ['same-ID re-registration', 409],
  ] as const) {
    test(`real Git deletion handles ${scenario}`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'archon-delete-route-'));
      const db = new SqliteAdapter(join(root, 'test.db'));
      const querySpy = spyOn(connection.pool, 'query').mockImplementation(db.query.bind(db));
      const databaseSpy = spyOn(connection, 'getDatabase').mockReturnValue(db);
      const dialectSpy = spyOn(connection, 'getDialect').mockReturnValue(sqliteDialect);
      const git = (...args: string[]) => {
        expect(Bun.spawnSync(['git', ...args]).exitCode).toBe(0);
      };
      try {
        const repo = join(root, 'repo');
        const parent = join(root, 'parent');
        const checkout = join(parent, 'checkout');
        git('init', repo);
        git(
          '-C',
          repo,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '--allow-empty',
          '-m',
          'initial'
        );
        git('-C', repo, 'worktree', 'add', '-b', 'checkout', checkout);
        const project = await realCodebaseStore.createCodebase({
          name: 'delete-route',
          default_cwd: repo,
        });
        const registration = {
          codebase_id: project.id,
          workflow_type: 'issue' as const,
          workflow_id: '42',
          provider: 'worktree' as const,
          working_path: checkout,
          branch_name: toBranchName('checkout'),
        };
        const original = await realEnvironmentStore.create(registration);
        if (scenario !== 'same-ID re-registration') {
          if (scenario === 'unregistered file ancestor') {
            await removeRealWorktree(toRepoPath(repo), toWorktreePath(checkout));
          }
          await removeRealDirectory(parent, { recursive: true });
          await writeFile(parent, 'replaced directory');
        }
        mockGetCodebase.mockResolvedValueOnce({
          ...MOCK_CODEBASE,
          id: project.id,
          default_cwd: repo,
        });
        mockListByCodebase.mockImplementationOnce(async id => [
          ...(await realEnvironmentStore.listByCodebase(id)),
        ]);
        mockIsWorktreeRegistered.mockImplementation(checkRealRegistration);
        mockRemoveWorktree.mockImplementation(removeRealWorktree);
        mockDeleteCodebase.mockImplementationOnce(realCodebaseStore.deleteCodebase);
        useRealLease();
        const realLease = mockWithCheckoutRemoval.getMockImplementation()!;
        mockWithCheckoutRemoval.mockImplementationOnce(async (observed, lease, remove) => {
          if (scenario === 'same-ID re-registration') {
            const replacement = await realEnvironmentStore.create(registration);
            expect(replacement.id).toBe(original.id);
            expect(replacement.metadata).not.toEqual(original.metadata);
          }
          return realLease(observed, lease, remove);
        });
        const response = await makeApp().request(`/api/codebases/${project.id}`, {
          method: 'DELETE',
        });
        expect(response.status).toBe(expectedStatus);
        if (scenario === 'unregistered file ancestor') {
          expect(await realCodebaseStore.getCodebase(project.id)).toBeNull();
          expect(await realEnvironmentStore.getById(original.id)).toBeNull();
        } else {
          expect(await realCodebaseStore.getCodebase(project.id)).not.toBeNull();
          expect((await realEnvironmentStore.getById(original.id))?.status).toBe('active');
          expect(await checkRealRegistration(toRepoPath(repo), checkout)).toBe(true);
          expect(mockDeleteCodebase).not.toHaveBeenCalled();
          if (scenario === 'same-ID re-registration')
            expect(mockRemoveWorktree).not.toHaveBeenCalled();
          if (scenario === 'registered file ancestor') {
            expect(mockMarkDestroyed).not.toHaveBeenCalled();
            expect(mockRemoveWorktree).not.toHaveBeenCalled();
          } else {
            expect((await stat(checkout)).isDirectory()).toBe(true);
            expect(((await response.json()) as { error: string }).error).toContain(original.id);
          }
        }
      } finally {
        querySpy.mockRestore();
        databaseSpy.mockRestore();
        dialectSpy.mockRestore();
        await db.close();
        await removeTempTree(root);
      }
    });
  }

  /**
   * A project in a real Git repository and SQLite database with one registered worktree per
   * name, deleted through the real lease. `act` runs the requests; everything is torn down after.
   */
  async function withRealProject(
    names: readonly string[],
    act: (project: {
      db: SqliteAdapter;
      id: string;
      checkouts: string[];
      envIds: string[];
      startRun: (checkout: string) => Promise<string>;
      remove: (query?: string) => Response | Promise<Response>;
    }) => Promise<void>
  ): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), 'archon-delete-held-'));
    const db = new SqliteAdapter(join(root, 'test.db'));
    const querySpy = spyOn(connection.pool, 'query').mockImplementation(db.query.bind(db));
    const databaseSpy = spyOn(connection, 'getDatabase').mockReturnValue(db);
    const dialectSpy = spyOn(connection, 'getDialect').mockReturnValue(sqliteDialect);
    const git = (...args: string[]) => {
      expect(Bun.spawnSync(['git', ...args]).exitCode).toBe(0);
    };
    try {
      const repo = join(root, 'repo');
      git('init', repo);
      git(
        '-C',
        repo,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--allow-empty',
        '-m',
        'initial'
      );
      const project = await realCodebaseStore.createCodebase({ name: 'held', default_cwd: repo });
      const checkouts: string[] = [];
      const envIds: string[] = [];
      for (const [index, name] of names.entries()) {
        const checkout = join(root, name);
        git('-C', repo, 'worktree', 'add', '-b', name, checkout);
        const env = await realEnvironmentStore.create({
          codebase_id: project.id,
          workflow_type: 'issue',
          workflow_id: String(index),
          provider: 'worktree',
          working_path: checkout,
          branch_name: toBranchName(name),
        });
        checkouts.push(checkout);
        envIds.push(env.id);
      }
      const startRun = async (checkout: string): Promise<string> => {
        const runId = crypto.randomUUID();
        await db.query(
          `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
           VALUES ($1, 'cli', $1)`,
          [runId]
        );
        await db.query(
          `INSERT INTO remote_agent_workflow_runs
             (id, conversation_id, workflow_name, user_message, status, metadata, codebase_id, working_path)
           VALUES ($1, $1, 'wf', 'test', 'running', '{}', $2, $3)`,
          [runId, project.id, checkout]
        );
        return runId;
      };
      mockGetCodebase.mockResolvedValue({ ...MOCK_CODEBASE, id: project.id, default_cwd: repo });
      mockListByCodebase.mockImplementation(async id => [
        ...(await realEnvironmentStore.listByCodebase(id)),
      ]);
      mockIsWorktreeRegistered.mockImplementation(checkRealRegistration);
      mockRemoveWorktree.mockImplementation(removeRealWorktree);
      mockDeleteCodebase.mockImplementation(realCodebaseStore.deleteCodebase);
      useRealLease();
      await act({
        db,
        id: project.id,
        checkouts,
        envIds,
        startRun,
        remove: (query = '') =>
          makeApp().request(`/api/codebases/${project.id}${query}`, { method: 'DELETE' }),
      });
    } finally {
      mockGetCodebase.mockReset();
      mockListByCodebase.mockReset();
      querySpy.mockRestore();
      databaseSpy.mockRestore();
      dialectSpy.mockRestore();
      await db.close();
      await removeTempTree(root);
    }
  }

  const gone = (path: string) => stat(path).catch((error: NodeJS.ErrnoException) => error.code);

  test('refuses while a run holds one of its worktrees, and force removes it without reading holders', async () => {
    await withRealProject(['held'], async ({ id, checkouts, envIds, startRun, remove }) => {
      const [checkout] = checkouts as [string];
      const runId = await startRun(checkout);
      const refused = await remove('?force=false');
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { error: string }).error).toContain(runId.slice(0, 8));
      expect((await stat(checkout)).isDirectory()).toBe(true);
      expect((await realEnvironmentStore.getById(envIds[0] as string))?.status).toBe('active');
      expect(await realCodebaseStore.getCodebase(id)).not.toBeNull();

      mockReadCheckoutHolders.mockClear();
      const forced = await remove('?force=true');
      expect(forced.status).toBe(200);
      expect(mockReadCheckoutHolders).not.toHaveBeenCalled();
      expect(await gone(checkout)).toBe('ENOENT');
      expect(await realCodebaseStore.getCodebase(id)).toBeNull();
    });
  });

  for (const force of [false, true]) {
    test(`a run that starts on the second worktree after the early read ${force ? 'does not stop a forced deletion' : 'refuses with nothing removed'}`, async () => {
      await withRealProject(['first', 'second'], async ({ id, checkouts, startRun, remove }) => {
        const [first, second] = checkouts as [string, string];
        const realLease = mockWithCheckoutRemoval.getMockImplementation()!;
        let runId = '';
        let leases = 0;
        // The holder starts on whichever worktree is claimed second, so the one claimed
        // first is already claimed (and, were removal per claim, gone) when it is read.
        mockWithCheckoutRemoval.mockImplementation(async (observed, lease, removeIt) => {
          if (++leases === 2) runId = await startRun(observed.working_path);
          return realLease(observed, lease, removeIt);
        });
        const response = await remove(force ? '?force=true' : '');
        expect(runId).not.toBe('');
        if (force) {
          expect(response.status).toBe(200);
          expect([await gone(first), await gone(second)]).toEqual(['ENOENT', 'ENOENT']);
          expect(await realCodebaseStore.getCodebase(id)).toBeNull();
          return;
        }
        expect(response.status).toBe(409);
        expect(((await response.json()) as { error: string }).error).toContain(runId.slice(0, 8));
        expect(mockRemoveWorktree).not.toHaveBeenCalled();
        expect((await stat(first)).isDirectory()).toBe(true);
        expect((await stat(second)).isDirectory()).toBe(true);
        const envs = await realEnvironmentStore.listByCodebase(id);
        expect(envs.map(env => env.status)).toEqual(['active', 'active']);
        expect(await realCodebaseStore.getCodebase(id)).not.toBeNull();
      });
    });
  }

  test('force does not remove a worktree with uncommitted work', async () => {
    await withRealProject(['dirty'], async ({ id, checkouts, envIds, remove }) => {
      const [checkout] = checkouts as [string];
      await writeFile(join(checkout, 'work.txt'), 'unsaved');
      const response = await remove('?force=true');
      expect(response.status).toBe(500);
      expect((await stat(join(checkout, 'work.txt'))).isFile()).toBe(true);
      expect((await realEnvironmentStore.getById(envIds[0] as string))?.status).toBe('active');
      expect(await realCodebaseStore.getCodebase(id)).not.toBeNull();
    });
  });

  test('force does not skip the active-container refusal', async () => {
    mockGetCodebase.mockResolvedValueOnce(MOCK_CODEBASE);
    mockListByCodebase.mockResolvedValueOnce([
      MOCK_ENV,
      { ...MOCK_ENV, id: 'container-one', provider: 'container' },
    ]);
    const response = await makeApp().request('/api/codebases/codebase-uuid-1?force=true', {
      method: 'DELETE',
    });
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toContain('container-one');
    expect(mockRemoveWorktree).not.toHaveBeenCalled();
    expect(mockDeleteCodebase).not.toHaveBeenCalled();
  });

  test('rejects a force value other than true or false', async () => {
    mockGetCodebase.mockResolvedValueOnce(MOCK_CODEBASE);
    const response = await makeApp().request('/api/codebases/codebase-uuid-1?force=yes', {
      method: 'DELETE',
    });
    expect(response.status).toBe(400);
    expect(mockListByCodebase).not.toHaveBeenCalled();
    expect(mockDeleteCodebase).not.toHaveBeenCalled();
  });

  test('a worktree stat permission error keeps its cleanup record and project', async () => {
    mockStat.mockRejectedValueOnce(
      Object.assign(new Error('permission denied'), { code: 'EACCES' })
    );
    mockGetCodebase.mockResolvedValueOnce(MOCK_CODEBASE);
    mockListByCodebase.mockResolvedValueOnce([MOCK_ENV]);
    const response = await makeApp().request('/api/codebases/codebase-uuid-1', {
      method: 'DELETE',
    });
    expect(response.status).toBe(500);
    expect(mockIsWorktreeRegistered).not.toHaveBeenCalled();
    expect(mockRemoveWorktree).not.toHaveBeenCalled();
    expect(mockMarkDestroyed).not.toHaveBeenCalled();
    expect(mockDeleteCodebase).not.toHaveBeenCalled();
  });

  test('reports the retained workspace and manual cleanup when directory removal fails', async () => {
    const path = join(workspacesRoot, 'owner', 'repo');
    mockGetCodebase.mockResolvedValueOnce({ ...MOCK_CODEBASE, default_cwd: path });
    mockListByCodebase.mockResolvedValueOnce([]);
    mockRm.mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    const response = await makeApp().request('/api/codebases/codebase-uuid-1', {
      method: 'DELETE',
    });
    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('registration deleted');
    expect(body.error).toContain(path);
    expect(body.error).toContain('manually');
    expect(mockDeleteCodebase).toHaveBeenCalled();
    expect(mockRm).toHaveBeenCalledWith(path, { recursive: true, force: true });
  });

  test('keeps the project and cleanup handle if worktree removal fails', async () => {
    mockGetCodebase.mockResolvedValueOnce(MOCK_CODEBASE);
    mockListByCodebase.mockResolvedValueOnce([{ ...MOCK_ENV, working_path: process.cwd() }]);
    mockRemoveWorktree.mockRejectedValueOnce(new Error('dirty worktree'));
    const response = await makeApp().request('/api/codebases/codebase-uuid-1', {
      method: 'DELETE',
    });
    expect(response.status).toBe(500);
    expect(((await response.json()) as { error: string }).error).toContain(MOCK_ENV.id);
    expect(mockMarkDestroyed).not.toHaveBeenCalled();
    expect(mockDeleteCodebase).not.toHaveBeenCalled();
  });

  test('retries a real dirty linked worktree without losing its cleanup handle', async () => {
    const root = await mkdtemp(join(tmpdir(), 'archon-delete-worktree-'));
    const repo = join(root, 'repo');
    const checkout = join(root, 'checkout');
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(['git', ...args]);
      expect(result.exitCode).toBe(0);
    };
    try {
      git('init', repo);
      git(
        '-C',
        repo,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--allow-empty',
        '-m',
        'initial'
      );
      git('-C', repo, 'worktree', 'add', '-b', 'cleanup-test', checkout);
      const dirtyFile = join(checkout, 'untracked.txt');
      await writeFile(dirtyFile, 'keep until the operator resolves it');
      mockGetCodebase.mockResolvedValue({ ...MOCK_CODEBASE, default_cwd: repo });
      mockListByCodebase.mockResolvedValue([{ ...MOCK_ENV, working_path: checkout }]);
      mockRemoveWorktree.mockImplementation(removeRealWorktree);
      mockIsWorktreeRegistered.mockImplementation(checkRealRegistration);
      const app = makeApp();
      expect(
        (await app.request('/api/codebases/codebase-uuid-1', { method: 'DELETE' })).status
      ).toBe(500);
      expect(await Bun.file(dirtyFile).text()).toContain('keep until');
      expect(mockMarkDestroyed).not.toHaveBeenCalled();
      expect(mockDeleteCodebase).not.toHaveBeenCalled();

      await unlink(dirtyFile);
      expect(
        (await app.request('/api/codebases/codebase-uuid-1', { method: 'DELETE' })).status
      ).toBe(200);
      expect(await stat(checkout).catch(error => error.code)).toBe('ENOENT');
      expect((await stat(repo)).isDirectory()).toBe(true);
      expect(mockMarkDestroyed).toHaveBeenCalledWith(
        expect.objectContaining({ id: MOCK_ENV.id, working_path: expect.any(String) })
      );
      expect(mockDeleteCodebase).toHaveBeenCalledWith('codebase-uuid-1');
    } finally {
      await removeTempTree(root);
    }
  });

  test('finishes tracking an already removed worktree on retry', async () => {
    const root = await mkdtemp(join(tmpdir(), 'archon-delete-missing-'));
    try {
      mockGetCodebase.mockResolvedValueOnce(MOCK_CODEBASE);
      mockListByCodebase.mockResolvedValueOnce([
        { ...MOCK_ENV, working_path: join(root, 'missing') },
      ]);
      const response = await makeApp().request('/api/codebases/codebase-uuid-1', {
        method: 'DELETE',
      });
      expect(response.status).toBe(200);
      expect(mockRemoveWorktree).not.toHaveBeenCalled();
      expect(mockMarkDestroyed).toHaveBeenCalledWith(
        expect.objectContaining({ id: MOCK_ENV.id, working_path: expect.any(String) })
      );
    } finally {
      await removeTempTree(root);
    }
  });

  for (const failure of [
    new ActiveContainerEnvironmentsError(['new-container']),
    new ActiveWorktreeEnvironmentsError(['new-worktree']),
  ]) {
    test(`returns the transactional refusal: ${failure.name}`, async () => {
      mockGetCodebase.mockResolvedValueOnce(MOCK_CODEBASE);
      mockListByCodebase.mockResolvedValueOnce([]);
      mockDeleteCodebase.mockRejectedValueOnce(failure);
      const response = await makeApp().request('/api/codebases/codebase-uuid-1', {
        method: 'DELETE',
      });
      expect(response.status).toBe(409);
      expect(((await response.json()) as { error: string }).error).toBe(failure.message);
    });
  }

  test('returns 404 when codebase not found', async () => {
    mockGetCodebase.mockImplementationOnce(async () => null);

    const app = makeApp();
    const response = await app.request('/api/codebases/unknown-id', { method: 'DELETE' });
    expect(response.status).toBe(404);

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('not found');
  });

  test('does not delete disk directory for external (non-Archon-managed) repos', async () => {
    // The codebase's default_cwd is outside the Archon workspaces root
    mockGetCodebase.mockImplementationOnce(async () => ({
      ...MOCK_CODEBASE,
      default_cwd: '/home/user/my-external-repo',
    }));
    mockListByCodebase.mockImplementationOnce(async () => []);
    mockDeleteCodebase.mockImplementationOnce(async () => {});

    const app = makeApp();
    const response = await app.request('/api/codebases/codebase-uuid-1', { method: 'DELETE' });
    expect(response.status).toBe(200);

    const body = (await response.json()) as { success: boolean };
    expect(body.success).toBe(true);
  });

  test('returns 500 when DB delete throws', async () => {
    mockGetCodebase.mockImplementationOnce(async () => MOCK_CODEBASE);
    mockListByCodebase.mockImplementationOnce(async () => []);
    mockDeleteCodebase.mockImplementationOnce(async () => {
      throw new Error('FK constraint violation');
    });

    const app = makeApp();
    const response = await app.request('/api/codebases/codebase-uuid-1', { method: 'DELETE' });
    expect(response.status).toBe(500);

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Failed to delete codebase');
  });
});

test('base branch prefill is read-only and returns the detected remote name', async () => {
  mockCloneRepository.mockClear();
  mockRegisterRepository.mockClear();
  mockRegisterFolder.mockClear();
  const response = await makeApp().request('/api/codebases/base-branch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://github.com/user/repo' }),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ kind: 'repo', defaultBranch: 'dev', reason: null });
  expect(mockCloneRepository).not.toHaveBeenCalled();
  expect(mockRegisterRepository).not.toHaveBeenCalled();
  expect(mockRegisterFolder).not.toHaveBeenCalled();
});

test('registration forwards an explicit branch choice', async () => {
  mockCloneRepository.mockResolvedValue({ codebaseId: 'clone-uuid-1', alreadyExisted: false });
  mockGetCodebase.mockImplementationOnce(async () => MOCK_CODEBASE);
  const response = await makeApp().request('/api/codebases', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://github.com/user/repo', base_branch: 'release' }),
  });
  expect(response.status).toBe(201);
  expect(mockCloneRepository).toHaveBeenLastCalledWith('https://github.com/user/repo', {
    baseBranch: 'release',
  });
});

test('prefill of a local path follows the registration rule', async () => {
  async function inspect(path: string): Promise<unknown> {
    const response = await makeApp().request('/api/codebases/base-branch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    expect(response.status).toBe(200);
    return response.json();
  }
  mockInspectBaseBranch.mockClear();
  // A subdirectory reads the remote default at its repository root.
  mockFindRepoRoot.mockResolvedValueOnce('/repo');
  mockInspectBaseBranch.mockResolvedValueOnce({
    kind: 'repo',
    defaultBranch: null,
    reason: 'unknown_head',
  });
  expect(await inspect('/repo/pkg')).toEqual({
    kind: 'repo',
    defaultBranch: null,
    reason: 'unknown_head',
  });
  expect(mockInspectBaseBranch).toHaveBeenLastCalledWith({ path: '/repo' }, expect.anything());
  // A path in no repository needs the folder choice.
  mockFindRepoRoot.mockResolvedValueOnce(null);
  expect(await inspect('/notes')).toEqual({ kind: 'folder' });
  // A path registered exactly, even a folder, answers with that project.
  mockFindCodebaseByDefaultCwd.mockResolvedValueOnce({ ...MOCK_CODEBASE, default_cwd: '/notes' });
  expect(await inspect('/notes')).toEqual({ kind: 'registered' });
  // So does a subdirectory of a registered repository.
  mockFindRepoRoot.mockResolvedValueOnce('/repo');
  mockFindRegisteredCheckout.mockResolvedValueOnce({ ...MOCK_CODEBASE, default_cwd: '/repo' });
  expect(await inspect('/repo/pkg')).toEqual({ kind: 'registered' });
  expect(mockInspectBaseBranch).toHaveBeenCalledTimes(1);
});

test('registration reports typed branch and folder errors as bad requests', async () => {
  const { ProjectRegistrationError } = await import('@archon/core');
  mockRegisterFolder.mockRejectedValueOnce(
    new ProjectRegistrationError('Folder projects have no base branch; remove --base-branch.')
  );
  const response = await makeApp().request('/api/codebases', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: '/git-root', folder: true, base_branch: 'release' }),
  });
  expect(response.status).toBe(400);
  expect(await response.text()).toContain('Folder projects have no base branch');
});
