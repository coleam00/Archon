// @archon-test-isolated
/** Covers project-commands.ts through `handleMessage`; shared mocks live in `../test/orchestrator-agent-harness`. */
import { unusedOperatorDeps } from '../test/operator-deps';
import { ActiveContainerEnvironmentsError } from '../db/codebase-delete-error';
import { mock, describe, test, expect, beforeEach, spyOn } from 'bun:test';
import { mkdir, mkdtemp } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { quoteCommandArg } from '../utils/command-args';
import {
  DEFAULT_PROVIDER_CAPS,
  mockLaunchRun,
  mockGetCodebase,
  mockSendQuery,
  mockRegisterFolder,
  resetDispatchMocks,
  MockCodebaseNotFoundError,
  MockSessionNotFoundError,
  canonicalPath,
  makeConversation,
  makeNamedCodebase,
  makePlatform,
  makeSession,
  mockCreateCodebase,
  mockDeactivateSession,
  mockDeleteCodebase,
  mockLogger,
  mockDetachConversationProject,
  mockGetActiveSession,
  mockGetConversationByPlatformId,
  mockGetOrCreateConversation,
  mockListCodebases,
  mockRegisterRepository,
  mockRepairCodebaseRegistration,
  mockUpdateCodebase,
  mockSelectConversationProject,
  mockUpdateConversation,
  operator,
} from '../test/orchestrator-agent-harness';
import { handleRegisterProject, handleRemoveProject } from './project-commands';
import { handleMessage } from './orchestrator-agent';
import { buildOrchestratorSystemAppend } from './prompt-builder';
import * as isolationEnvUsers from '../db/isolation-env-users';
import * as userDb from '../db/users';
import type { UserRole } from '../schemas/user';
import type { RunActor } from '../operations/run-authorization';

// Project deletion reads the project's live runs; these projects have none.
spyOn(isolationEnvUsers, 'readLiveProjectRuns').mockResolvedValue([]);

const trackTempRoot = trackTempRoots();

// ─── handleMessage — /setproject dispatch ─────────────────────────────────────

describe('handleMessage — /setproject dispatch', () => {
  beforeEach(() => {
    mockGetOrCreateConversation.mockReset();
    mockListCodebases.mockReset();
    mockUpdateConversation.mockReset();
    mockSelectConversationProject.mockClear();
    mockGetActiveSession.mockReset();
    mockDeactivateSession.mockReset();

    mockUpdateConversation.mockImplementation(() => Promise.resolve());
    mockListCodebases.mockImplementation(() => Promise.resolve([]));
    mockGetActiveSession.mockImplementation(() => Promise.resolve(null));
    mockDeactivateSession.mockImplementation(() => Promise.resolve());
    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(makeConversation({ codebase_id: null }))
    );
  });

  for (const name of ['none', 'clear', '-']) {
    test(`selects a project literally named ${name}`, async () => {
      mockListCodebases.mockResolvedValue([makeNamedCodebase(name)]);
      await handleMessage(makePlatform(), 'conv-1', `/setproject ${name}`, {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });
      expect(mockSelectConversationProject).toHaveBeenCalledWith(
        expect.any(String),
        `id-${name}`,
        'clear'
      );
    });
  }

  test.each([
    ['its exact name', 'my-app', 'my-app'],
    ['its id', 'my-app', 'id-my-app'],
  ])('binds the conversation by %s and clears its worktree', async (_m, name, arg) => {
    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(
        makeConversation({
          id: 'db-conv-1',
          platform_conversation_id: 'conv-1',
          codebase_id: null,
          cwd: '/old/worktree',
          isolation_env_id: 'env-old',
        })
      )
    );
    mockListCodebases.mockImplementation(() => Promise.resolve([makeNamedCodebase(name)]));

    await handleMessage(makePlatform(), 'conv-1', `/setproject ${arg}`, {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSelectConversationProject).toHaveBeenCalledWith('db-conv-1', `id-${name}`, 'clear');
  });

  test('writes to the DB conversation id, not the platform conversation id', async () => {
    // Regression: on Telegram/GitHub the platform conversation id (chat id,
    // owner/repo#n) differs from the conversations-table primary key. /setproject
    // must update by the DB id, otherwise the UPDATE matches 0 rows and throws
    // "Conversation not found: <platform-id>".
    const cb = makeNamedCodebase('my-app');
    mockListCodebases.mockImplementation(() => Promise.resolve([cb]));
    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(
        makeConversation({
          id: 'db-hex-id',
          platform_type: 'telegram',
          platform_conversation_id: '40865006',
          codebase_id: null,
        })
      )
    );

    const platform = makePlatform();
    await handleMessage(platform, '40865006', '/setproject my-app', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSelectConversationProject).toHaveBeenCalledWith('db-hex-id', 'id-my-app', 'clear');
    // The reply still goes to the platform conversation id.
    expect(platform.sendMessage).toHaveBeenCalledWith(
      '40865006',
      expect.stringContaining('my-app')
    );
  });

  test('treats SessionNotFoundError during deactivation as benign (TOCTOU race)', async () => {
    const cb = makeNamedCodebase('my-app');
    mockListCodebases.mockImplementation(() => Promise.resolve([cb]));
    mockGetActiveSession.mockImplementation(() =>
      Promise.resolve(makeSession({ id: 'session-gone', conversation_id: 'conv-1' }))
    );
    mockDeactivateSession.mockImplementation(() =>
      Promise.reject(new MockSessionNotFoundError('session-gone'))
    );

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/setproject my-app', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    // The race is benign: the command still completes and reports success.
    const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls
      .map(c => String(c[1]))
      .join('\n');
    expect(sent).toContain('Project set to');
  });

  test('aborts BEFORE rebinding the conversation when the session lookup fails', async () => {
    // Ordering regression guard: session deactivation runs before
    // db.updateConversation, so a failure here must leave the conversation
    // untouched (no rebound project with the old session still active).
    const cb = makeNamedCodebase('my-app');
    mockListCodebases.mockImplementation(() => Promise.resolve([cb]));
    mockGetActiveSession.mockImplementation(() => Promise.reject(new Error('db hiccup')));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/setproject my-app', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockUpdateConversation).not.toHaveBeenCalled();
    expect(mockSelectConversationProject).not.toHaveBeenCalled();
    const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls
      .map(c => String(c[1]))
      .join('\n');
    expect(sent).not.toContain('Project set to');
  });

  test('rethrows non-SessionNotFoundError deactivation failures without rebinding', async () => {
    const cb = makeNamedCodebase('my-app');
    mockListCodebases.mockImplementation(() => Promise.resolve([cb]));
    mockGetActiveSession.mockImplementation(() =>
      Promise.resolve(makeSession({ id: 'session-123', conversation_id: 'conv-1' }))
    );
    mockDeactivateSession.mockImplementation(() => Promise.reject(new Error('db exploded')));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/setproject my-app', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    // Deactivation runs before the rebind, so the conversation stays untouched.
    expect(mockUpdateConversation).not.toHaveBeenCalled();
    expect(mockSelectConversationProject).not.toHaveBeenCalled();
    // The failure surfaces: no success message, but SOME error reply went out
    // (a silently-swallowed error would send nothing at all).
    const sentMsgs = (platform.sendMessage as ReturnType<typeof mock>).mock.calls.map(c =>
      String(c[1])
    );
    expect(sentMsgs.join('\n')).not.toContain('Project set to');
    expect(sentMsgs.length).toBeGreaterThan(0);
  });

  test('notes the detached worktree in the reply when an isolation env was cleared', async () => {
    const cb = makeNamedCodebase('my-app');
    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(
        makeConversation({
          id: 'db-conv-wt',
          platform_conversation_id: 'conv-1',
          codebase_id: 'old-cb',
          cwd: '/old/worktree',
          isolation_env_id: 'env-old',
        })
      )
    );
    mockListCodebases.mockImplementation(() => Promise.resolve([cb]));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/setproject my-app', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls
      .map(c => String(c[1]))
      .join('\n');
    expect(sent).toContain('Project set to');
    expect(sent).toContain('previous worktree was detached');
  });

  test('returns not-found message listing available projects', async () => {
    mockListCodebases.mockImplementation(() =>
      Promise.resolve([makeNamedCodebase('project-a'), makeNamedCodebase('project-b')])
    );

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/setproject nonexistent', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockUpdateConversation).not.toHaveBeenCalled();
    expect(mockSelectConversationProject).not.toHaveBeenCalled();
    const msg = (platform.sendMessage as ReturnType<typeof mock>).mock.calls[0]?.[1] as string;
    expect(msg).toContain('nonexistent');
    expect(msg).toContain('project-a');
    expect(msg).toContain('project-b');
  });

  test('returns not-found with /register-project hint when no codebases registered', async () => {
    mockListCodebases.mockImplementation(() => Promise.resolve([]));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/setproject anything', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockUpdateConversation).not.toHaveBeenCalled();
    expect(mockSelectConversationProject).not.toHaveBeenCalled();
    const msg = (platform.sendMessage as ReturnType<typeof mock>).mock.calls[0]?.[1] as string;
    expect(msg).toContain('/register-project');
  });

  test('returns usage message when no args', async () => {
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/setproject', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockUpdateConversation).not.toHaveBeenCalled();
    expect(mockSelectConversationProject).not.toHaveBeenCalled();
    expect(platform.sendMessage).toHaveBeenCalledWith('conv-1', expect.stringContaining('Usage'));
  });
});

// ─── handleMessage — /update-project dispatch (issue #2085) ───────────────────

describe('handleMessage — /update-project dispatch', () => {
  beforeEach(() => {
    mockGetOrCreateConversation.mockReset();
    mockListCodebases.mockReset();
    mockUpdateCodebase.mockReset();

    mockGetOrCreateConversation.mockImplementation(() => Promise.resolve(makeConversation()));
    mockListCodebases.mockImplementation(() => Promise.resolve([makeNamedCodebase('my-app')]));
    mockUpdateCodebase.mockImplementation(() => Promise.resolve());
    // '/' always exists — the handler's un-mocked existsSync check passes.
  });

  test('reports success with old and new path', async () => {
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/update-project my-app /', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockUpdateCodebase).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'id-my-app', name: 'my-app' }),
      {
        default_cwd: await canonicalPath('/'),
      }
    );
    const msg = (platform.sendMessage as ReturnType<typeof mock>).mock.calls[0]?.[1] as string;
    expect(msg).toContain('updated');
    expect(msg).toContain('/repos/my-app');
  });

  test('row-gone failure (CodebaseNotFoundError) reports removal, not a DB error', async () => {
    mockUpdateCodebase.mockImplementation(() =>
      Promise.reject(new MockCodebaseNotFoundError('id-my-app'))
    );

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/update-project my-app /', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    const msg = (platform.sendMessage as ReturnType<typeof mock>).mock.calls[0]?.[1] as string;
    expect(msg).toContain('removed');
    expect(msg).toContain('/register-project');
    expect(msg).not.toContain('database error');
  });

  test('transient DB failure reports a database error, not removal', async () => {
    mockUpdateCodebase.mockImplementation(() => Promise.reject(new Error('connection refused')));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/update-project my-app /', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    const msg = (platform.sendMessage as ReturnType<typeof mock>).mock.calls[0]?.[1] as string;
    expect(msg).toContain('database error');
    expect(msg).toContain('try again');
    expect(msg).not.toContain('removed');
  });
});

// ─── Project references: id, then exact name; a shared name is refused ────────

describe('handleMessage — project references on /setproject, /update-project, /remove-project', () => {
  const acmeWeb = makeNamedCodebase('acme/web');
  const twin = { ...makeNamedCodebase('acme/web'), id: 'id-twin', default_cwd: '/repos/twin' };

  beforeEach(() => {
    mockGetOrCreateConversation.mockReset();
    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(makeConversation({ codebase_id: null }))
    );
    mockGetActiveSession.mockReset();
    mockGetActiveSession.mockImplementation(() => Promise.resolve(null));
    mockListCodebases.mockReset();
    mockUpdateConversation.mockReset();
    mockUpdateConversation.mockImplementation(() => Promise.resolve());
    mockSelectConversationProject.mockClear();
    mockUpdateCodebase.mockReset();
    mockUpdateCodebase.mockImplementation(() => Promise.resolve());
    mockDeleteCodebase.mockClear();
  });

  async function send(command: string, args: string[]): Promise<string> {
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', `/${command} ${args.join(' ')}`, {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    return (platform.sendMessage as ReturnType<typeof mock>).mock.calls[0]?.[1] as string;
  }

  function nothingChanged(): void {
    expect(mockUpdateConversation).not.toHaveBeenCalled();
    expect(mockSelectConversationProject).not.toHaveBeenCalled();
    expect(mockUpdateCodebase).not.toHaveBeenCalled();
    expect(mockDeleteCodebase).not.toHaveBeenCalled();
  }

  const surfaces: [string, (ref: string) => string[]][] = [
    ['setproject', ref => [ref]],
    ['update-project', ref => [ref, '/']],
    ['remove-project', ref => [ref]],
  ];

  test.each(surfaces)('/%s: a name part is not found', async (command, args) => {
    mockListCodebases.mockResolvedValue([acmeWeb, makeNamedCodebase('web-tools')]);
    expect(await send(command, args('web'))).toContain('"web" not found');
    nothingChanged();
  });

  test.each(surfaces)('/%s: a shared name is refused, listing both ids', async (command, args) => {
    mockListCodebases.mockResolvedValue([acmeWeb, twin]);
    const reply = await send(command, args('acme/web'));
    expect(reply).toContain('id-acme/web');
    expect(reply).toContain('id-twin');
    expect(reply).toContain('<id>');
    nothingChanged();
  });

  test('an id resolves on each command', async () => {
    mockListCodebases.mockResolvedValue([acmeWeb, twin]);
    await send('setproject', ['id-twin']);
    expect(mockSelectConversationProject).toHaveBeenCalledWith(
      expect.any(String),
      'id-twin',
      'clear'
    );
    expect(await send('update-project', ['id-twin', '/'])).toContain('"acme/web" updated');
    expect(mockUpdateCodebase).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'id-twin' }),
      expect.anything()
    );
    await send('remove-project', ['id-twin']);
    expect(mockDeleteCodebase).toHaveBeenCalledWith('id-twin');
  });
});

describe('handleMessage — /detach-project dispatch', () => {
  beforeEach(() => {
    mockGetConversationByPlatformId.mockReset();
    mockGetConversationByPlatformId.mockResolvedValue(
      makeConversation({ id: 'database-id', codebase_id: 'project-id' })
    );
    mockDetachConversationProject.mockReset();
    mockDetachConversationProject.mockResolvedValue({ status: 'detached', projectName: 'My App' });
    mockGetOrCreateConversation.mockClear();
    mockUpdateConversation.mockClear();
  });

  test('detaches before creation or inheritance', async () => {
    const platformType = 'telegram';
    const platform = {
      ...makePlatform(),
      capabilities: { ...makePlatform().capabilities, canDetachProject: true as const },
      getPlatformType: () => platformType,
    };
    await handleMessage(platform, 'platform-id', '/detach-project "My App"', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
      parentConversationId: 'parent-id',
    });
    expect(mockDetachConversationProject).toHaveBeenCalledWith({
      conversationId: 'database-id',
      projectName: 'My App',
      platformType,
      parentPlatformId: 'parent-id',
    });
    expect(mockGetOrCreateConversation).not.toHaveBeenCalled();
    expect(mockUpdateConversation).not.toHaveBeenCalled();
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'platform-id',
      expect.stringContaining('now neutral')
    );
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'platform-id',
      expect.stringContaining('remains registered')
    );
  });

  test('refuses undeclared eligibility without mutation', async () => {
    const platform = makePlatform();
    await handleMessage(platform, 'platform-id', '/detach-project "My App"', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockGetConversationByPlatformId).not.toHaveBeenCalled();
    expect(mockDetachConversationProject).not.toHaveBeenCalled();
    expect(mockGetOrCreateConversation).not.toHaveBeenCalled();
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'platform-id',
      expect.stringContaining('not supported')
    );
  });

  for (const message of ['/detach-project', '/detach-project "  "', '/detach-project My App']) {
    test(`requires one nonempty name: ${message}`, async () => {
      const platform = makePlatform();
      await handleMessage(platform, 'platform-id', message, {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });
      expect(mockDetachConversationProject).not.toHaveBeenCalled();
      expect(mockGetOrCreateConversation).not.toHaveBeenCalled();
      expect(platform.sendMessage).toHaveBeenCalledWith(
        'platform-id',
        expect.stringContaining('Usage:')
      );
    });
  }

  test('missing conversation refuses without creating it', async () => {
    mockGetConversationByPlatformId.mockResolvedValue(null);
    const platform = {
      ...makePlatform(),
      capabilities: { ...makePlatform().capabilities, canDetachProject: true as const },
    };
    await handleMessage(platform, 'platform-id', '/detach-project "My App"', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockGetOrCreateConversation).not.toHaveBeenCalled();
    expect(mockDetachConversationProject).not.toHaveBeenCalled();
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'platform-id',
      expect.stringContaining('does not exist')
    );
  });

  test('reports every run and the environment without lifecycle actions', async () => {
    mockDetachConversationProject.mockResolvedValue({
      status: 'blocked',
      runs: [
        { id: 'full-run-id', status: 'paused' },
        { id: 'failed-run-id', status: 'failed' },
      ],
      environmentId: 'env-id',
    });
    const platform = {
      ...makePlatform(),
      capabilities: { ...makePlatform().capabilities, canDetachProject: true as const },
    };
    await handleMessage(platform, 'platform-id', '/detach-project "My App"', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    const reply = String(platform.sendMessage.mock.calls[0]?.[1]);
    for (const text of ['full-run-id: paused', 'failed-run-id: failed', 'env-id'])
      expect(reply).toContain(text);
    expect(mockUpdateConversation).not.toHaveBeenCalled();
  });

  for (const [reason, reply] of [
    ['parent-bound', 'inherit'],
    ['parent-changed', 'Retry'],
    ['name', 'exact, unambiguous'],
    ['neutral', 'already neutral'],
  ] as const) {
    test(`explains ${reason} refusal before inheritance`, async () => {
      mockDetachConversationProject.mockResolvedValue({ status: 'refused', reason });
      const platform = {
        ...makePlatform(),
        capabilities: { ...makePlatform().capabilities, canDetachProject: true as const },
      };
      await handleMessage(platform, 'platform-id', '/detach-project "My App"', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });
      expect(platform.sendMessage).toHaveBeenCalledWith(
        'platform-id',
        expect.stringContaining(reply)
      );
      expect(mockGetOrCreateConversation).not.toHaveBeenCalled();
    });
  }

  test('persistence failure never confirms success', async () => {
    mockDetachConversationProject.mockRejectedValue(new Error('detach database unavailable'));
    const platform = {
      ...makePlatform(),
      capabilities: { ...makePlatform().capabilities, canDetachProject: true as const },
    };
    await handleMessage(platform, 'platform-id', '/detach-project "My App"', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(platform.sendMessage).not.toHaveBeenCalledWith(
      'platform-id',
      expect.stringContaining('now neutral')
    );
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'platform-id',
      expect.stringContaining('detach database unavailable')
    );
  });
});

describe('handleMessage — legacy registration recovery', () => {
  beforeEach(() => {
    mockGetOrCreateConversation.mockReset();
    mockGetOrCreateConversation.mockImplementation(() => Promise.resolve(makeConversation()));
    mockUpdateCodebase.mockReset();
    mockUpdateCodebase.mockImplementation(() => Promise.resolve());
    mockCreateCodebase.mockClear();
    mockRegisterRepository.mockClear();
    mockListCodebases.mockReset();
  });

  test('explicit re-registration repairs the existing ID despite another invalid registration', async () => {
    mockListCodebases.mockResolvedValue([
      { ...makeNamedCodebase('other'), default_cwd: 'other/path' },
      { ...makeNamedCodebase('my-app'), default_cwd: 'projects/repo' },
    ]);
    const repairRoot = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-legacy-repair-')));
    const replacement = join(repairRoot, 'repo');
    await mkdir(replacement, { recursive: true });
    const platform = makePlatform();
    await handleMessage(
      platform,
      'conv-1',
      `/register-project My-App ${quoteCommandArg(replacement)}`,
      { operatorDeps: unusedOperatorDeps, actor: operator }
    );
    expect(mockRepairCodebaseRegistration).toHaveBeenCalledWith('id-my-app', {
      default_cwd: await canonicalPath(replacement),
      kind: 'repo',
    });
    expect(mockCreateCodebase).not.toHaveBeenCalled();
    expect((platform.sendMessage as ReturnType<typeof mock>).mock.calls[0]?.[1]).toContain(
      're-registered'
    );
  });

  test('remove-project renders the shared active-container refusal', async () => {
    mockListCodebases.mockResolvedValue([makeNamedCodebase('my-app')]);
    mockDeleteCodebase.mockRejectedValueOnce(
      new ActiveContainerEnvironmentsError(['container-one'])
    );
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/remove-project my-app', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    const messages = (platform.sendMessage as ReturnType<typeof mock>).mock.calls
      .map(call => call[1])
      .join('\n');
    expect(messages).toContain('container-one');
    expect(messages).toContain('archon isolation cleanup --days 0');
    expect(messages).not.toContain('removed.');
  });

  test('remove-project rethrows an unexpected error instead of replying with it', async () => {
    mockListCodebases.mockResolvedValue([makeNamedCodebase('my-app')]);
    const unexpected = new Error('internal: connection reset by peer');
    mockDeleteCodebase.mockRejectedValueOnce(unexpected);
    await expect(handleRemoveProject('/remove-project my-app', operator)).rejects.toBe(unexpected);
  });

  test('remove-project keeps role lookup diagnostics without exposing details or deleting', async () => {
    const cause = new Error('synthetic role lookup failed');
    const lookup = spyOn(userDb, 'getUserById').mockRejectedValueOnce(cause);
    mockDeleteCodebase.mockClear();
    try {
      const reply = await handleRemoveProject('/remove-project my-app', {
        kind: 'user',
        userId: 'user-1',
      });
      expect(reply).toContain('could not identify the user');
      expect(reply).not.toContain(cause.message);
      expect(mockDeleteCodebase).not.toHaveBeenCalled();
      expect(mockLogger.error).toHaveBeenCalledWith(
        { err: cause },
        'project.remove_caller_lookup_failed'
      );
    } finally {
      lookup.mockRestore();
    }
  });

  test('remove-project is refused to a member and to an unidentified sender, and an admin removes', async () => {
    mockListCodebases.mockResolvedValue([makeNamedCodebase('my-app')]);
    const asUser = (role: UserRole) =>
      spyOn(userDb, 'getUserById').mockResolvedValue({
        id: 'user-1',
        role,
        display_name: null,
        email: null,
        created_at: new Date(),
        updated_at: new Date(),
      });
    // Through chat dispatch, so the command receives the sender's actor as chat delivers it.
    const send = (actor: RunActor) =>
      handleMessage(makePlatform(), 'conv-1', '/remove-project my-app', {
        operatorDeps: unusedOperatorDeps,
        actor,
      });
    mockDeleteCodebase.mockClear();
    const member = asUser('member');
    try {
      await send({ kind: 'user', userId: 'user-1' });
      await send({ kind: 'unidentified' });
      expect(mockDeleteCodebase).not.toHaveBeenCalled();
    } finally {
      member.mockRestore();
    }
    const admin = asUser('admin');
    try {
      await send({ kind: 'user', userId: 'user-1' });
      expect(mockDeleteCodebase).toHaveBeenCalledWith('id-my-app');
    } finally {
      admin.mockRestore();
    }
  });

  test('update and removal remain available for legacy registrations', async () => {
    mockListCodebases.mockResolvedValue([
      { ...makeNamedCodebase('my-app'), default_cwd: 'projects/repo' },
    ]);
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/update-project my-app /', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockUpdateCodebase).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'id-my-app', name: 'my-app' }),
      {
        default_cwd: await canonicalPath('/'),
      }
    );
    mockDeleteCodebase.mockClear();
    await handleMessage(platform, 'conv-1', '/remove-project my-app', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockDeleteCodebase).toHaveBeenCalledWith('id-my-app');
  });

  test('a name already used at another path reaches the shared registration checks', async () => {
    mockListCodebases.mockResolvedValue([makeNamedCodebase('my-app')]);
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/register-project My-App /', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockUpdateCodebase).not.toHaveBeenCalled();
    expect(mockCreateCodebase).not.toHaveBeenCalled();
    expect(mockRegisterRepository).toHaveBeenCalledWith(await canonicalPath('/'), {
      name: 'My-App',
    });
  });
});

describe('explicit registration syntax', () => {
  beforeEach(() => {
    mockRegisterFolder.mockClear();
    mockListCodebases.mockResolvedValue([]);
  });

  test.each([
    ['/register-project --folder demo "/tmp/with spaces"', '/tmp/with spaces'],
    ["/register-project --folder demo /tmp/O'Brien", "/tmp/O'Brien"],
  ])('%s reaches folder registration intact', async (command, path) => {
    expect(await handleRegisterProject(command)).toContain('registered');
    expect(mockRegisterFolder).toHaveBeenCalledWith(await canonicalPath(path), 'demo');
  });

  test.each([
    '/register-project',
    '/register-project --folder demo',
    '/register-project-backup --folder demo /tmp',
  ])('%s cannot register', async command => {
    expect(await handleRegisterProject(command)).toContain('Usage:');
    expect(mockRegisterFolder).not.toHaveBeenCalled();
  });
});

describe('chat adapter project selection and capability transport', () => {
  beforeEach(resetDispatchMocks);

  const adapter = 'telegram';
  for (const nativeTools of [false, true]) {
    test(`${adapter} selection scopes subsequent turns (nativeTools=${nativeTools})`, async () => {
      const providers = await import('@archon/providers');
      const caps = providers.getProviderCapabilities as ReturnType<typeof mock>;
      caps.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS, nativeTools });
      const project = makeNamedCodebase('my-app');
      let conversation = makeConversation({
        id: 'db-conversation',
        platform_type: adapter,
        platform_conversation_id: 'adapter-thread',
        codebase_id: null,
      });
      mockGetOrCreateConversation.mockImplementation(async () => conversation);
      mockListCodebases.mockResolvedValue([project]);
      mockGetCodebase.mockResolvedValue(project);
      mockGetActiveSession.mockResolvedValue(makeSession({ id: 'old-session' }));
      mockDeactivateSession.mockClear();
      mockSelectConversationProject.mockImplementationOnce(async (_id, codebaseId) => {
        conversation = {
          ...conversation,
          codebase_id: codebaseId,
          cwd: null,
          isolation_env_id: null,
        };
      });
      const platform = makePlatform();
      platform.getPlatformType.mockReturnValue(adapter);
      try {
        await handleMessage(platform, 'adapter-thread', '/setproject my-app', {
          operatorDeps: unusedOperatorDeps,
          actor: operator,
        });
        expect(mockSelectConversationProject).toHaveBeenCalledWith(
          'db-conversation',
          project.id,
          'clear'
        );
        expect(mockDeactivateSession).toHaveBeenCalledWith('old-session', 'project-changed');
        mockSendQuery.mockImplementationOnce(async function* (_prompt, _cwd, _session, options) {
          if (nativeTools) {
            const launch = options?.nativeTools?.find(t => t.name === 'invoke_workflow');
            if (!launch) throw new Error('Missing scoped chat tools');
            expect(
              await launch.handler({
                workflow: 'test-workflow',
                project: project.name,
                prompt: 'Inspect the selected project',
              })
            ).toContain('Queued');
          }
          yield { type: 'agent_message_chunk', text: 'Ready.' };
          yield { type: 'result', sessionId: 'new-session' };
        });
        await handleMessage(platform, 'adapter-thread', 'Launch the workflow', {
          operatorDeps: unusedOperatorDeps,
          actor: operator,
        });
        expect(buildOrchestratorSystemAppend).toHaveBeenLastCalledWith(
          expect.objectContaining({ codebase_id: project.id }),
          [project],
          expect.any(Array),
          nativeTools ? 'tools' : 'cli'
        );
        if (nativeTools) expect(mockLaunchRun).toHaveBeenCalled();
      } finally {
        caps.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS });
      }
    });
  }
});
