// @archon-test-isolated
/** Covers project-commands.ts through `handleMessage`; shared mocks live in `../test/orchestrator-agent-harness`. */
import { unusedOperatorDeps } from '../test/operator-deps';
import { mock, describe, test, expect, beforeEach } from 'bun:test';
import {
  DEFAULT_PROVIDER_CAPS,
  mockGetCodebase,
  mockSendQuery,
  resetDispatchMocks,
  MockSessionNotFoundError,
  makeConversation,
  makeNamedCodebase,
  makePlatform,
  makeSession,
  mockDeactivateSession,
  mockDetachConversationProject,
  mockGetActiveSession,
  mockGetConversationByPlatformId,
  mockGetOrCreateConversation,
  mockListCodebaseClaims,
  mockSelectConversationProject,
  mockUpdateConversation,
  operator,
} from '../test/orchestrator-agent-harness';
import { startOperatorDeps } from '../test/start-operator-deps';
import { handleMessage } from './orchestrator-agent';
import { buildOrchestratorSystemAppend } from './prompt-builder';

// ─── handleMessage — /setproject dispatch ─────────────────────────────────────

describe('handleMessage — /setproject dispatch', () => {
  beforeEach(() => {
    mockGetOrCreateConversation.mockReset();
    mockListCodebaseClaims.mockReset();
    mockUpdateConversation.mockReset();
    mockSelectConversationProject.mockClear();
    mockGetActiveSession.mockReset();
    mockDeactivateSession.mockReset();

    mockUpdateConversation.mockImplementation(() => Promise.resolve());
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([]));
    mockGetActiveSession.mockImplementation(() => Promise.resolve(null));
    mockDeactivateSession.mockImplementation(() => Promise.resolve());
    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(makeConversation({ codebase_id: null }))
    );
  });

  for (const name of ['none', 'clear', '-']) {
    test(`selects a project literally named ${name}`, async () => {
      mockListCodebaseClaims.mockResolvedValue([makeNamedCodebase(name)]);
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
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([makeNamedCodebase(name)]));

    await handleMessage(makePlatform(), 'conv-1', `/setproject ${arg}`, {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSelectConversationProject).toHaveBeenCalledWith('db-conv-1', `id-${name}`, 'clear');
  });

  test('where no choice lasts, says how to choose the project and writes nothing', async () => {
    mockListCodebaseClaims.mockResolvedValue([makeNamedCodebase('my-app')]);
    mockGetActiveSession.mockResolvedValue(makeSession({ id: 'session-1' }));
    const platform = { ...makePlatform(), projectChoice: 'Use --project.' };

    await handleMessage(platform, 'conv-1', '/setproject my-app', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSelectConversationProject).not.toHaveBeenCalled();
    expect(mockDeactivateSession).not.toHaveBeenCalled();
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      '`/setproject` cannot choose a project here, and nothing was changed. Use --project.'
    );
  });

  test('writes to the DB conversation id, not the platform conversation id', async () => {
    // Regression: on Telegram/GitHub the platform conversation id (chat id,
    // owner/repo#n) differs from the conversations-table primary key. /setproject
    // must update by the DB id, otherwise the UPDATE matches 0 rows and throws
    // "Conversation not found: <platform-id>".
    const cb = makeNamedCodebase('my-app');
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([cb]));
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
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([cb]));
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
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([cb]));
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
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([cb]));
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
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([cb]));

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
    mockListCodebaseClaims.mockImplementation(() =>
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

  test('returns not-found with how to register when no codebases registered', async () => {
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([]));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/setproject anything', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockUpdateConversation).not.toHaveBeenCalled();
    expect(mockSelectConversationProject).not.toHaveBeenCalled();
    const msg = (platform.sendMessage as ReturnType<typeof mock>).mock.calls[0]?.[1] as string;
    expect(msg).toContain('archon project add --path');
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

// ─── Project references: id, name or key; an ambiguous text is refused ────────

describe('handleMessage — project references on /setproject', () => {
  const acmeWeb = makeNamedCodebase('acme/web');
  const twin = { ...makeNamedCodebase('acme/web'), id: 'id-twin', default_cwd: '/repos/twin' };

  beforeEach(() => {
    mockGetOrCreateConversation.mockReset();
    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(makeConversation({ codebase_id: null }))
    );
    mockGetActiveSession.mockReset();
    mockGetActiveSession.mockImplementation(() => Promise.resolve(null));
    mockListCodebaseClaims.mockReset();
    mockUpdateConversation.mockReset();
    mockUpdateConversation.mockImplementation(() => Promise.resolve());
    mockSelectConversationProject.mockClear();
  });

  async function send(project: string): Promise<string> {
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', `/setproject ${project}`, {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    return platform.sendMessage.mock.calls[0]?.[1] as string;
  }

  function nothingChanged(): void {
    expect(mockUpdateConversation).not.toHaveBeenCalled();
    expect(mockSelectConversationProject).not.toHaveBeenCalled();
  }

  test('a name part is not found', async () => {
    mockListCodebaseClaims.mockResolvedValue([acmeWeb, makeNamedCodebase('web-tools')]);
    expect(await send('web')).toContain('"web" not found');
    nothingChanged();
  });

  test('a shared name is refused, listing both ids', async () => {
    mockListCodebaseClaims.mockResolvedValue([acmeWeb, twin]);
    const reply = await send('acme/web');
    expect(reply).toContain('id-acme/web');
    expect(reply).toContain('id-twin');
    expect(reply).toContain('/setproject <id>');
    nothingChanged();
  });

  test("a name that is another project's key is refused, listing both", async () => {
    const renamed = { ...makeNamedCodebase('shop'), storage_key: 'acme/web' };
    mockListCodebaseClaims.mockResolvedValue([renamed, acmeWeb]);
    const reply = await send('acme/web');
    expect(reply).toContain('id-shop: shop');
    expect(reply).toContain('id-acme/web: acme/web');
    nothingChanged();
  });

  test('a renamed project resolves by its key', async () => {
    const renamed = { ...makeNamedCodebase('shop'), storage_key: 'acme/app' };
    mockListCodebaseClaims.mockResolvedValue([renamed, acmeWeb]);
    await send('acme/app');
    expect(mockSelectConversationProject).toHaveBeenCalledWith(
      expect.any(String),
      'id-shop',
      'clear'
    );
  });

  test('/setproject refuses a project whose stored path is not absolute with its repair, and still selects another', async () => {
    const broken = { ...makeNamedCodebase('broken'), default_cwd: 'code/broken' };
    mockListCodebaseClaims.mockResolvedValue([acmeWeb, broken]);
    const refused = await send('broken');
    expect(refused).toContain('archon project move --project broken');
    expect(refused).toContain('code/broken');
    nothingChanged();
    expect(await send('acme/web')).toContain('Project set to **acme/web**');
  });

  test('an id resolves', async () => {
    mockListCodebaseClaims.mockResolvedValue([acmeWeb, twin]);
    await send('id-twin');
    expect(mockSelectConversationProject).toHaveBeenCalledWith(
      expect.any(String),
      'id-twin',
      'clear'
    );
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
      project: 'My App',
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
    test(`requires one project: ${message}`, async () => {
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

  for (const [refusal, reply] of [
    [{ reason: 'parent-bound' }, 'inherit'],
    [{ reason: 'parent-changed' }, 'Retry'],
    [{ reason: 'not-bound' }, 'currently bound'],
    [{ reason: 'neutral' }, 'already neutral'],
    [
      {
        reason: 'ambiguous',
        candidates: [
          { id: 'id-shop', name: 'shop', default_cwd: '/repos/shop' },
          { id: 'id-app', name: 'My App', default_cwd: '/repos/app' },
        ],
      },
      '  - id-shop: shop (/repos/shop)\n  - id-app: My App (/repos/app)\n',
    ],
  ] as const) {
    test(`explains ${refusal.reason} refusal before inheritance`, async () => {
      mockDetachConversationProject.mockResolvedValue({ status: 'refused', ...refusal });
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
      mockListCodebaseClaims.mockResolvedValue([project]);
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
            const launch = options?.nativeTools?.find(t => t.name === 'runStart');
            if (!launch) throw new Error('Missing scoped chat tools');
            expect(
              await launch.handler({
                workflow: 'test-workflow',
                project: project.name,
                message: 'Inspect the selected project',
              })
            ).toContain('"status":"admitted"');
          }
          yield { type: 'agent_message_chunk', text: 'Ready.' };
          yield { type: 'result', sessionId: 'new-session' };
        });
        const start = startOperatorDeps(project, conversation);
        await handleMessage(platform, 'adapter-thread', 'Launch the workflow', {
          operatorDeps: start.deps,
          actor: operator,
        });
        expect(buildOrchestratorSystemAppend).toHaveBeenLastCalledWith(
          expect.objectContaining({ codebase_id: project.id }),
          [project],
          expect.any(Array),
          nativeTools ? 'tools' : 'cli',
          { member: false, mayAdmin: true }
        );
        expect(start.written).toHaveLength(nativeTools ? 1 : 0);
      } finally {
        caps.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS });
      }
    });
  }
});
