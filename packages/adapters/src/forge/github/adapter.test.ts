/**
 * Unit tests for GitHub adapter
 *
 * Note: Database modules are mocked to prevent self-filtering tests from
 * writing phantom records (e.g., testuser/testrepo) to the real SQLite DB.
 *
 * ARCHON_HOME INVARIANT (#2305): this file must create nothing under
 * `$ARCHON_HOME`. `mock.module()` MERGES over the real module rather than
 * replacing it, so every export a factory below omits keeps its REAL
 * implementation and quietly does real I/O. Two such gaps produced a real
 * `archon.db` and `bin/git-credential-archon`:
 *
 *   - `cloneMissingCheckout` (step 8, clone)
 *     → takes the registration lock in the real SQLite database, and in App mode
 *       installs the bundled helper script into ~/.archon/bin/
 *   - `handleMessage`           (step 13, orchestrator)
 *     → opens the real SQLite database and creates ~/.archon/workspaces/
 *
 * Both are stubbed below. The package-cwd test preload checks its own
 * temporary ARCHON_HOME after each test (src/test/no-archon-home-writes.ts).
 */
import { unusedOperatorDeps } from '@archon/core/test/operator-deps';
import {
  describe,
  test,
  expect,
  mock,
  spyOn,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from 'bun:test';
import type { Mock } from 'bun:test';
import type { Codebase } from '@archon/core';
import type { Octokit } from '@octokit/rest';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { WorkflowEventSignalCandidate } from '@archon/core/db/workflows';

// Mock logger to suppress noisy output during tests
const mockLogger = {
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
};
const paths = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  createLogger: mock(() => mockLogger),
  getCommandFolderSearchPaths: mock(() => ['.archon/commands', '.claude/commands']),
  getProjectSourcePath: mock(
    (owner: string, repo: string) => `/tmp/test-workspaces/${owner}/${repo}/source`
  ),
  ensureProjectStructure: mock(async () => undefined),
  resolveRepoProjectIdentity: paths.resolveRepoProjectIdentity,
}));

// Only mock what's needed for the adapter's direct functionality
const mockExecFile = mock(
  (
    _cmd: string,
    _args: string[],
    _opts: unknown,
    callback: (err: Error | null, result: { stdout: string; stderr: string }) => void
  ) => {
    callback(null, { stdout: '', stderr: '' });
  }
);

mock.module('child_process', () => ({
  execFile: mockExecFile,
}));

// Mock database modules to prevent self-filtering tests from writing
// phantom records (testuser/testrepo) to the real SQLite database.
// handleWebhook() calls getOrCreateConversation + getOrCreateCodebaseForRepo
// before hitting unmocked Octokit calls - those DB writes persisted silently.
const mockGetOrCreateConversation = mock(async () => ({
  id: 'conv-test',
  codebase_id: null,
  cwd: null,
  isolation_env_id: null,
}));
const mockUpdateConversation = mock(async () => {});

mock.module('@archon/core/db/conversations', () => ({
  bindConversationCheckout: mock(async () => true),
  selectConversationProject: mock(() => Promise.resolve()),
  getOrCreateConversation: mockGetOrCreateConversation,
  updateConversation: mockUpdateConversation,
}));

const mockUpdateCodebase = mock(async () => {});
const mockFindCodebaseByRepoUrl = mock(
  async (): Promise<Pick<
    Codebase,
    'id' | 'repository_url' | 'default_cwd' | 'name' | 'storage_key'
  > | null> => null
);
const newCodebase = async () => ({
  id: 'codebase-test',
  name: 'testuser/testrepo',
  default_cwd: '/tmp/test',
  storage_key: null,
});
const mockCreateCodebase = mock(newCodebase);

mock.module('@archon/core/db/codebases', () => ({
  findCodebaseByRepoUrl: mockFindCodebaseByRepoUrl,
  createManagedCodebase: mockCreateCodebase,
  updateCodebase: mockUpdateCodebase,
  getCodebaseCommands: mock(async () => ({})),
  updateCodebaseCommands: mock(async () => {}),
}));

// Mock the users module so adapter.handleWebhook's user-id resolution can be
// inspected without hitting the real DB. Captures the (platform, login) args
// so the comment.user.login ?? sender.login fallback can be asserted.
const mockFindOrCreateUserByPlatformIdentity = mock(
  async (_platform: string, _platformUserId: string, _displayName?: string) => ({
    id: 'user-test-uuid',
    display_name: 'Test',
    email: null,
    created_at: new Date(),
    updated_at: new Date(),
  })
);
mock.module('@archon/core/db/users', () => ({
  findUserByPlatformIdentity: mock(async () => null),
  findOrCreateUserByPlatformIdentity: mockFindOrCreateUserByPlatformIdentity,
}));

// Mock @archon/git for the repository readiness the webhook flow reaches
const mockSyncRepository = mock<typeof import('@archon/git')['syncRepository']>(async () => ({
  ok: true,
  value: undefined,
}));
const mockAddSafeDirectory = mock(async () => undefined);

// execFileAsync is exported by @archon/git and must exist on the mocked
// namespace rather than be `undefined` (which would TypeError if reached).
// Its only assertion is that the PR webhook path never execs `gh`:
// cloneMissingCheckout, which reaches it through the credential-helper install, is
// stubbed at file scope (see below), and that use of execFileAsync is covered in
// @archon/core instead.
const mockExecFileAsync = mock(async (_cmd: string, _args: string[]) => ({
  stdout: '',
  stderr: '',
}));

mock.module('@archon/git', () => ({
  unlockWorktreeCommand: mock(() => 'git worktree unlock'),
  fetchBranch: mock(async () => undefined),
  mergeBase: mock(async () => null),
  removeSafeDirectory: mock(async () => undefined),
  syncRepository: mockSyncRepository,
  addSafeDirectory: mockAddSafeDirectory,
  findRepoRoot: mock(async () => null),
  isWorktreePath: mock(async () => false),
  toRepoPath: (p: string) => p,
  toBranchName: (n: string) => n,
  toWorktreePath: (p: string) => p,
  execFileAsync: mockExecFileAsync,
  mkdirAsync: mock(async () => undefined),
}));

import { GitHubAdapter } from './adapter';
import type { WebhookEvent } from './types';
// Namespace import so the dedup tests can spyOn(core, 'handleMessage') — the
// orchestrator entry point the adapter calls after webhook setup succeeds.
import * as core from '@archon/core';
import * as managedCheckout from '@archon/core/handlers/managed-checkout';
import * as workflowDb from '@archon/core/db/workflows';
import * as readiness from './repository-readiness';

// Create a mock lock manager that immediately executes handlers
const mockAcquireLock = mock(async (_id: string, handler: () => Promise<void>) => {
  await handler();
  return { status: 'started' as const, turnId: 'turn-1' };
});
const mockLockManager = {
  acquireLock: mockAcquireLock,
};

/**
 * File-wide stubs for the `@archon/core` functions `handleWebhook()` reaches in
 * its final steps. `spyOn` (not `mock.module`) because `context.test.ts` already
 * mock.modules `@archon/core` with a different shape, and two conflicting
 * factories for one path is exactly the pollution CLAUDE.md forbids — and
 * because spies are reversible.
 *
 * Lifetime is deliberately the WHOLE FILE, not a single describe block. The
 * `handleMessage` spy used to be scoped to `webhook delivery dedup`, whose
 * `afterAll` restored it before `App mode` ran — which is how the App-mode
 * webhook test ended up running the real orchestrator and opening the real
 * SQLite database (#2305).
 */
let handleMessageSpy: ReturnType<typeof spyOn<typeof core, 'handleMessage'>>;
let cloneMissingCheckoutSpy: ReturnType<
  typeof spyOn<typeof managedCheckout, 'cloneMissingCheckout'>
>;

beforeAll(() => {
  handleMessageSpy = spyOn(core, 'handleMessage').mockImplementation(async () => 'answered');
  cloneMissingCheckoutSpy = stubCloneMissingCheckout();
});

function stubCloneMissingCheckout(): typeof cloneMissingCheckoutSpy {
  return spyOn(managedCheckout, 'cloneMissingCheckout').mockImplementation(
    async (_codebases, project) => project
  );
}

afterAll(() => {
  handleMessageSpy.mockRestore();
  cloneMissingCheckoutSpy.mockRestore();
});

/**
 * A path that is guaranteed not to exist, so `ensureRepoReady` takes its CLONE
 * branch rather than the "directory already exists → sync" branch.
 *
 * Shared literals like `/tmp/clone-test` are a collision waiting to happen, and
 * the failure is silent in the wrong direction: on a machine where the path
 * exists, a `not.toHaveBeenCalled()` assertion downstream of the clone branch
 * passes for the wrong reason. Unique per call, and never created.
 */
function unclonedPath(): string {
  return join(tmpdir(), `archon-clone-test-${randomUUID()}`);
}

/**
 * Every Octokit REST endpoint `handleWebhook()` can reach, stubbed to RESOLVE:
 * `repos.get` (step 7), `issues.createComment` (postComment) and
 * `issues.listComments` (step 12, thread context).
 *
 * Resolving is the point. A stub that only makes `repos.get` REJECT looks
 * complete but merely stops the flow at step 7's catch-and-return, leaving
 * steps 8-13 unmocked; the first payload or code change that gets past step 7
 * then silently falls into real I/O. Stub the whole surface instead.
 */
type CreateCommentArgs = NonNullable<Parameters<Octokit['rest']['issues']['createComment']>[0]>;
type ListCommentsArgs = NonNullable<Parameters<Octokit['rest']['issues']['listComments']>[0]>;
type ListComment = Awaited<ReturnType<Octokit['rest']['issues']['listComments']>>['data'][number];
type ListCommentUser = Pick<NonNullable<ListComment['user']>, 'login'>;
type CreateComment = (args: CreateCommentArgs) => Promise<unknown>;
type ListComments = (args: ListCommentsArgs) => Promise<{
  data: { body?: ListComment['body'] | null; user?: ListCommentUser | null }[];
}>;
type RepositoryData = Awaited<ReturnType<Octokit['rest']['repos']['get']>>['data'];

interface OctokitStubs {
  reposGet: Mock<
    (
      args: NonNullable<Parameters<Octokit['rest']['repos']['get']>[0]>
    ) => Promise<{ data: Pick<RepositoryData, 'default_branch'> }>
  >;
  listComments: Mock<ListComments>;
  createComment: Mock<CreateComment>;
}

function makeCreateCommentMock(): Mock<CreateComment> {
  return mock(async () => ({ data: {} }));
}

function makeListCommentsMock(
  data: Awaited<ReturnType<ListComments>>['data'] = []
): Mock<ListComments> {
  return mock(async () => ({ data }));
}

/**
 * Replaces an adapter's private Octokit client with that surface and returns
 * the stubs, for the callers that assert against them.
 */
function installOctokitStubs(
  adapter: GitHubAdapter,
  overrides: Partial<Pick<OctokitStubs, 'createComment' | 'listComments'>> = {}
): OctokitStubs {
  const stubs: OctokitStubs = {
    reposGet: mock(async () => ({ data: { default_branch: 'main' } })),
    listComments: overrides.listComments ?? makeListCommentsMock(),
    createComment: overrides.createComment ?? makeCreateCommentMock(),
  };
  // @ts-expect-error - replacing private Octokit client for testing
  adapter.octokit = {
    rest: {
      repos: { get: stubs.reposGet },
      issues: { listComments: stubs.listComments, createComment: stubs.createComment },
    },
  };
  return stubs;
}

describe('GitHubAdapter', () => {
  let adapter: GitHubAdapter;

  beforeEach(() => {
    mockLogger.info.mockClear();
    mockLogger.debug.mockClear();
    mockLogger.warn.mockClear();
    mockExecFile.mockClear();
    adapter = new GitHubAdapter(
      { kind: 'pat', token: 'fake-token-for-testing' },
      'fake-webhook-secret',
      mockLockManager,
      unusedOperatorDeps
    );
  });

  test('initialization logs', () => {
    expect(mockLogger.info).toHaveBeenCalled();
  });

  test('the PAT client calls api.github.com, or the GITHUB_URL Enterprise API root', () => {
    // @ts-expect-error - reading the private Octokit client
    expect(adapter.octokit.request.endpoint.DEFAULTS.baseUrl).toBe('https://api.github.com');
    process.env.GITHUB_URL = 'https://ghe.example';
    try {
      const enterprise = new GitHubAdapter(
        { kind: 'pat', token: 'fake-token-for-testing' },
        'fake-webhook-secret',
        mockLockManager,
        unusedOperatorDeps
      );
      // @ts-expect-error - reading the private Octokit client
      expect(enterprise.octokit.request.endpoint.DEFAULTS.baseUrl).toBe(
        'https://ghe.example/api/v3'
      );
    } finally {
      delete process.env.GITHUB_URL;
    }
  });

  describe('conversational webhook receipt', () => {
    let originalAllowedUsers: string | undefined;

    beforeEach(() => {
      originalAllowedUsers = process.env.GITHUB_ALLOWED_USERS;
      process.env.GITHUB_ALLOWED_USERS = 'user123';
      adapter = new GitHubAdapter(
        { kind: 'pat', token: 'fake-token-for-testing' },
        'fake-webhook-secret',
        mockLockManager,
        unusedOperatorDeps,
        'archon'
      );
      installOctokitStubs(adapter);
      handleMessageSpy.mockClear();
      mockAcquireLock.mockClear();
      mockGetOrCreateConversation.mockClear();
      mockLogger.debug.mockClear();
      mockLogger.info.mockClear();
      mockLogger.error.mockClear();
    });

    afterEach(() => {
      if (originalAllowedUsers === undefined) delete process.env.GITHUB_ALLOWED_USERS;
      else process.env.GITHUB_ALLOWED_USERS = originalAllowedUsers;
    });

    /** An issue comment that mentions the bot, so only the allowlist can stop its dispatch. */
    function ordinaryComment(login: string): WebhookEvent {
      return {
        action: 'created',
        issue: {
          number: 42,
          title: 'Test issue',
          body: 'Description',
          user: { login },
          labels: [],
          state: 'open',
        },
        comment: { body: '@archon help', user: { login } },
        repository: {
          owner: { login: 'testuser' },
          name: 'testrepo',
          full_name: 'testuser/testrepo',
          html_url: 'https://github.com/testuser/testrepo',
          default_branch: 'main',
        },
        sender: { login },
      };
    }

    async function receive(eventName: string, event: unknown): Promise<void> {
      const body = JSON.stringify(event);
      const signature =
        'sha256=' + createHmac('sha256', 'fake-webhook-secret').update(body).digest('hex');
      const handler = spyOn(adapter, 'handleWebhook');
      try {
        expect(await adapter.receiveWebhook(body, signature, 'delivery-1', eventName)).toBe(
          'accepted'
        );
        expect(handler).toHaveBeenCalledTimes(1);
        await handler.mock.results[0].value;
      } finally {
        handler.mockRestore();
      }
    }

    test.each(['installation', 'installation_repositories', 'future_event'])(
      'ignores %s without a repository',
      async eventName => {
        const event = {
          action: 'created',
          installation: { id: 123 },
          repositories_added: [],
          repositories_removed: [],
          sender: { login: 'user123' },
        };
        await receive(eventName, event satisfies WebhookEvent);
        expect(mockLogger.error).not.toHaveBeenCalled();
        expect(mockGetOrCreateConversation).not.toHaveBeenCalled();
        expect(mockAcquireLock).not.toHaveBeenCalled();
        expect(handleMessageSpy).not.toHaveBeenCalled();
      }
    );

    test('ignores a repository without an owner', async () => {
      await receive('issue_comment', {
        repository: { name: 'testrepo' },
        sender: { login: 'user123' },
      });
      expect(mockLogger.error).not.toHaveBeenCalled();
      expect(handleMessageSpy).not.toHaveBeenCalled();
    });

    test('rejects unauthorized senders before the repository check', async () => {
      await receive('installation', { sender: { login: 'outsider' } });
      // The refusal is recorded even though the event names no repository.
      expect(mockLogger.info).toHaveBeenCalledWith(
        { platform: 'github' },
        'github.unauthorized_webhook'
      );
      expect(handleMessageSpy).not.toHaveBeenCalled();
    });

    test('an allowlist that names no valid user rejects every sender', async () => {
      process.env.GITHUB_ALLOWED_USERS = ' ,  , ';
      adapter = new GitHubAdapter(
        { kind: 'pat', token: 'fake-token-for-testing' },
        'fake-webhook-secret',
        mockLockManager,
        unusedOperatorDeps,
        'archon'
      );
      installOctokitStubs(adapter);
      await receive('issue_comment', ordinaryComment('user123'));
      expect(mockGetOrCreateConversation).not.toHaveBeenCalled();
      expect(handleMessageSpy).not.toHaveBeenCalled();
    });

    test('rejects invalid signatures before parsing or checking repository shape', async () => {
      expect(
        await adapter.receiveWebhook('invalid json', 'sha256=invalid', 'id', 'installation')
      ).toBe('invalid_signature');
      expect(handleMessageSpy).not.toHaveBeenCalled();
    });

    test('processes an ordinary issue comment, matching the sender case-insensitively', async () => {
      await receive('issue_comment', ordinaryComment('USER123'));
      expect(mockGetOrCreateConversation).toHaveBeenCalledWith(
        'github',
        'testuser/testrepo#42',
        'codebase-test'
      );
      expect(handleMessageSpy).toHaveBeenCalledTimes(1);
      expect(handleMessageSpy.mock.calls[0][1]).toBe('testuser/testrepo#42');
      expect(handleMessageSpy.mock.calls[0][2]).toContain('[GitHub Issue Context]');
      expect(handleMessageSpy.mock.calls[0][2]).toEndWith('help');
      expect(mockLogger.error).not.toHaveBeenCalled();
    });
  });

  describe('check_run.completed workflow signal', () => {
    const wait = {
      owner: 'loop_group' as const,
      nodeId: 'await-checks',
      bodyWaitId: 'ci-pause',
      iteration: 1,
      sessionId: null,
      sessionProvider: null,
      kind: 'event' as const,
      event: 'checks.complete',
      pauseId: 'check-occurrence',
      waitingSince: '2026-08-24T10:00:00.000Z',
      resumeAt: '2099-08-24T11:00:00.000Z',
    };
    const pullRequestRecord = {
      schemaVersion: 1,
      repo: { host: 'github.com', path: 'Example/Repo' },
      number: 42,
      url: 'https://github.com/unrelated/project/pull/999',
      head: 'a-branch-that-is-not-used-for-matching',
      base: 'dev',
      is_draft: true,
      state: 'open',
      head_repo: { host: 'github.com', path: 'Example/Repo' },
      head_revision: 'headsha',
      base_revision: 'basesha',
      maintainer_can_modify: null,
    };
    let originalAllowedUsers: string | undefined;
    let listCandidatesSpy: ReturnType<
      typeof spyOn<typeof workflowDb, 'listWorkflowEventSignalCandidates'>
    >;
    let signalWaitSpy: ReturnType<typeof spyOn<typeof workflowDb, 'signalWorkflowWait'>>;

    const candidate = (
      runId: string,
      structuredOutput: unknown = pullRequestRecord,
      candidateWait = wait
    ): WorkflowEventSignalCandidate => ({
      runId,
      wait: candidateWait,
      outputType: 'pull-request',
      structuredOutput,
    });

    const payload = (overrides: Record<string, unknown> = {}): string =>
      JSON.stringify({
        action: 'completed',
        check_run: {
          status: 'completed',
          conclusion: 'success',
          completed_at: '2026-08-24T10:05:00.000Z',
          pull_requests: [{ number: 42 }, { number: 42 }],
        },
        repository: { full_name: 'example/repo' },
        sender: { login: 'github-actions[bot]' },
        ...overrides,
      });

    const deliver = async (body: string): Promise<void> => {
      const signature = 'sha256=' + createHmac('sha256', 'check-secret').update(body).digest('hex');
      await adapter.receiveWebhook(body, signature, 'delivery-check', 'check_run');
    };

    beforeAll(() => {
      listCandidatesSpy = spyOn(workflowDb, 'listWorkflowEventSignalCandidates');
      signalWaitSpy = spyOn(workflowDb, 'signalWorkflowWait');
    });

    afterAll(() => {
      listCandidatesSpy.mockRestore();
      signalWaitSpy.mockRestore();
    });

    beforeEach(() => {
      originalAllowedUsers = process.env.GITHUB_ALLOWED_USERS;
      process.env.GITHUB_ALLOWED_USERS = 'human-allowlisted-user';
      adapter = new GitHubAdapter(
        { kind: 'pat', token: 'fake-token-for-testing' },
        'check-secret',
        mockLockManager,
        unusedOperatorDeps
      );
      listCandidatesSpy.mockReset();
      listCandidatesSpy.mockImplementation(async () => []);
      signalWaitSpy.mockReset();
      signalWaitSpy.mockImplementation(async () => ({ signaled: true }));
      handleMessageSpy.mockClear();
      mockLogger.warn.mockClear();
    });

    afterEach(() => {
      if (originalAllowedUsers === undefined) delete process.env.GITHUB_ALLOWED_USERS;
      else process.env.GITHUB_ALLOWED_USERS = originalAllowedUsers;
    });

    test('signals the exact matching wait and bypasses the human sender allowlist', async () => {
      listCandidatesSpy.mockImplementation(async () => [candidate('run-42')]);

      await deliver(payload());

      // The delivery names pull request 42 twice; the run is still signaled once.
      expect(signalWaitSpy).toHaveBeenCalledTimes(1);
      expect(signalWaitSpy).toHaveBeenCalledWith('run-42', wait, { conclusion: 'success' });
      expect(handleMessageSpy).not.toHaveBeenCalled();
    });

    test('signals a wait keyed to the GITHUB_URL Enterprise host, and not a github.com one', async () => {
      process.env.GITHUB_URL = 'https://ghe.example';
      try {
        adapter = new GitHubAdapter(
          { kind: 'pat', token: 'fake-token-for-testing' },
          'check-secret',
          mockLockManager,
          unusedOperatorDeps
        );
      } finally {
        delete process.env.GITHUB_URL;
      }
      const enterpriseRepo = { host: 'ghe.example', path: 'Example/Repo' };
      listCandidatesSpy.mockImplementation(async () => [
        candidate('run-ghe', { ...pullRequestRecord, repo: enterpriseRepo }),
        candidate('run-dotcom'),
      ]);

      await deliver(payload());

      expect(signalWaitSpy).toHaveBeenCalledTimes(1);
      expect(signalWaitSpy).toHaveBeenCalledWith('run-ghe', wait, { conclusion: 'success' });
    });

    test('matches only the qualified repository and PR number, never branch or URL', async () => {
      listCandidatesSpy.mockImplementation(async () => [
        candidate('wrong-repo', {
          ...pullRequestRecord,
          repo: { host: 'github.com', path: 'other/repo' },
        }),
        candidate('wrong-number', { ...pullRequestRecord, number: 7 }),
        { ...candidate('wrong-type'), outputType: 'plan' },
        candidate('malformed-record', { number: 42 }),
      ]);

      await deliver(payload());

      expect(signalWaitSpy).not.toHaveBeenCalled();
    });

    test('does not let an old completion satisfy a newer wait occurrence', async () => {
      const newerWait = { ...wait, waitingSince: '2026-08-24T10:06:00.000Z' };
      listCandidatesSpy.mockImplementation(async () => [
        candidate('run-new-wait', pullRequestRecord, newerWait),
      ]);

      await deliver(payload());

      expect(signalWaitSpy).not.toHaveBeenCalled();
    });

    test('a lost signal CAS causes no secondary action', async () => {
      listCandidatesSpy.mockImplementation(async () => [candidate('run-raced')]);
      signalWaitSpy.mockImplementation(async () => ({ signaled: false }));

      await deliver(payload());

      expect(signalWaitSpy).toHaveBeenCalledTimes(1);
      expect(handleMessageSpy).not.toHaveBeenCalled();
    });

    test('ambiguous ownership signals neither run', async () => {
      listCandidatesSpy.mockImplementation(async () => [candidate('run-a'), candidate('run-b')]);

      await deliver(payload());

      expect(signalWaitSpy).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.anything(),
        'github.check_run_ownership_ambiguous'
      );
    });

    test.each([
      ['non-completed action', { action: 'requested' }],
      [
        'non-completed status',
        {
          check_run: {
            status: 'in_progress',
            conclusion: 'success',
            completed_at: '2026-08-24T10:05:00.000Z',
            pull_requests: [{ number: 42 }],
          },
        },
      ],
      [
        'null conclusion',
        {
          check_run: {
            status: 'completed',
            conclusion: null,
            completed_at: '2026-08-24T10:05:00.000Z',
            pull_requests: [{ number: 42 }],
          },
        },
      ],
    ])('ignores %s deliveries', async (_label, overrides) => {
      // A run owns the pull request, so only the delivery itself can keep it unsignaled.
      listCandidatesSpy.mockImplementation(async () => [candidate('run-42')]);
      await deliver(payload(overrides));
      expect(signalWaitSpy).not.toHaveBeenCalled();
    });
  });

  describe('self-filtering', () => {
    // Test context for self-filtering tests
    let originalAllowedUsers: string | undefined;

    /**
     * Creates an adapter with mocked signature verification and the full
     * resolving Octokit surface (see `installOctokitStubs`), so a payload that
     * survives self-filtering runs `handleWebhook()` to completion under mocks.
     * NOTHING here depends on a call failing to stop the flow early.
     *
     * These tests assert self-filtering and user attribution, both of which
     * happen at steps 4-5b — before any of the stubbed calls — so how far the
     * flow runs afterwards is deliberately not load-bearing for them.
     */
    function createSelfFilterAdapter(botMention = 'archon'): GitHubAdapter {
      const adapter = new GitHubAdapter(
        { kind: 'pat', token: 'fake-token-for-testing' },
        'fake-webhook-secret',
        mockLockManager,
        unusedOperatorDeps,
        botMention
      );
      installOctokitStubs(adapter);
      return adapter;
    }

    /**
     * Creates a webhook payload for issue comment events.
     */
    function createCommentPayload(commentBody: string, commentAuthor: string | undefined): string {
      const comment: { body: string; user?: { login: string } } = { body: commentBody };
      if (commentAuthor !== undefined) {
        comment.user = { login: commentAuthor };
      }
      return JSON.stringify({
        action: 'created',
        issue: {
          number: 42,
          title: 'Test Issue',
          body: 'Description',
          user: { login: 'user123' },
          labels: [],
          state: 'open',
        },
        comment,
        repository: {
          owner: { login: 'testuser' },
          name: 'testrepo',
          full_name: 'testuser/testrepo',
          html_url: 'https://github.com/testuser/testrepo',
          default_branch: 'main',
        },
        sender: { login: commentAuthor ?? 'user123' },
      });
    }

    beforeEach(() => {
      originalAllowedUsers = process.env.GITHUB_ALLOWED_USERS;
      delete process.env.GITHUB_ALLOWED_USERS;
      mockAcquireLock.mockClear();
      mockGetOrCreateConversation.mockClear();
      mockFindCodebaseByRepoUrl.mockClear();
      mockCreateCodebase.mockClear();
      mockFindOrCreateUserByPlatformIdentity.mockClear();
    });

    afterEach(() => {
      if (originalAllowedUsers !== undefined) {
        process.env.GITHUB_ALLOWED_USERS = originalAllowedUsers;
      }
    });

    test('webhook clones an absent saved checkout before dispatch', async () => {
      const adapter = createSelfFilterAdapter();
      const path = unclonedPath();
      mockFindCodebaseByRepoUrl.mockResolvedValueOnce({
        id: 'saved-project',
        name: 'testuser/testrepo-2',
        default_cwd: path,
        storage_key: null,
        repository_url: 'https://github.com/testuser/testrepo',
      });
      mockGetOrCreateConversation.mockResolvedValueOnce({
        id: 'conv-saved',
        codebase_id: null,
        cwd: null,
        isolation_env_id: null,
      });
      handleMessageSpy.mockClear();
      cloneMissingCheckoutSpy.mockClear();
      cloneMissingCheckoutSpy.mockImplementationOnce(async (_codebases, project) => {
        expect(handleMessageSpy).not.toHaveBeenCalled();
        return project;
      });

      await adapter.handleWebhook(JSON.parse(createCommentPayload('@archon help', 'user123')));
      expect(cloneMissingCheckoutSpy).toHaveBeenCalledTimes(1);
      expect(cloneMissingCheckoutSpy.mock.calls[0]?.slice(1, 3)).toEqual([
        expect.objectContaining({ id: 'saved-project', default_cwd: path }),
        'https://github.com/testuser/testrepo.git',
      ]);
      expect(handleMessageSpy).toHaveBeenCalledTimes(1);
    });

    describe('whose repository cannot be prepared', () => {
      const GIT_TOKEN = 'ghp_prepare_failure_token';
      const savedToken = process.env.GH_TOKEN;
      let checkout: string;

      beforeEach(() => {
        process.env.GH_TOKEN = GIT_TOKEN;
        mockLogger.error.mockClear();
        handleMessageSpy.mockClear();
        checkout = unclonedPath();
        mockCreateCodebase.mockResolvedValueOnce({
          id: 'new-project',
          name: 'testuser/testrepo',
          default_cwd: checkout,
          storage_key: null,
        });
      });

      afterEach(async () => {
        mockCreateCodebase.mockReset();
        mockCreateCodebase.mockImplementation(newCodebase);
        if (savedToken === undefined) delete process.env.GH_TOKEN;
        else process.env.GH_TOKEN = savedToken;
        await removeTempTree(checkout);
      });

      /** Delivers a mention and returns the comments it was answered with. */
      async function mention(adapter = createSelfFilterAdapter()): Promise<string[]> {
        const { createComment } = installOctokitStubs(adapter);
        await adapter.handleWebhook(JSON.parse(createCommentPayload('@archon help', 'user123')));
        expect(handleMessageSpy).not.toHaveBeenCalled();
        return createComment.mock.calls.map(([{ body }]) => body);
      }

      function expectLogged(error: unknown): void {
        expect(mockLogger.error.mock.calls).toContainEqual([
          expect.objectContaining({ err: error, repoPath: checkout }),
          'github.repository_prepare_failed',
        ] as never);
      }

      test('is answered with the token advice when the clone is denied', async () => {
        const denied = new managedCheckout.RepositoryCloneError(`denied at ${checkout}`, {
          code: 'permission_denied',
          path: 'https://github.com/testuser/testrepo.git',
        });
        cloneMissingCheckoutSpy.mockRejectedValueOnce(denied);
        const posted = await mention();
        expect(posted).toHaveLength(1);
        expect(posted[0]).toContain(
          'Authentication failed for testuser/testrepo. Check GH_TOKEN permissions. The server log has the details.'
        );
        expect(posted[0]).not.toContain(GIT_TOKEN);
        expect(posted[0]).not.toContain(checkout);
        expectLogged(expect.objectContaining({ cause: denied }));
      });

      test.each([
        {
          publicReason: 'git timed out',
          shown: 'Failed to sync testuser/testrepo: git timed out.',
        },
        { publicReason: undefined, shown: 'Failed to sync testuser/testrepo.' },
      ])('is answered with "$shown" when the first sync fails', async ({ publicReason, shown }) => {
        await mkdir(join(checkout, '.git'), { recursive: true });
        const message = `Fetch failed: git -C ${checkout} fetch origin`;
        mockSyncRepository.mockResolvedValueOnce({
          ok: false,
          error: { code: 'unknown', message, publicReason },
        });
        const posted = await mention();
        expect(posted).toHaveLength(1);
        expect(posted[0]).toContain(`${shown} The server log has the details.`);
        expect(posted[0]).not.toContain(checkout);
        expect(posted[0]).not.toContain('/reset');
        expectLogged(
          expect.objectContaining({ message: `Failed to sync testuser/testrepo: ${message}` })
        );
      });

      test('is answered with the public text of a refusal before the clone', async () => {
        // The real refusal: the saved path is not a managed source/.
        cloneMissingCheckoutSpy.mockRestore();
        try {
          const posted = await mention();
          expect(posted).toHaveLength(1);
          expect(posted[0]).toContain(
            "This project's checkout is missing, and Archon does not manage it, so it was not cloned again."
          );
          expect(posted[0]).not.toContain(checkout);
          expectLogged(
            expect.objectContaining({ message: expect.stringContaining(checkout) as string })
          );
        } finally {
          cloneMissingCheckoutSpy = stubCloneMissingCheckout();
        }
      });

      test('is answered with a plain line when the error says nothing public', async () => {
        const error = new Error(`EACCES: permission denied, open '${checkout}'`);
        cloneMissingCheckoutSpy.mockRejectedValueOnce(error);
        const posted = await mention();
        expect(posted).toHaveLength(1);
        expect(posted[0]).toContain(
          'Archon could not prepare this repository. The server log has the details.'
        );
        expect(posted[0]).not.toContain(checkout);
        expectLogged(error);
      });

      test('is not answered for a sender outside the allowlist', async () => {
        process.env.GITHUB_ALLOWED_USERS = 'someone-else';
        cloneMissingCheckoutSpy.mockClear();
        try {
          expect(await mention()).toEqual([]);
          expect(cloneMissingCheckoutSpy).not.toHaveBeenCalled();
        } finally {
          delete process.env.GITHUB_ALLOWED_USERS;
        }
      });
    });

    test('allocated checkout path reaches preparation and conversation storage', async () => {
      const adapter = createSelfFilterAdapter();
      const path = '/tmp/test-workspaces/testuser/testrepo-2/source';
      mockCreateCodebase.mockResolvedValueOnce({
        id: 'allocated',
        name: 'testuser/testrepo-2',
        default_cwd: path,
        storage_key: null,
      });
      const prepare = spyOn(readiness, 'ensureRepoReady').mockResolvedValue(undefined);
      try {
        await adapter.handleWebhook(JSON.parse(createCommentPayload('@archon help', 'user123')));
        expect(prepare).toHaveBeenCalledWith(
          'https://github.com',
          { kind: 'pat', token: 'fake-token-for-testing' },
          'testuser',
          'testrepo',
          'main',
          expect.objectContaining({ name: 'testuser/testrepo-2', default_cwd: path }),
          true
        );
        expect(mockUpdateConversation).toHaveBeenCalledWith('conv-test', {
          codebase_id: 'allocated',
          cwd: path,
        });
      } finally {
        prepare.mockRestore();
      }
    });

    test('attribution falls back to sender.login when comment.user is absent', async () => {
      const adapter = createSelfFilterAdapter();
      const payload = createCommentPayload('@archon help', undefined); // no comment.user
      // sender.login defaults to 'user123' in createCommentPayload when commentAuthor is undefined.

      await adapter.handleWebhook(JSON.parse(payload));

      // Identity resolution must run, and must have used sender.login.
      const calls = mockFindOrCreateUserByPlatformIdentity.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      expect(calls[0]).toEqual(['github', 'user123', 'user123']);
    });

    test('attribution prefers comment.user.login over sender.login when both present', async () => {
      const adapter = createSelfFilterAdapter();
      // Simulate a PR-review-comment shape: sender (e.g. PR author who triggered the
      // event flow) differs from the comment author (the reviewer).
      const payload = JSON.stringify({
        action: 'created',
        issue: {
          number: 42,
          title: 'Test Issue',
          body: 'x',
          user: { login: 'pr-author' },
          labels: [],
          state: 'open',
        },
        comment: { body: '@archon look at this', user: { login: 'reviewer-alice' } },
        repository: {
          owner: { login: 'testuser' },
          name: 'testrepo',
          full_name: 'testuser/testrepo',
          html_url: 'https://github.com/testuser/testrepo',
          default_branch: 'main',
        },
        sender: { login: 'pr-author' },
      });

      await adapter.handleWebhook(JSON.parse(payload));

      const calls = mockFindOrCreateUserByPlatformIdentity.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      // Reviewer (comment author) gets the row, not the PR author (sender).
      expect(calls[0]).toEqual(['github', 'reviewer-alice', 'reviewer-alice']);
    });

    test('should ignore comments from the bot itself', async () => {
      const adapter = createSelfFilterAdapter();
      const payload = createCommentPayload('@archon fix this', 'archon');

      await adapter.handleWebhook(JSON.parse(payload));

      // Bot's own comments should be silently dropped - no lock acquired, no processing
      expect(mockAcquireLock).not.toHaveBeenCalled();
    });

    test('should handle case-insensitive username matching', async () => {
      const adapter = createSelfFilterAdapter('Archon'); // Mixed case config
      const payload = createCommentPayload('@archon test', 'archon'); // Lowercase author

      await adapter.handleWebhook(JSON.parse(payload));

      // Bot's own comments should be silently dropped regardless of case
      expect(mockAcquireLock).not.toHaveBeenCalled();
    });

    test.each(['please help', '/workflow run @alice'])(
      'dispatches %s without logging command content',
      async message => {
        const adapter = createSelfFilterAdapter();
        const payload = createCommentPayload(`@archon ${message}`, 'user123');
        const levels = [mockLogger.debug, mockLogger.info, mockLogger.warn, mockLogger.error];
        for (const level of levels) level.mockClear();

        // handleWebhook progresses past self-filtering into DB/Octokit operations
        await adapter.handleWebhook(JSON.parse(payload));

        // Real user comments proceed to conversation creation (not self-filtered)
        expect(mockGetOrCreateConversation).toHaveBeenCalled();
        expect(JSON.stringify(levels.map(level => level.mock.calls))).not.toContain(message);
      }
    );

    test('should ignore comments containing bot marker (works with user PAT)', async () => {
      const adapter = createSelfFilterAdapter();
      // Comment has the marker but author is a real user (using PAT)
      const payload = createCommentPayload(
        '@archon fix this\n\n<!-- archon-bot-response -->',
        'Wirasm'
      );

      await adapter.handleWebhook(JSON.parse(payload));

      // Marked comments should be silently dropped
      expect(mockAcquireLock).not.toHaveBeenCalled();
    });

    test('should process comments without bot marker from same user', async () => {
      const adapter = createSelfFilterAdapter();
      // Comment from same user but WITHOUT marker - should be processed
      const payload = createCommentPayload('@archon fix this', 'Wirasm');

      // handleWebhook progresses past self-filtering into DB/Octokit operations
      await adapter.handleWebhook(JSON.parse(payload));

      // Comment without marker proceeds to conversation creation (not self-filtered)
      expect(mockGetOrCreateConversation).toHaveBeenCalled();
    });
  });

  describe('webhook delivery dedup', () => {
    let originalAllowedUsers: string | undefined;

    /**
     * Adapter whose private Octokit client is replaced with local stubs so
     * handleWebhook() runs its full downstream path without live API calls.
     */
    function createDedupAdapter(): { adapter: GitHubAdapter; octokit: OctokitStubs } {
      const adapter = new GitHubAdapter(
        { kind: 'pat', token: 'fake-token-for-testing' },
        'fake-webhook-secret',
        mockLockManager,
        unusedOperatorDeps,
        'archon'
      );
      return { adapter, octokit: installOctokitStubs(adapter) };
    }

    function createIdentifiedCommentPayload(
      commentBody: string,
      commentId: number | undefined,
      updatedAt: string | undefined
    ): string {
      const comment: {
        id?: number;
        body: string;
        user: { login: string };
        updated_at?: string;
      } = { body: commentBody, user: { login: 'user123' } };
      if (commentId !== undefined) comment.id = commentId;
      if (updatedAt !== undefined) comment.updated_at = updatedAt;
      return JSON.stringify({
        action: 'created',
        issue: {
          number: 42,
          title: 'Test Issue',
          body: 'Description',
          user: { login: 'user123' },
          labels: [],
          state: 'open',
        },
        comment,
        repository: {
          owner: { login: 'testuser' },
          name: 'testrepo',
          full_name: 'testuser/testrepo',
          html_url: 'https://github.com/testuser/testrepo',
          default_branch: 'main',
        },
        sender: { login: 'user123' },
      });
    }

    async function deliver(
      adapter: GitHubAdapter,
      payload: string,
      deliveryId?: string
    ): Promise<void> {
      await adapter.handleWebhook(JSON.parse(payload), deliveryId);
    }

    beforeEach(() => {
      originalAllowedUsers = process.env.GITHUB_ALLOWED_USERS;
      delete process.env.GITHUB_ALLOWED_USERS;
      mockAcquireLock.mockClear();
      mockGetOrCreateConversation.mockClear();
      mockLogger.info.mockClear();
      handleMessageSpy.mockClear();
    });

    afterEach(() => {
      if (originalAllowedUsers !== undefined) {
        process.env.GITHUB_ALLOWED_USERS = originalAllowedUsers;
      }
    });

    test('drops a repeat delivery of the same comment (same GUID)', async () => {
      const { adapter } = createDedupAdapter();
      const payload = createIdentifiedCommentPayload('@archon help', 1001, '2026-06-12T21:00:00Z');

      await deliver(adapter, payload, 'guid-1');
      await deliver(adapter, payload, 'guid-1');

      expect(mockGetOrCreateConversation).toHaveBeenCalledTimes(1);
      expect(handleMessageSpy).toHaveBeenCalledTimes(1);
    });

    test('drops a dual-subscription duplicate (same comment, different GUIDs)', async () => {
      const { adapter } = createDedupAdapter();
      const payload = createIdentifiedCommentPayload('@archon help', 1001, '2026-06-12T21:00:00Z');

      // Repo webhook and App webhook deliver the same comment under different
      // delivery GUIDs, so GUID-only dedup would miss this duplicate.
      await deliver(adapter, payload, 'guid-repo-hook');
      await deliver(adapter, payload, 'guid-app-hook');

      expect(mockGetOrCreateConversation).toHaveBeenCalledTimes(1);
    });

    test('redelivery within TTL is dropped even when the first attempt failed (claim-at-ingest tradeoff)', async () => {
      const { adapter, octokit } = createDedupAdapter();
      const payload = createIdentifiedCommentPayload('@archon help', 1001, '2026-06-12T21:00:00Z');
      // First attempt fails transiently AFTER the dedup key is claimed.
      octokit.reposGet.mockRejectedValueOnce(new Error('transient GitHub outage'));

      await deliver(adapter, payload, 'guid-1');
      expect(handleMessageSpy).not.toHaveBeenCalled();

      // Pins current behavior: the key is claimed before downstream work, so a
      // redelivery of the failed attempt within the TTL is dropped (accepted
      // fire-and-forget tradeoff). Moving the claim later must flip this
      // assertion deliberately.
      await deliver(adapter, payload, 'guid-1-redelivery');

      expect(handleMessageSpy).not.toHaveBeenCalled();
      expect(octokit.reposGet).toHaveBeenCalledTimes(1);
      expect(mockGetOrCreateConversation).not.toHaveBeenCalled();
    });

    test('processes an edited comment again (new updated_at)', async () => {
      const { adapter } = createDedupAdapter();
      const original = createIdentifiedCommentPayload('@archon help', 1001, '2026-06-12T21:00:00Z');
      const edited = createIdentifiedCommentPayload(
        '@archon help please',
        1001,
        '2026-06-12T21:05:00Z'
      );

      await deliver(adapter, original, 'guid-1');
      await deliver(adapter, edited, 'guid-2');

      expect(mockGetOrCreateConversation).toHaveBeenCalledTimes(2);
    });

    test('processes distinct comments independently', async () => {
      const { adapter } = createDedupAdapter();
      const first = createIdentifiedCommentPayload('@archon help', 1001, '2026-06-12T21:00:00Z');
      const second = createIdentifiedCommentPayload('@archon also', 1002, '2026-06-12T21:00:30Z');

      await deliver(adapter, first, 'guid-1');
      await deliver(adapter, second, 'guid-2');

      expect(mockGetOrCreateConversation).toHaveBeenCalledTimes(2);
    });

    test('requires both id and updated_at for the comment key (id alone uses GUID fallback)', async () => {
      const { adapter } = createDedupAdapter();
      // id present but updated_at missing — keying on id alone would dedup a
      // later edit against the original, so this must use the GUID fallback.
      const payload = createIdentifiedCommentPayload('@archon help', 1001, undefined);

      await deliver(adapter, payload, 'guid-1');
      await deliver(adapter, payload, 'guid-1');
      await deliver(adapter, payload, 'guid-2');

      expect(mockGetOrCreateConversation).toHaveBeenCalledTimes(2);
    });

    test('falls back to delivery GUID when payload lacks comment id', async () => {
      const { adapter } = createDedupAdapter();
      const payload = createIdentifiedCommentPayload('@archon help', undefined, undefined);

      await deliver(adapter, payload, 'guid-1');
      await deliver(adapter, payload, 'guid-1');

      expect(mockGetOrCreateConversation).toHaveBeenCalledTimes(1);
    });

    test('fails open when neither comment id nor delivery GUID is available', async () => {
      const { adapter } = createDedupAdapter();
      const payload = createIdentifiedCommentPayload('@archon help', undefined, undefined);

      await deliver(adapter, payload, undefined);
      await deliver(adapter, payload, undefined);

      expect(mockGetOrCreateConversation).toHaveBeenCalledTimes(2);
    });
  });

  describe('PR comment start', () => {
    // No GitHub call in the PR webhook path may use the server's ambient `gh`
    // login. A recording `gh` first on PATH catches a spawn; this file's
    // child_process and @archon/git mocks catch an exec.
    let ghBin = '';
    let ghMarker = '';
    let originalPath: string | undefined;
    beforeAll(async () => {
      ghBin = await mkdtemp(join(tmpdir(), 'archon-no-gh-'));
      ghMarker = join(ghBin, 'gh-was-run');
      await writeFile(join(ghBin, 'gh'), `#!/bin/sh\ntouch "${ghMarker}"\nexit 1\n`, {
        mode: 0o755,
      });
      await writeFile(
        join(ghBin, 'gh.cmd'),
        `@echo off\r\ntype nul > "${ghMarker}"\r\nexit /b 1\r\n`
      );
      originalPath = process.env.PATH;
      process.env.PATH = `${ghBin}${delimiter}${originalPath ?? ''}`;
    });
    afterAll(async () => {
      process.env.PATH = originalPath;
      await removeTempTree(ghBin);
    });

    function createPullRequestCommentPayload(): string {
      const event = {
        action: 'created',
        issue: {
          number: 42,
          title: 'Test PR',
          body: 'Description',
          user: { login: 'user123' },
          labels: [],
          state: 'open',
          pull_request: { url: 'https://api.github.com/repos/testuser/testrepo/pulls/42' },
        },
        comment: { body: '@archon review this', user: { login: 'user123' } },
        repository: {
          owner: { login: 'testuser' },
          name: 'testrepo',
          full_name: 'testuser/testrepo',
          html_url: 'https://github.com/testuser/testrepo',
          default_branch: 'main',
        },
        sender: { login: 'user123' },
      } satisfies WebhookEvent;

      return JSON.stringify(event);
    }

    test("a PR comment's runs start on the pull request's head", async () => {
      handleMessageSpy.mockClear();
      installOctokitStubs(adapter);
      rmSync(ghMarker, { force: true });
      mockExecFile.mockClear();
      mockExecFileAsync.mockClear();
      await adapter.handleWebhook(JSON.parse(createPullRequestCommentPayload()));

      expect(existsSync(ghMarker)).toBe(false);
      expect(mockExecFile.mock.calls.map(([cmd]) => cmd)).not.toContain('gh');
      expect(mockExecFileAsync.mock.calls.map(([cmd]) => cmd)).not.toContain('gh');
      expect(handleMessageSpy).toHaveBeenCalledWith(
        expect.anything(),
        'testuser/testrepo#42',
        expect.anything(),
        expect.objectContaining({
          pullRequest: { repo: { host: 'github.com', path: 'testuser/testrepo' }, number: 42 },
        })
      );
    });
  });

  // ---------------------------------------------------------------------------
  // App mode (GitHub App auth) — multi-installation routing, payload short-
  // circuit, refresh-on-401, self-filter against <slug>[bot], clone path.
  // ---------------------------------------------------------------------------
  describe('App mode', () => {
    /**
     * Build a mock IGitHubAppAuthProvider. Like the real provider, it resolves an
     * installation per repository: each `(owner, repo) → installationId` pair is
     * encoded by hashing both, so distinct repositories get distinct clients.
     */
    function makeMockProvider(opts: { slug?: string } = {}): {
      provider: ReturnType<typeof buildProvider>;
      getOctokit: ReturnType<typeof mock>;
      getToken: ReturnType<typeof mock>;
      prime: ReturnType<typeof mock>;
      invalidate: ReturnType<typeof mock>;
      invalidateRepo: ReturnType<typeof mock>;
      resolveId: ReturnType<typeof mock>;
      installationIdFor: (owner: string, repo: string) => number;
    } {
      const installationIdFor = (owner: string, repo: string): number =>
        [...`${owner}/${repo}`.toLowerCase()].reduce(
          (hash, char) => (hash * 31 + char.charCodeAt(0)) % 1_000_003,
          7
        );

      type AppOctokit = {
        __installationId: number;
        rest: {
          issues: {
            createComment: Mock<CreateComment>;
            listComments: Mock<ListComments>;
          };
          repos: { get: OctokitStubs['reposGet'] };
        };
      };

      const octokitInstances = new Map<number, AppOctokit>();
      const lookups = new Map<string, number>();

      const getToken = mock(async (owner: string, _repo: string) => {
        return `ghs_${owner}_token`;
      });
      const resolveId = mock(async (owner: string, repo: string) => {
        const key = `${owner}/${repo}`.toLowerCase();
        if (!lookups.has(key)) lookups.set(key, installationIdFor(owner, repo));
        return lookups.get(key)!;
      });
      const prime = mock((owner: string, repo: string, installationId: number) => {
        lookups.set(`${owner}/${repo}`.toLowerCase(), installationId);
      });
      const invalidate = mock((_id: number) => undefined);

      // Each per-installation Octokit mock starts with createComment/repos/pulls
      // mocked. Test bodies can call `.mockResolvedValueOnce(...)` /
      // `.mockRejectedValueOnce(...)` on those fields as needed.
      function octokitFor(installationId: number): AppOctokit {
        let oct = octokitInstances.get(installationId);
        if (!oct) {
          const reposGet: OctokitStubs['reposGet'] = mock(async () => ({
            data: { default_branch: 'main' },
          }));
          oct = {
            __installationId: installationId,
            rest: {
              issues: {
                createComment: makeCreateCommentMock(),
                listComments: makeListCommentsMock(),
              },
              repos: {
                get: reposGet,
              },
            },
          };
          octokitInstances.set(installationId, oct);
        }
        return oct;
      }

      const getOctokit = mock(async (owner: string, repo: string) => {
        const id = await resolveId(owner, repo);
        return octokitFor(id);
      });

      const invalidateRepo = mock((_owner: string, _repo: string) => undefined);

      function buildProvider() {
        return {
          slug: opts.slug ?? 'archon-test',
          getInstallationToken: getToken,
          getProjectToken: mock(async () => 'ghs_project'),
          getOctokitForInstallation: getOctokit,
          resolveInstallationId: resolveId,
          primeInstallationLookup: prime,
          invalidateToken: invalidate,
          invalidateRepo,
        };
      }

      return {
        provider: buildProvider(),
        getOctokit,
        getToken,
        prime,
        invalidate,
        invalidateRepo,
        resolveId,
        installationIdFor,
      };
    }

    function createAppModeAdapter(
      opts: { slug?: string; getUserToken?: () => Promise<string> } = {}
    ): {
      adapter: GitHubAdapter;
      provider: ReturnType<typeof makeMockProvider>;
    } {
      const provider = makeMockProvider(opts);
      const adapter = new GitHubAdapter(
        { kind: 'app', provider: provider.provider },
        'fake-webhook-secret',
        mockLockManager,
        unusedOperatorDeps,
        'archon',
        { getUserToken: opts.getUserToken, retryDelayMs: () => 0 }
      );
      return { adapter, provider };
    }

    beforeEach(() => {
      mockExecFileAsync.mockClear();
      mockGetOrCreateConversation.mockClear();
      mockFindCodebaseByRepoUrl.mockClear();
      mockCreateCodebase.mockClear();
      mockFindOrCreateUserByPlatformIdentity.mockClear();
    });

    test('a denied clone is answered with the App permission it needs', async () => {
      const { adapter, provider } = createAppModeAdapter();
      const checkout = unclonedPath();
      mockCreateCodebase.mockResolvedValueOnce({
        id: 'new-project',
        name: 'acme/api',
        default_cwd: checkout,
        storage_key: null,
      });
      cloneMissingCheckoutSpy.mockRejectedValueOnce(
        new managedCheckout.RepositoryCloneError('denied', { code: 'permission_denied', path: '' })
      );
      await adapter.handleWebhook({
        action: 'created',
        issue: {
          number: 1,
          title: 't',
          body: '',
          user: { login: 'someone' },
          labels: [],
          state: 'open',
        },
        comment: { body: '@archon help', user: { login: 'someone' } },
        repository: {
          owner: { login: 'acme' },
          name: 'api',
          full_name: 'acme/api',
          html_url: 'https://github.com/acme/api',
          default_branch: 'main',
        },
        sender: { login: 'someone' },
      } satisfies WebhookEvent);
      const { createComment } = (await provider.getOctokit('acme', 'api')).rest.issues;
      expect(createComment).toHaveBeenCalledTimes(1);
      const body = createComment.mock.calls[0]?.[0].body;
      expect(body).toContain('Contents:Read permission. The server log has the details.');
      expect(body).not.toContain('ghs_');
      expect(body).not.toContain(checkout);
    });

    test('a reply is authored as the comment it answers, and as the bot without a known author', async () => {
      const { adapter, provider } = createAppModeAdapter({
        getUserToken: async () => 'user-token',
      });
      const { createComment } = (await provider.getOctokit('alpha', 'repo')).rest.issues;
      const postedAsUser = spyOn(globalThis, 'fetch').mockImplementation((async () =>
        Response.json({ id: 1 }, { status: 201 })) as unknown as typeof fetch);
      const comment = (login?: string) => {
        const user = login === undefined ? undefined : { login };
        const payload = {
          action: 'created',
          issue: {
            number: 1,
            title: 't',
            body: '',
            user: { login: 'a' },
            labels: [],
            state: 'open',
          },
          comment: { body: '@archon help', user },
          repository: {
            owner: { login: 'alpha' },
            name: 'repo',
            full_name: 'alpha/repo',
            html_url: 'https://github.com/alpha/repo',
            default_branch: 'main',
          },
          sender: user,
        };
        return adapter.handleWebhook(payload);
      };
      // The turn replies while it handles the comment, as the orchestrator does.
      handleMessageSpy.mockImplementation(async (platform, conversationId) => {
        await platform.sendMessage(conversationId, 'reply');
        return 'answered';
      });
      try {
        await comment('known');
        expect(postedAsUser).toHaveBeenCalledTimes(1);
        expect(createComment).not.toHaveBeenCalled();

        mockFindOrCreateUserByPlatformIdentity.mockRejectedValueOnce(new Error('db down'));
        await comment('unknown');
        expect(createComment).toHaveBeenCalledTimes(1);

        await comment();
        expect(createComment).toHaveBeenCalledTimes(2);
        // A post outside any comment's handling comes from the installation.
        await adapter.sendMessage('alpha/repo#1', 'notice');
        expect(createComment).toHaveBeenCalledTimes(3);
        expect(postedAsUser).toHaveBeenCalledTimes(1);
      } finally {
        handleMessageSpy.mockImplementation(async () => 'answered');
        postedAsUser.mockRestore();
      }
    });

    test('multi-install routing — different (owner, repo) get different installations', async () => {
      const { adapter, provider } = createAppModeAdapter();
      await adapter.sendMessage('alpha/repo#1', 'one');
      await adapter.sendMessage('beta/repo#2', 'two');

      const idAlpha = await provider.resolveId('alpha', 'repo');
      const idBeta = await provider.resolveId('beta', 'repo');
      expect(idAlpha).not.toBe(idBeta);
      expect(provider.getOctokit).toHaveBeenCalledWith('alpha', 'repo');
      expect(provider.getOctokit).toHaveBeenCalledWith('beta', 'repo');
    });

    test('a 401 evicts the repository’s installation and retries once, not forever', async () => {
      const { adapter, provider } = createAppModeAdapter();
      const octokit = await provider.getOctokit('owner', 'repo');
      const unauthorized = () => Object.assign(new Error('Unauthorized'), { status: 401 });
      octokit.rest.issues.createComment
        .mockRejectedValueOnce(unauthorized())
        .mockRejectedValueOnce(unauthorized());

      await adapter.sendMessage('owner/repo#1', 'msg').catch(() => undefined);

      // Evicting by repository clears the cached installation id too; evicting by
      // token id alone left a stale id in the lookup cache.
      expect(provider.invalidateRepo).toHaveBeenCalledTimes(1);
      expect(provider.invalidateRepo).toHaveBeenCalledWith('owner', 'repo');
      expect(provider.invalidate).not.toHaveBeenCalled();
    });

    test('self-filter ignores comments authored by "<slug>[bot]"', async () => {
      const { adapter } = createAppModeAdapter({ slug: 'archon-bot' });
      const payload = JSON.stringify({
        action: 'created',
        issue: {
          number: 1,
          title: 't',
          body: '',
          user: { login: 'someone' },
          labels: [],
          state: 'open',
        },
        comment: {
          body: '@archon ping', // would normally trigger; bot login filter must reject first
          user: { login: 'archon-bot[bot]' },
        },
        repository: {
          owner: { login: 'o' },
          name: 'r',
          full_name: 'o/r',
          html_url: 'https://github.com/o/r',
          default_branch: 'main',
        },
        sender: { login: 'archon-bot[bot]' },
      });
      await adapter.handleWebhook(JSON.parse(payload));
      // Filter triggered: no user creation, no codebase lookup downstream.
      expect(mockFindOrCreateUserByPlatformIdentity).not.toHaveBeenCalled();
      expect(mockFindCodebaseByRepoUrl).not.toHaveBeenCalled();
    });
  });
});
