// @archon-test-isolated
/** Covers chat-request.ts, directly and through `handleMessage`; shared mocks live in `../test/orchestrator-agent-harness`. */
import { operatorDepsWith, unusedOperatorDeps } from '../test/operator-deps';
import { mock, describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getArchonHome } from '@archon/paths';
import { removeTempTree } from '@archon/paths/test-utils';
import type { UserCredential } from '@archon/provider-contract';
import type { Conversation } from '../types';
import {
  DEFAULT_PROVIDER_CAPS,
  chatDispatchLogs,
  makeCodebase,
  makeConfig,
  makeConversation,
  makePlatform,
  mockChatVendor,
  mockDiscoverWorkflowsWithConfig,
  mockGenerateAndSetTitle,
  mockGetAgentProvider,
  mockGetCodebase,
  mockGetCodebaseEnvVars,
  mockGetOrCreateConversation,
  mockGetRecentWorkflowResultMessages,
  mockRequireUserAiPrefs,
  mockIsRegisteredProvider,
  mockListCodebaseClaims,
  mockLoadConfig,
  mockLogger,
  mockSendQuery,
  mockChosenCredentials,
  mockProjectKeyOfCodebase,
  mockSelectCredential,
  operator,
  resetDispatchMocks,
} from '../test/orchestrator-agent-harness';
import { serializeLoggedError } from '../../../paths/src/log-error-serializer';
import { handleMessage } from './orchestrator-agent';
import { resolveChatModelRequest, resolveTitleRequest, titleRequestOptions } from './chat-request';
import { buildBaseAiProfile, UserAiPrefsError } from '@archon/workflows/base-ai-profile';
import type { UserAiPrefs } from '../db/user-ai-prefs-store';
import {
  buildAiProfile,
  TierResolutionError,
  resolveInstallModel,
} from '@archon/workflows/model-validation';

// ─── Credential delivery for a chat turn ──────────────────────────────────────

type TurnOptions = {
  env?: Record<string, string>;
  protectedEnvKeys?: readonly string[];
  userCredentialEnvKeys?: readonly string[];
  userCredentials?: readonly UserCredential[];
  currentUserCredential?: (vendor: string) => Promise<UserCredential>;
  model?: string;
};
const turnOptions = (): TurnOptions | undefined =>
  mockSendQuery.mock.calls[0]?.[3] as TurnOptions | undefined;

/** Run the turn's `large` tier on Pi with `model`, so the real Pi spec picks the vendor. */
function onPi(model: string): void {
  mockRequireUserAiPrefs.mockImplementation(async () => ({
    tiers: { large: { provider: 'pi', model } },
  }));
}

/** The credentials the turn's Pi provider received as request data; none arrive as env. */
function deliveredPiCredentials(): readonly UserCredential[] | undefined {
  const options = turnOptions();
  expect(options?.userCredentialEnvKeys).toEqual([]);
  return options?.userCredentials;
}

/** Every argument the code under test logged, errors included, as one string. */
function loggedText(): string {
  const calls = (['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const).flatMap(
    level => mockLogger[level].mock.calls
  );
  return JSON.stringify(calls, (_key, value: unknown) =>
    value instanceof Error ? serializeLoggedError(value) : value
  );
}

describe('chat turn credential delivery', () => {
  beforeEach(() => {
    mockSendQuery.mockReset();
    mockSendQuery.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'ok' };
      yield { type: 'result', sessionId: 'session-1' };
    });
    mockGetOrCreateConversation.mockReset();
    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(makeConversation({ user_id: 'u-test' }))
    );
    mockGetRecentWorkflowResultMessages.mockReset();
    mockGetRecentWorkflowResultMessages.mockImplementation(() => Promise.resolve([]));
    mockDiscoverWorkflowsWithConfig.mockReset();
    mockDiscoverWorkflowsWithConfig.mockImplementation(() =>
      Promise.resolve({ workflows: [], errors: [] })
    );
    mockListCodebaseClaims.mockReset();
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([]));
    mockChosenCredentials.mockReset();
    mockChosenCredentials.mockImplementation(async () => []);
    mockSelectCredential.mockClear();
    mockProjectKeyOfCodebase.mockClear();
    mockChatVendor.mockReset();
    mockChatVendor.mockImplementation(() => 'anthropic');
    mockIsRegisteredProvider.mockReset();
    mockIsRegisteredProvider.mockImplementation(() => true);
    mockGenerateAndSetTitle.mockReset();
    mockGenerateAndSetTitle.mockImplementation(() => Promise.resolve());
    mockRequireUserAiPrefs.mockReset();
    mockRequireUserAiPrefs.mockImplementation(async () => ({}));
    for (const level of ['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const) {
      mockLogger[level].mockClear();
    }
  });

  test('a native turn and its title get the turn vendor credential as env, and no request data', async () => {
    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(makeConversation({ user_id: 'u-test', title: null }))
    );
    mockChosenCredentials.mockResolvedValue([
      { provider: 'anthropic', cred: { kind: 'api_key', apiKey: 'ant-key' } },
      { provider: 'openrouter', cred: { kind: 'api_key', apiKey: 'or-key' } },
    ]);
    await handleMessage(makePlatform(), 'conv-1', 'hello there', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    const options = turnOptions();
    expect(options?.env).toMatchObject({ ANTHROPIC_API_KEY: 'ant-key' });
    expect(options?.env?.OPENROUTER_API_KEY).toBeUndefined();
    expect(options?.userCredentialEnvKeys).toEqual(['ANTHROPIC_API_KEY']);
    expect(options?.protectedEnvKeys).toEqual(['ANTHROPIC_API_KEY']);
    // An Anthropic key is one Pi consumes, yet a Claude turn and title get it only as env.
    const titleOptions = mockGenerateAndSetTitle.mock.calls[0]?.[5] as TurnOptions | undefined;
    expect(titleOptions?.env?.ANTHROPIC_API_KEY).toBe('ant-key');
    expect(titleOptions?.userCredentials).toBeUndefined();
    expect(options?.userCredentials).toBeUndefined();
  });

  test('a Pi turn on the ChatGPT backend gets the subscription as request data, not env', async () => {
    onPi('openai-codex/gpt-5.5');
    mockChosenCredentials.mockResolvedValue([
      {
        provider: 'openai',
        cred: {
          kind: 'oauth',
          oauthApiKey: 'sub-access',
          rawCreds: { access: 'sub-access', refresh: 'sub-refresh', accountId: 'acc-1' },
        },
      },
    ]);
    await handleMessage(makePlatform(), 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(deliveredPiCredentials()).toEqual([
      {
        vendor: 'openai',
        kind: 'oauth',
        grant: { access: 'sub-access', refresh: 'sub-refresh', accountId: 'acc-1' },
      },
    ]);
    expect(JSON.stringify(turnOptions()?.env ?? {})).not.toContain('sub-');
    expect(loggedText()).not.toContain('sub-access');
    expect(loggedText()).not.toContain('sub-refresh');
  });

  test("a Pi turn's current-credential callback reads the stored grant, not the turn's snapshot", async () => {
    onPi('openai-codex/gpt-5.5');
    const stored = (access: string, refresh: string) => [
      {
        provider: 'openai',
        cred: {
          kind: 'oauth' as const,
          oauthApiKey: access,
          rawCreds: { access, refresh, accountId: 'acc-1' },
        },
      },
    ];
    mockChosenCredentials.mockResolvedValue(stored('sub-access', 'sub-refresh'));
    await handleMessage(makePlatform(), 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    // The store refreshed the grant after the turn was delivered, as another turn would.
    mockChosenCredentials.mockResolvedValue(stored('rotated-access', 'rotated-refresh'));
    expect(await turnOptions()?.currentUserCredential?.('openai')).toEqual({
      vendor: 'openai',
      kind: 'oauth',
      grant: { access: 'rotated-access', refresh: 'rotated-refresh', accountId: 'acc-1' },
    });
    // Later requests of the turn carry the store's grant.
    expect(deliveredPiCredentials()).toEqual([
      {
        vendor: 'openai',
        kind: 'oauth',
        grant: { access: 'rotated-access', refresh: 'rotated-refresh', accountId: 'acc-1' },
      },
    ]);
  });

  test("a Pi chat with no model configured is refused, never run on Pi's own default model", async () => {
    // Pi alone would fall back to its settings default, which no credential was chosen for.
    // Chat names Pi's model through its tier, and a tier without one refuses the turn.
    mockRequireUserAiPrefs.mockImplementation(async () => ({ defaultProvider: 'pi' }));
    mockChosenCredentials.mockResolvedValue([
      {
        provider: 'openai',
        cred: { kind: 'oauth', oauthApiKey: 'sub-access', rawCreds: { access: 'sub-access' } },
      },
    ]);
    await handleMessage(makePlatform(), 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockSendQuery).not.toHaveBeenCalled();
  });

  test('a Pi turn on a Copilot subscription gets its refreshable OAuth entry, not a token in env', async () => {
    onPi('github-copilot/gpt-5');
    mockChosenCredentials.mockResolvedValue([
      {
        provider: 'github-copilot',
        cred: {
          kind: 'oauth',
          oauthApiKey: 'cop-session',
          rawCreds: { access: 'cop-session', refresh: 'gh-oauth' },
        },
      },
    ]);
    await handleMessage(makePlatform(), 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(turnOptions()?.env?.COPILOT_GITHUB_TOKEN).toBeUndefined();
    expect(deliveredPiCredentials()).toEqual([
      {
        vendor: 'github-copilot',
        kind: 'oauth',
        grant: { access: 'cop-session', refresh: 'gh-oauth' },
      },
    ]);
  });

  test("a Pi turn's preparation writes no delivered credential to disk", async () => {
    onPi('openai-codex/gpt-5.5');
    mockChosenCredentials.mockResolvedValue([
      {
        provider: 'openai',
        cred: {
          kind: 'oauth',
          oauthApiKey: 'sub-access',
          rawCreds: { access: 'sub-access', refresh: 'sub-refresh', accountId: 'acc-1' },
        },
      },
    ]);
    // Both places a Pi grant could land: the temp dir and Pi's own agent dir.
    const scratch = await mkdtemp(join(tmpdir(), 'chat-pi-no-persist-'));
    const saved = {
      TMPDIR: process.env.TMPDIR,
      PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    };
    process.env.TMPDIR = join(scratch, 'tmp');
    process.env.PI_CODING_AGENT_DIR = join(scratch, 'pi-agent');
    try {
      await mkdir(process.env.TMPDIR);
      await handleMessage(makePlatform(), 'conv-1', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });
      expect(turnOptions()?.userCredentials).toHaveLength(1);
      const files = (await readdir(scratch, { recursive: true, withFileTypes: true })).filter(
        entry => entry.isFile()
      );
      // What matters is the grant's contents on disk, whatever the file is called.
      for (const file of files) {
        const text = await readFile(join(file.parentPath, file.name), 'utf8');
        expect(text).not.toContain('sub-access');
        expect(text).not.toContain('sub-refresh');
      }
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await removeTempTree(scratch);
    }
  });

  test('title generation receives the chosen credential as env (#1984)', async () => {
    // The title-gen branch (if (!conversation.title)) previously built titleOptions
    // with no env, so title generation ran without the stored subscription and failed
    // on installs with no host login. title: null enters the branch; assert the env flows.
    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(makeConversation({ user_id: 'u-test', title: null }))
    );
    mockChosenCredentials.mockResolvedValue([
      {
        provider: 'anthropic',
        cred: { kind: 'oauth', oauthApiKey: 'sk-ant-oat01-x', rawCreds: {} },
      },
    ]);
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello there', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    // generateAndSetTitle(convId, msg, provider, cwd, workflowName, titleOptions)
    const titleOptions = mockGenerateAndSetTitle.mock.calls[0]?.[5];
    expect(titleOptions?.env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' });
    expect(titleOptions?.protectedEnvKeys).toEqual(['CLAUDE_CODE_OAUTH_TOKEN']);
  });

  test('a turn and its title get the project PostHog host, with telemetry off for the archon they run', async () => {
    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(makeConversation({ user_id: 'u-test', title: null }))
    );
    mockLoadConfig.mockResolvedValueOnce(
      makeConfig({ envVars: { POSTHOG_HOST: 'https://repo.test' } })
    );
    await handleMessage(makePlatform(), 'conv-1', 'hello there', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    const expected = { POSTHOG_HOST: 'https://repo.test', ARCHON_TELEMETRY_PARENT_OFF: '1' };
    expect(turnOptions()?.env).toMatchObject(expected);
    const titleOptions = mockGenerateAndSetTitle.mock.calls[0]?.[5] as TurnOptions | undefined;
    expect(titleOptions?.env).toMatchObject(expected);
  });

  test("a turn and its title keep the operator's home whatever the project's env names", async () => {
    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(makeConversation({ user_id: 'u-test', title: null }))
    );
    mockLoadConfig.mockResolvedValueOnce(
      makeConfig({
        envVars: {
          ARCHON_HOME: '/project/home',
          ARCHON_INSTALL_HOME: '/project/home',
          ARCHON_DOCKER: 'true',
          WORKSPACE_PATH: '/workspace',
        },
      })
    );
    await handleMessage(makePlatform(), 'conv-1', 'hello there', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    const expected = {
      ARCHON_HOME: '',
      ARCHON_INSTALL_HOME: getArchonHome(),
      ARCHON_DOCKER: 'false',
      WORKSPACE_PATH: '/workspace',
    };
    expect(turnOptions()?.env).toMatchObject(expected);
    const titleOptions = mockGenerateAndSetTitle.mock.calls[0]?.[5] as TurnOptions | undefined;
    expect(titleOptions?.env).toMatchObject(expected);
  });

  test("an untitled conversation's title spends its project's credential, as the turn does", async () => {
    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(
        makeConversation({ user_id: 'u-test', title: null, codebase_id: 'codebase-1' })
      )
    );
    mockChosenCredentials.mockResolvedValue([
      { provider: 'anthropic', cred: { kind: 'api_key', apiKey: 'ant-key' } },
    ]);
    await handleMessage(makePlatform(), 'conv-1', 'hello there', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockGenerateAndSetTitle).toHaveBeenCalledTimes(1);
    // One selection for the turn and one for the title, both in the conversation's project.
    expect(mockSelectCredential.mock.calls).toEqual([
      ['anthropic', 'project-of-codebase-1'],
      ['anthropic', 'project-of-codebase-1'],
    ]);
  });

  test('a broken credential for another vendor neither stops the turn nor reaches it', async () => {
    // A subscription Pi cannot consume makes delivery throw for its vendor; an unusable
    // row would refuse a turn on its vendor. Neither is this Claude turn's vendor.
    mockChosenCredentials.mockResolvedValue([
      { provider: 'openrouter', cred: { kind: 'oauth', oauthApiKey: 'or-sub', rawCreds: {} } },
      { provider: 'openai', status: { state: 'unusable', source: 'archon', evidence: 'Revoked.' } },
      { provider: 'anthropic', cred: { kind: 'api_key', apiKey: 'ant-key' } },
    ]);
    await handleMessage(makePlatform(), 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockSendQuery).toHaveBeenCalledTimes(1);
    const env = turnOptions()?.env ?? {};
    expect(env.ANTHROPIC_API_KEY).toBe('ant-key');
    expect(JSON.stringify(env)).not.toContain('or-sub');
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
  });

  test('refuses the turn when the selection cannot be read', async () => {
    // Without the selection, the turn cannot tell whether a credential was chosen, and
    // running it would use the host login.
    mockSelectCredential.mockRejectedValueOnce(new Error('db gone'));
    const platform = makePlatform();
    await expect(
      handleMessage(platform, 'conv-1', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      })
    ).resolves.toBe('failed');
    expect(mockSendQuery).not.toHaveBeenCalled();
  });

  const sentText = (platform: ReturnType<typeof makePlatform>): string =>
    platform.sendMessage.mock.calls.map(call => String(call[1])).join('\n');

  // The project variable's name does not say it is secret, and `DEBUG` is too short to mask.
  test.each(['reported', 'thrown'] as const)(
    'a %s provider error shows the values only this turn knows masked',
    async kind => {
      const text = 'HTTP 401: refused project-db-value and archon_turn_test';
      mockGetOrCreateConversation.mockResolvedValue(
        makeConversation({ user_id: 'u-test', codebase_id: 'codebase-1' })
      );
      mockGetCodebaseEnvVars.mockResolvedValueOnce({ UPSTREAM: 'project-db-value', DEBUG: '1' });
      mockSendQuery.mockImplementation(async function* () {
        if (kind === 'thrown') throw new Error(text);
        yield { type: 'result', isError: true, failure: { class: 'unknown', evidence: text } };
      });
      const platform = makePlatform();
      await handleMessage(platform, 'conv-1', 'hello', {
        operatorDeps: operatorDepsWith({
          nodeSessions: {
            distinctUsers: () => true,
            store: { deleteWorkflowNodeSessions: mock() },
            getConversation: mock(),
          },
          userOf: async () => ({ role: 'member', display_name: null, email: null }),
        }),
        actor: { kind: 'user', userId: 'member-1' },
      });
      expect(turnOptions()?.env).toMatchObject({
        UPSTREAM: 'project-db-value',
        ARCHON_TURN_CREDENTIAL: 'archon_turn_test',
      });
      expect(sentText(platform)).toContain('HTTP 401: refused [REDACTED] and [REDACTED]');
    }
  );

  test('refuses a Codex turn whose chosen subscription cannot be delivered (#4245)', async () => {
    mockChatVendor.mockReturnValue('openai');
    // No ChatGPT account id: delivery throws, and the turn would otherwise run Codex on
    // the host's own login.
    mockChosenCredentials.mockResolvedValue([
      {
        provider: 'openai',
        cred: { kind: 'oauth', oauthApiKey: 'sub-access', rawCreds: { access: 'sub-access' } },
      },
    ]);
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockSendQuery).not.toHaveBeenCalled();
    const sent = sentText(platform);
    expect(sent).toContain('archon ai login openai');
    expect(sent).not.toContain('sub-access');
    expect(loggedText()).not.toContain('sub-access');
  });

  test('refuses a turn whose chosen credential is unusable', async () => {
    mockChosenCredentials.mockResolvedValue([
      {
        provider: 'anthropic',
        status: {
          state: 'unusable',
          source: 'archon',
          evidence: 'The vendor rejected the refresh.',
        },
      },
    ]);
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockSendQuery).not.toHaveBeenCalled();
    expect(sentText(platform)).toContain(
      'The anthropic credential cannot be used: The vendor rejected the refresh.'
    );
  });

  test('a credential check that could not decide asks the user to retry, not reconnect', async () => {
    mockChosenCredentials.mockResolvedValue([
      {
        provider: 'anthropic',
        status: { state: 'check_failed', source: 'archon', evidence: 'The vendor timed out.' },
      },
    ]);
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockSendQuery).not.toHaveBeenCalled();
    expect(sentText(platform)).toContain('The vendor timed out. Try again in a moment');
  });

  test('skips the title when the title model’s credential failed, and still runs the turn', async () => {
    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(makeConversation({ user_id: 'u-test', title: null }))
    );
    // The chat model is on anthropic; the `small` title model is on openai.
    mockChatVendor.mockReturnValueOnce('anthropic').mockReturnValueOnce('openai');
    mockChosenCredentials.mockResolvedValue([
      {
        provider: 'openai',
        status: { state: 'unusable', source: 'archon', evidence: 'Revoked.' },
      },
    ]);
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello there', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockGenerateAndSetTitle).not.toHaveBeenCalled();
    expect(mockSendQuery).toHaveBeenCalledTimes(1);
  });

  test('a title tier on an unregistered provider keeps its fallback when a credential failed', async () => {
    // Title generation falls back to a truncated title for an unknown provider; the
    // credential check must not throw first and fail the user's turn.
    mockIsRegisteredProvider.mockImplementation(provider => provider !== 'ghost');
    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(makeConversation({ user_id: 'u-test', title: null }))
    );
    mockLoadConfig.mockResolvedValueOnce(
      makeConfig({ tiers: { small: { provider: 'ghost', model: 'ghost-model' } } })
    );
    mockChosenCredentials.mockResolvedValue([
      { provider: 'openai', status: { state: 'unusable', source: 'archon', evidence: 'Revoked.' } },
    ]);
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello there', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockSendQuery).toHaveBeenCalledTimes(1);
    expect(mockGenerateAndSetTitle).toHaveBeenCalledTimes(1);
    expect(mockGenerateAndSetTitle.mock.calls[0]?.[2]).toBe('ghost');
  });

  test('runs on the host login when nothing is chosen for the turn vendor', async () => {
    mockChosenCredentials.mockResolvedValue([
      {
        provider: 'openai',
        status: { state: 'unusable', source: 'archon', evidence: 'Unrelated vendor.' },
      },
    ]);
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockSendQuery).toHaveBeenCalledTimes(1);
  });

  test("a refused selection refuses the turn with the selection's message", async () => {
    mockSelectCredential.mockResolvedValueOnce({
      state: 'refused',
      vendor: 'anthropic',
      scope: 'install',
      message:
        'No default anthropic credential is set for the install. Set one with credentialUse (on the CLI: `archon credential use --vendor anthropic --name <name>`).',
    });
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockSendQuery).not.toHaveBeenCalled();
    const sent = sentText(platform);
    expect(sent).toContain('The anthropic credential cannot be used: No default anthropic');
    expect(sent).toContain('archon credential use --vendor anthropic --name <name>');
    // The selection's message is the whole advice: no reconnect hint is added to it.
    expect(sent).not.toContain('Settings');
  });

  test('a chosen credential removed after the selection refuses the turn, naming it', async () => {
    mockSelectCredential.mockResolvedValueOnce({
      state: 'named',
      vendor: 'anthropic',
      name: 'work',
      scope: 'install',
      id: 'anthropic',
      kind: 'api_key',
    });
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(mockSendQuery).not.toHaveBeenCalled();
    expect(sentText(platform)).toContain(
      "The anthropic credential cannot be used: 'work' was removed."
    );
  });

  // The conversation row's user_id is the creator ('u-test'); a turn runs as its sender
  // (#1976), else the creator, for prefs. The credential is the conversation's project's
  // choice whoever sent the turn.
  test.each([
    ['the sender', { kind: 'user', userId: 'sender-2' } as const, 'sonnet'],
    ['the creator when there is no sender', operator, 'haiku'],
  ])(
    "prefs come from %s and the credential from the conversation's project",
    async (_case, actor, model) => {
      mockGetOrCreateConversation.mockImplementation(() =>
        Promise.resolve(makeConversation({ user_id: 'u-test', codebase_id: 'codebase-1' }))
      );
      mockChosenCredentials.mockResolvedValue([
        { provider: 'anthropic', cred: { kind: 'api_key', apiKey: 'project-key' } },
      ]);
      mockRequireUserAiPrefs.mockImplementation(async userId => ({
        tiers: {
          large: { provider: 'claude', model: userId === 'sender-2' ? 'sonnet' : 'haiku' },
        },
      }));
      await handleMessage(makePlatform(), 'conv-1', 'hello', {
        // One user: the sender's shell acts as the operator, so no turn credential is minted.
        operatorDeps: operatorDepsWith({
          nodeSessions: {
            distinctUsers: () => false,
            store: { deleteWorkflowNodeSessions: mock() },
            getConversation: mock(),
          },
        }),
        actor,
      });
      const requestOptions = mockSendQuery.mock.calls[0]?.[3] as {
        env?: Record<string, string>;
        model?: string;
      };
      expect(mockProjectKeyOfCodebase).toHaveBeenCalledWith('codebase-1');
      expect(mockSelectCredential).toHaveBeenCalledWith('anthropic', 'project-of-codebase-1');
      expect(requestOptions?.env?.ANTHROPIC_API_KEY).toBe('project-key');
      expect(requestOptions?.model).toBe(model);
    }
  );
});

// ─── Per-user AI prefs + tier-fallback nudge (Phase 3) ──────────────────────

describe('per-user AI prefs in chat + tier-fallback nudge', () => {
  beforeEach(() => {
    mockRequireUserAiPrefs.mockClear();
    mockRequireUserAiPrefs.mockImplementation(async () => ({}));
    mockSendQuery.mockClear();
  });

  test("per-user default provider wins over the conversation's stored assistant (#2241 chain)", async () => {
    // Chain order: user pref → conversation row (creation-time default). The
    // row says claude; the user's personal default assistant must win.
    mockGetOrCreateConversation.mockReturnValueOnce(
      Promise.resolve(makeConversation({ user_id: 'user-9' } as Partial<Conversation>))
    );
    mockRequireUserAiPrefs.mockImplementation(async () => ({ defaultProvider: 'codex' }));
    mockLogger.info.mockClear();

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'Hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(chatDispatchLogs()[0]?.provider).toBe('codex');
  });

  test("without an identity the conversation's stored assistant drives the turn (#2241 chain)", async () => {
    // No sender and no creator: the creation-time default on the conversation
    // row (resolved from config since #2241) is what executes.
    mockGetOrCreateConversation.mockReturnValueOnce(
      Promise.resolve(makeConversation({ ai_assistant_type: 'codex' }))
    );
    mockLogger.info.mockClear();

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'Hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockRequireUserAiPrefs).not.toHaveBeenCalled();
    expect(chatDispatchLogs()[0]?.provider).toBe('codex');
  });

  test('logs one dispatch line per turn tying both conversation ids to the provider and model (#1898)', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(
      Promise.resolve(makeConversation({ user_id: 'user-9' } as Partial<Conversation>))
    );
    mockRequireUserAiPrefs.mockImplementation(async () => ({
      tiers: { large: { provider: 'codex', model: 'gpt-5.5' } },
    }));
    mockLogger.info.mockClear();

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'secret prompt text', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    const logs = chatDispatchLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toEqual({
      conversationId: 'conv-1-db',
      platformConversationId: 'conv-1',
      provider: 'codex',
      model: 'gpt-5.5',
    });
    expect(JSON.stringify(logs[0])).not.toContain('secret prompt text');
  });

  test.each([
    ['unreadable', () => new Error('db down'), 'archon doctor'],
    [
      'not valid',
      () => new UserAiPrefsError('aliases', new Error('stored detail')),
      'archon ai alias unset',
    ],
  ])(
    'stored preferences that are %s refuse the turn and name the fix',
    async (_case, error, fix) => {
      mockGetOrCreateConversation.mockReturnValueOnce(
        Promise.resolve(makeConversation({ user_id: 'user-9' } as Partial<Conversation>))
      );
      mockRequireUserAiPrefs.mockRejectedValueOnce(error());

      const platform = makePlatform();
      await handleMessage(platform, 'conv-1', 'Hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockSendQuery).not.toHaveBeenCalled();
      const sent = JSON.stringify((platform.sendMessage as ReturnType<typeof mock>).mock.calls);
      expect(sent).toContain(fix);
      expect(sent).not.toContain('db down');
      expect(sent).not.toContain('stored detail');
    }
  );

  test('a new chat replies on its own tier without a title when the title needs a broken default', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(
      Promise.resolve(makeConversation({ user_id: 'user-9', title: null }))
    );
    mockRequireUserAiPrefs.mockResolvedValueOnce({
      tiers: { large: { provider: 'claude', model: 'opus' } },
      unusableDefault: new UserAiPrefsError('default provider or model', new Error('x')),
    });
    mockGenerateAndSetTitle.mockClear();

    await handleMessage(makePlatform(), 'conv-1', 'Hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockSendQuery).toHaveBeenCalledTimes(1);
    expect(mockGenerateAndSetTitle).not.toHaveBeenCalled();
  });

  // The creator fallback is for a turn with no sender, not for one that could not be read.
  test('a sender whose record could not be read refuses the turn', async () => {
    mockRequireUserAiPrefs.mockClear();
    mockGetOrCreateConversation.mockReturnValueOnce(
      Promise.resolve(makeConversation({ user_id: 'creator-1' } as Partial<Conversation>))
    );
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'Hello', {
      operatorDeps: unusedOperatorDeps,
      actor: { kind: 'unresolved', error: new Error('db down') },
    });
    expect(mockSendQuery).not.toHaveBeenCalled();
    expect(mockRequireUserAiPrefs).not.toHaveBeenCalled();
    const sent = JSON.stringify((platform.sendMessage as ReturnType<typeof mock>).mock.calls);
    expect(sent).toContain('archon doctor');
  });

  test("nudges once per conversation (not per message) when tier 'large' falls back", async () => {
    // 'unknownprov' has no built-in tier defaults; config sets only `small`,
    // so the chat's 'large' request resolves via the fallback chain. A distinct
    // conversation id keeps the module-level dedup Set isolated from other tests.
    const nudgeConversation = makeConversation({
      id: 'conv-nudge-dedup',
      platform_conversation_id: 'conv-nudge-dedup',
      ai_assistant_type: 'unknownprov',
    });
    mockGetOrCreateConversation.mockImplementation(() => Promise.resolve(nudgeConversation));
    mockLoadConfig.mockImplementation(() =>
      Promise.resolve(
        makeConfig({
          assistants: { claude: {}, codex: {} },
          envVars: {},
          tiers: { small: { provider: 'claude', model: 'haiku' } },
        })
      )
    );

    try {
      const platform = makePlatform();
      await handleMessage(platform, 'conv-nudge-dedup', 'Hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });
      await handleMessage(platform, 'conv-nudge-dedup', 'Hello again', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      const sendCalls = (platform.sendMessage as ReturnType<typeof mock>).mock.calls as unknown as [
        string,
        string,
      ][];
      const nudges = sendCalls.filter(c => c[1].includes("tier 'large' isn't configured"));
      // Review C1: exactly ONE nudge across BOTH messages — per-conversation dedup.
      expect(nudges.length).toBe(1);
      expect(nudges[0]?.[1]).toContain("'small' preset");
      // Non-blocking: both chat turns still went to the AI.
      expect(mockSendQuery.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      mockGetOrCreateConversation.mockImplementation(() => Promise.resolve(makeConversation()));
      mockLoadConfig.mockImplementation(() => Promise.resolve(makeConfig()));
    }
  });

  test("no nudge when the user's own 'large' tier satisfies the request", async () => {
    // Provider with no built-in defaults + only the USER's large tier set:
    // exact match through the per-user layer → no fallback, no nudge.
    mockGetOrCreateConversation.mockReturnValueOnce(
      Promise.resolve(
        makeConversation({
          id: 'conv-user-large',
          platform_conversation_id: 'conv-user-large',
          ai_assistant_type: 'unknownprov',
          user_id: 'user-9',
        } as Partial<Conversation>)
      )
    );
    mockRequireUserAiPrefs.mockImplementation(async () => ({
      tiers: { large: { provider: 'claude', model: 'opus' } },
    }));

    const platform = makePlatform();
    await handleMessage(platform, 'conv-user-large', 'Hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    const sendCalls = (platform.sendMessage as ReturnType<typeof mock>).mock.calls as unknown as [
      string,
      string,
    ][];
    expect(sendCalls.some(c => c[1].includes("isn't configured"))).toBe(false);
    const requestOptions = mockSendQuery.mock.calls[0][3] as Record<string, unknown>;
    expect(requestOptions.model).toBe('opus');
  });
});

// ─── resolveChatModelRequest (#1998): per-user default chat model ─────────────

describe('resolveChatModelRequest', () => {
  // Minimal MergedConfig slice: both built-in providers present (AssistantDefaults).
  const emptyConfig = { assistants: { claude: {}, codex: {} }, tiers: undefined };

  test('no user prefs and no install model → plain built-in large tier (solo path unchanged)', () => {
    const profile = buildAiProfile('claude');
    const req = resolveChatModelRequest(profile, 'claude', {}, emptyConfig);
    expect(req.provider).toBe('claude');
    expect(req.model).toBe('opus');
    expect(req.matchedTier).toBe('large');
  });

  test('user default_model replaces the large-tier lookup when the provider matches', () => {
    const profile = buildAiProfile('claude');
    const req = resolveChatModelRequest(
      profile,
      'claude',
      { defaultProvider: 'claude', defaultModel: 'sonnet' },
      emptyConfig
    );
    expect(req.provider).toBe('claude');
    expect(req.model).toBe('sonnet');
    expect(req.matchedTier).toBeUndefined(); // literal path — no tier nudge
  });

  test('user default_model is IGNORED when the effective provider differs (stale pin guard)', () => {
    // e.g. degraded profile reset the provider to the conversation's assistant.
    const profile = buildAiProfile('codex');
    const req = resolveChatModelRequest(
      profile,
      'codex',
      { defaultProvider: 'claude', defaultModel: 'sonnet' },
      emptyConfig
    );
    expect(req.provider).toBe('codex');
    expect(req.model).toBe(profile.aliases.large?.model); // built-in codex large tier
    expect(req.matchedTier).toBe('large');
  });

  test('user default_model set without default_provider is ignored', () => {
    const profile = buildAiProfile('claude');
    const req = resolveChatModelRequest(profile, 'claude', { defaultModel: 'sonnet' }, emptyConfig);
    expect(req.model).toBe('opus');
  });

  test('user default_model can be an @alias (resolved through the profile)', () => {
    const profile = buildAiProfile('claude', {
      userAliases: { '@fast': { provider: 'codex', model: 'gpt-5.5', effort: 'low' } },
    });
    const req = resolveChatModelRequest(
      profile,
      'claude',
      { defaultProvider: 'claude', defaultModel: '@fast' },
      emptyConfig
    );
    expect(req.provider).toBe('codex');
    expect(req.model).toBe('gpt-5.5');
  });

  test('an unresolvable default_model ref refuses without putting the pin in the log', () => {
    let error: unknown;
    try {
      resolveChatModelRequest(
        buildAiProfile('claude'),
        'claude',
        { defaultProvider: 'claude', defaultModel: '@private-pin' },
        emptyConfig
      );
    } catch (caught) {
      error = caught;
    }
    if (!(error instanceof UserAiPrefsError)) throw new Error('expected a refusal');
    expect(error.fix).toContain('archon ai default');
    const logged = JSON.stringify(serializeLoggedError(error));
    expect(logged).toContain('UserAiPrefsError');
    expect(logged).not.toContain('private-pin');
  });

  test('an unusable stored default refuses a model pin and an unbound tier, not a bound one', () => {
    const unusableDefault = new UserAiPrefsError('default provider or model', new Error('x'));
    const chat = (prefs: UserAiPrefs) => {
      const stored = { ...prefs, unusableDefault };
      const profile = buildBaseAiProfile(stored, { assistant: 'claude' });
      return resolveChatModelRequest(profile, 'claude', stored, emptyConfig);
    };
    const tiers = { large: { provider: 'codex', model: 'gpt-5.5' } };
    expect(() => chat({})).toThrow(unusableDefault);
    expect(() => chat({ tiers, defaultModel: 'm' })).toThrow(unusableDefault);
    expect(chat({ tiers })).toMatchObject(tiers.large);
  });

  test('install assistants.<p>.model outranks the BUILT-IN large tier default', () => {
    const profile = buildAiProfile('claude');
    const req = resolveChatModelRequest(
      profile,
      'claude',
      {},
      {
        assistants: { claude: { model: 'sonnet' }, codex: {} },
        tiers: undefined,
      }
    );
    expect(req.provider).toBe('claude');
    expect(req.model).toBe('sonnet');
  });

  test('install assistants.<p>.model as a ref resolves as it does for a workflow node', () => {
    const profile = buildAiProfile('claude', {
      globalAliases: { '@fast': { provider: 'codex', model: 'gpt-5.5' } },
    });
    const chat = (model: string) =>
      resolveChatModelRequest(
        profile,
        'claude',
        {},
        {
          assistants: { claude: { model }, codex: {} },
          tiers: undefined,
        }
      );
    expect(chat('@fast')).toMatchObject({ provider: 'codex', model: 'gpt-5.5' });
    let refusal = '';
    try {
      resolveInstallModel(profile, 'claude', '@missing');
    } catch (error) {
      refusal = (error as Error).message;
    }
    expect(refusal).toContain('@missing');
    expect(() => chat('@missing')).toThrow(refusal);
  });

  test('a CONFIGURED large tier beats install assistants.<p>.model', () => {
    const tiers = { large: { provider: 'claude', model: 'claude-opus-4-7' } };
    const profile = buildAiProfile('claude', { repoTiers: tiers });
    const req = resolveChatModelRequest(
      profile,
      'claude',
      {},
      {
        assistants: { claude: { model: 'sonnet' }, codex: {} },
        tiers,
      }
    );
    expect(req.model).toBe('claude-opus-4-7');
  });

  test('a per-user large tier beats install assistants.<p>.model', () => {
    const userTiers = { large: { provider: 'claude', model: 'haiku' } };
    const profile = buildAiProfile('claude', { userTiers });
    const req = resolveChatModelRequest(
      profile,
      'claude',
      { tiers: userTiers },
      {
        assistants: { claude: { model: 'sonnet' }, codex: {} },
        tiers: undefined,
      }
    );
    expect(req.model).toBe('haiku');
  });

  test("assistants.<p>.model of 'inherit' is skipped (means SDK default, not a model)", () => {
    const profile = buildAiProfile('claude');
    const req = resolveChatModelRequest(
      profile,
      'claude',
      {},
      {
        assistants: { claude: { model: 'inherit' }, codex: {} },
        tiers: undefined,
      }
    );
    expect(req.model).toBe('opus');
  });

  test('user default_model outranks a configured large tier (highest layer)', () => {
    const tiers = { large: { provider: 'claude', model: 'claude-opus-4-7' } };
    const profile = buildAiProfile('claude', { repoTiers: tiers });
    const req = resolveChatModelRequest(
      profile,
      'claude',
      { defaultProvider: 'claude', defaultModel: 'sonnet' },
      { assistants: { claude: {}, codex: {} }, tiers }
    );
    expect(req.model).toBe('sonnet');
  });

  describe('provider without built-in tier defaults and no tier configured (pi)', () => {
    const piConfig = (model?: string) => ({
      assistants: { claude: {}, codex: {}, pi: model === undefined ? {} : { model } },
      tiers: undefined,
    });
    const thrownBy = (fn: () => unknown): Error => {
      try {
        fn();
      } catch (err) {
        return err as Error;
      }
      throw new Error('expected a throw');
    };

    // Tiers are the one contract chat resolves through (#3007): the install model never
    // stands in for a missing tier, whether it is concrete, 'inherit' or unset.
    test.each([['litellm/qwen3.6-chat'], ['inherit'], [undefined]])(
      'chat raises the tier error naming large, chat and Settings (install model %p)',
      model => {
        const err = thrownBy(() =>
          resolveChatModelRequest(buildAiProfile('pi'), 'pi', {}, piConfig(model))
        );
        expect(err).toBeInstanceOf(TierResolutionError);
        expect(err.message).toContain("'large' model tier (used for chat)");
      }
    );

    test.each([['litellm/qwen3.6-chat'], ['inherit'], [undefined]])(
      'titles raise the tier error naming small, titles and Settings (install model %p)',
      model => {
        const err = thrownBy(() =>
          titleRequestOptions(buildAiProfile('pi'), 'pi', piConfig(model))
        );
        expect(err).toBeInstanceOf(TierResolutionError);
        expect(err.message).toContain("'small' model tier (used for conversation titles)");
      }
    );

    test('a configured tier resolves as before', () => {
      const tiers = { large: { provider: 'pi', model: 'ollama/qwen3-coder:480b' } };
      const profile = buildAiProfile('pi', { repoTiers: tiers });
      const req = resolveChatModelRequest(profile, 'pi', {}, { ...piConfig(), tiers });
      expect(req.model).toBe('ollama/qwen3-coder:480b');
      expect(req.matchedTier).toBe('large');
    });
  });
});

// ─── resolveTitleRequest (#1855): small-tier title generation ────────────────

describe('resolveTitleRequest', () => {
  beforeEach(() => {
    mockLoadConfig.mockReset();
    mockLoadConfig.mockImplementation(() =>
      Promise.resolve(
        makeConfig({
          assistants: { claude: {}, codex: { model: 'gpt-5.3-codex' } },
          envVars: {},
        })
      )
    );
    mockRequireUserAiPrefs.mockReset();
    mockRequireUserAiPrefs.mockImplementation(async () => ({}));
  });

  test('resolves the built-in codex small tier instead of the raw config-default model', async () => {
    const req = await resolveTitleRequest('codex');

    expect(req?.provider).toBe('codex');
    // Built-in codex small tier — NOT the (ChatGPT-plan-unsupported) assistants default.
    expect(req?.options.model).toBe(buildAiProfile('codex').aliases.small?.model);
    expect(req?.options.assistantConfig).toEqual({ model: 'gpt-5.3-codex' });
    // Built-in tiers carry no effort — the provider's default reasoning applies.
    expect(req?.options.nodeConfig).toBeUndefined();
  });

  // #2556: preset effort rides the one nodeConfig channel on every provider.
  // Built-in tiers no longer carry effort, so the pin uses a configured tier.
  test('a configured tier effort rides nodeConfig (#2556)', async () => {
    mockLoadConfig.mockResolvedValueOnce(
      makeConfig({
        assistants: { claude: {}, codex: { model: 'gpt-5.3-codex' } },
        tiers: { small: { provider: 'codex', model: 'test-small-model', effort: 'minimal' } },
        envVars: {},
      })
    );

    const req = await resolveTitleRequest('codex');

    expect(req?.options.model).toBe('test-small-model');
    expect(req?.options.nodeConfig).toEqual({ effort: 'minimal' });
  });

  // The chat half of the shared `resolvePresetEffort` gate (#2556). Chat and the
  // DAG executor must agree on when a preset's effort is dropped, or the same
  // tier means different depths in a workflow and in a chat turn — so the
  // rejection is pinned on both sides, not just the acceptance.
  test('drops a tier effort when the resolved provider has no reasoning control', async () => {
    mockLoadConfig.mockResolvedValueOnce(
      makeConfig({
        assistants: { claude: {}, codex: { model: 'gpt-5.3-codex' } },
        tiers: { small: { provider: 'codex', model: 'test-small-model', effort: 'minimal' } },
        envVars: {},
      })
    );
    const providers = await import('@archon/providers');
    const capsMock = providers.getProviderCapabilities as ReturnType<typeof mock>;
    capsMock.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS, effortControl: false });

    try {
      const req = await resolveTitleRequest('codex');

      expect(req?.options.model).toBe('test-small-model');
      // The tier still selects the model; only its effort is dropped, and it is
      // not quietly written onto the other channel either.
      expect(req?.options.nodeConfig?.effort).toBeUndefined();
      expect(req?.options.assistantConfig).toEqual({ model: 'gpt-5.3-codex' });
    } finally {
      capsMock.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS });
    }
  });

  test('a configured small tier wins (including a provider switch)', async () => {
    mockLoadConfig.mockResolvedValueOnce(
      makeConfig({
        assistants: { claude: {}, codex: { model: 'gpt-5.3-codex' } },
        tiers: { small: { provider: 'claude', model: 'haiku' } },
        envVars: {},
      })
    );

    const req = await resolveTitleRequest('codex');

    expect(req?.provider).toBe('claude');
    expect(req?.options.model).toBe('haiku');
    expect(req?.options.assistantConfig).toEqual({});
  });

  test('per-user small tier participates when a userId is available', async () => {
    mockRequireUserAiPrefs.mockResolvedValueOnce({
      tiers: { small: { provider: 'codex', model: 'gpt-5.4-mini' } },
    });

    const req = await resolveTitleRequest('codex', 'user-1');

    expect(req?.provider).toBe('codex');
    expect(req?.options.model).toBe('gpt-5.4-mini');
  });

  test("a repo path loads that repo's tiers", async () => {
    mockLoadConfig.mockImplementationOnce((path?: string) =>
      Promise.resolve(
        makeConfig(
          path === '/repos/test-repo'
            ? {
                tiers: { small: { provider: 'claude', model: 'haiku' } },
                assistants: { claude: {}, codex: {} },
                envVars: {},
              }
            : {}
        )
      )
    );

    const req = await resolveTitleRequest('codex', undefined, '/repos/test-repo');

    expect(req?.provider).toBe('claude');
    expect(req?.options.model).toBe('haiku');
  });

  test('per-user default provider rebases the built-in tier defaults', async () => {
    mockRequireUserAiPrefs.mockResolvedValueOnce({ defaultProvider: 'claude' });

    const req = await resolveTitleRequest('codex', 'user-1');

    expect(req?.provider).toBe('claude');
    expect(req?.options.model).toBe('haiku');
  });

  test('preferences that cannot be used skip the title instead of using the install model', async () => {
    mockRequireUserAiPrefs.mockRejectedValueOnce(new Error('db down'));
    expect(await resolveTitleRequest('codex', 'user-1')).toBeUndefined();
  });

  test('NEVER throws — config load failure falls back to the bare legacy request', async () => {
    mockLoadConfig.mockRejectedValueOnce(new Error('config exploded'));

    const req = await resolveTitleRequest('codex', 'user-1');

    expect(req).toEqual({ provider: 'codex', options: {} });
  });
});

// ─── What a message asks of the turn's provider and of the title's ──────────

describe('settings, tiers and title of a chat turn', () => {
  // The operator's own override would replace the title model these cases choose.
  const titleModelOverride = process.env.TITLE_GENERATION_MODEL;
  afterEach(() => {
    if (titleModelOverride !== undefined) process.env.TITLE_GENERATION_MODEL = titleModelOverride;
  });

  beforeEach(() => {
    delete process.env.TITLE_GENERATION_MODEL;
    resetDispatchMocks();
    mockGetOrCreateConversation.mockResolvedValue(makeConversation({ title: null }));
    mockLoadConfig.mockReset();
    mockLoadConfig.mockImplementation(() => Promise.resolve(makeConfig()));
    mockRequireUserAiPrefs.mockReset();
    mockRequireUserAiPrefs.mockImplementation(async () => ({}));
    mockSendQuery.mockClear();
    mockGetAgentProvider.mockClear();
    mockGenerateAndSetTitle.mockClear();
  });

  const send = (message: string) =>
    handleMessage(makePlatform(), 'conv-1', message, {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

  test.each([
    { assistant: 'claude', settings: { settingSources: ['project', 'user'] } },
    { assistant: 'codex', settings: { model: 'inherit' } },
  ])('a $assistant turn gets only its own settings', async ({ assistant, settings }) => {
    mockGetOrCreateConversation.mockResolvedValue(
      makeConversation({ ai_assistant_type: assistant })
    );
    mockLoadConfig.mockResolvedValue(
      makeConfig({
        assistants: {
          claude: { settingSources: ['project', 'user'] },
          codex: { model: 'inherit' },
        },
      })
    );

    await send('hello');

    expect(mockSendQuery.mock.calls[0]?.[3]?.assistantConfig).toEqual(settings);
  });

  test("the repository's tiers and settings reach the turn and its title", async () => {
    const repository = makeCodebase();
    mockGetOrCreateConversation.mockResolvedValue(
      makeConversation({ title: null, codebase_id: repository.id })
    );
    mockGetCodebase.mockResolvedValue(repository);
    mockListCodebaseClaims.mockResolvedValueOnce([repository]);
    mockLoadConfig.mockImplementation(async cwd =>
      makeConfig(
        cwd === repository.default_cwd
          ? {
              assistants: {
                claude: { settingSources: ['project', 'user'] },
                codex: { model: 'inherit' },
              },
              tiers: {
                large: { provider: 'codex', model: 'gpt-5.5', effort: 'high' },
                small: { provider: 'claude', model: 'sonnet', effort: 'low' },
              },
            }
          : {}
      )
    );

    await send('hello');

    expect(mockGetAgentProvider).toHaveBeenCalledWith('codex');
    expect(mockSendQuery.mock.calls[0]?.[3]).toMatchObject({
      model: 'gpt-5.5',
      assistantConfig: { model: 'inherit' },
      nodeConfig: { effort: 'high' },
    });
    expect(mockGenerateAndSetTitle).toHaveBeenCalledWith(
      'conv-1-db',
      'hello',
      'claude',
      repository.default_cwd,
      undefined,
      expect.objectContaining({
        model: 'sonnet',
        assistantConfig: { settingSources: ['project', 'user'] },
        nodeConfig: { effort: 'low' },
      })
    );
  });

  test('an untitled conversation gets one title request', async () => {
    await send('Hello world');

    expect(mockGenerateAndSetTitle).toHaveBeenCalledTimes(1);
    expect(mockGenerateAndSetTitle).toHaveBeenCalledWith(
      'conv-1-db',
      'Hello world',
      'claude',
      '/home/test/.archon/workspaces',
      undefined,
      expect.objectContaining({ model: 'haiku', assistantConfig: {} })
    );
  });

  // `/status` is answered before the title rule; only an unknown command reaches it.
  test.each([
    { message: '/status', title: null },
    { message: '/unknown-command', title: null },
    { message: 'Hello world', title: 'Existing title' },
  ])('"$message" with title $title requests no title', async ({ message, title }) => {
    mockGetOrCreateConversation.mockResolvedValue(makeConversation({ title }));

    await send(message);

    expect(mockGenerateAndSetTitle).not.toHaveBeenCalled();
  });
});
