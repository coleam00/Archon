import {
  mockLogger,
  mockCreateAgentSession,
  fileCreds,
  runtimeOverrides,
  mockSetRuntimeApiKey,
  mockGetAuth,
  mockModelRegistryConstruct,
  mockModelRuntimeCreate,
  consume,
  resetScript,
  scriptedAgentEnd,
  mockStreamSimple,
  mockPrompt,
  capturedListener,
  createMockSessionResult,
  createMockModel,
} from './provider-test-fixture';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { describe, expect, test } from 'bun:test';
import type { UserCredential } from '@archon/provider-contract';
import { PiProvider } from './provider';
describe('PiProvider auth', () => {
  test('logs credential hint when Pi provider id is unknown AND no creds available', async () => {
    // No env var, no auth.json entry → log hint, but continue, to support custom providers that don't use credentials or that use non-Pi means of providing credentials.
    resetScript(scriptedAgentEnd());
    const { error } = await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'unknownprovider/some-model',
      })
    );

    expect(error).toBeUndefined();
    expect(mockLogger.info).toHaveBeenCalledWith(
      {
        piProvider: 'unknownprovider',
      },
      'pi.auth_missing'
    );
    expect(mockCreateAgentSession).toHaveBeenCalledTimes(1);
  });

  test('new ModelRegistry receives the ModelRuntime instance', async () => {
    // pi 0.84.0+: ModelRegistry is now a class constructed from a ModelRuntime
    // (the pre-0.84 `ModelRegistry.create(authStorage)` factory is gone). The
    // runtime the registry wraps is the same one we built with `setRuntimeApiKey`
    // calls and the same one createAgentSession uses to resolve auth on send.
    process.env.GEMINI_API_KEY = 'sk-test';
    resetScript(scriptedAgentEnd());

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
      })
    );

    expect(mockModelRuntimeCreate).toHaveBeenCalledTimes(1);
    expect(mockModelRegistryConstruct).toHaveBeenCalledTimes(1);
    // The runtime passed to the registry constructor is the resolved value
    // of the Promise returned by ModelRuntime.create (the wrapper awaits it
    // before constructing the registry, per the new SDK contract).
    const runtimeInstance = await mockModelRuntimeCreate.mock.results[0]?.value;
    expect(mockModelRegistryConstruct).toHaveBeenCalledWith(runtimeInstance);
  });

  const anthropicKey: UserCredential = { vendor: 'anthropic', kind: 'api_key', key: 'user-key' };
  const chatGptGrant = {
    access: 'user-access',
    refresh: 'user-refresh',
    expires: 4_102_444_800_000,
    accountId: 'acct',
  };

  test('delivered credentials authenticate Pi from an in-memory store, never a file or env', async () => {
    fileCreds.anthropic = { type: 'oauth' };
    resetScript(scriptedAgentEnd());

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'anthropic/claude-haiku-4-5',
        userCredentials: [anthropicKey],
      })
    );

    const options = mockModelRuntimeCreate.mock.calls[0]?.[0];
    expect(Object.keys(options ?? {})).toEqual(['credentials']);
    expect(await options?.credentials?.read('anthropic')).toEqual({
      type: 'api_key',
      key: 'user-key',
    });
  });

  test("a ChatGPT subscription runs on Pi's openai-codex backend", async () => {
    resetScript(scriptedAgentEnd());
    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'openai-codex/gpt-5.5',
        userCredentials: [{ vendor: 'openai', kind: 'oauth', grant: chatGptGrant }],
      })
    );
    const credentials = mockModelRuntimeCreate.mock.calls[0]?.[0]?.credentials;
    expect(await credentials?.read('openai-codex')).toEqual({ type: 'oauth', ...chatGptGrant });
    expect(await credentials?.read('openai')).toBeUndefined();
  });

  test('a Copilot subscription and a backend key land under their vendor ids', async () => {
    resetScript(scriptedAgentEnd());
    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'github-copilot/gpt-5',
        userCredentials: [
          { vendor: 'github-copilot', kind: 'oauth', grant: { access: 'cop', refresh: 'gh' } },
          { vendor: 'openrouter', kind: 'api_key', key: 'or-key' },
        ],
      })
    );
    const credentials = mockModelRuntimeCreate.mock.calls[0]?.[0]?.credentials;
    expect(await credentials?.list()).toEqual([
      { providerId: 'github-copilot', type: 'oauth' },
      { providerId: 'openrouter', type: 'api_key' },
    ]);
  });

  test('a turn on a backend its delivered subscription does not serve is refused, not run on the host login', async () => {
    fileCreds.openai = { type: 'oauth' };
    resetScript(scriptedAgentEnd());
    const { failure } = await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'openai/gpt-5.5',
        userCredentials: [{ vendor: 'openai', kind: 'oauth', grant: chatGptGrant }],
      })
    );
    expect(failure?.class).toBe('misconfigured');
    expect(failure?.evidence).toContain('openai-codex');
    expect(JSON.stringify(failure)).not.toContain('user-access');
    expect(JSON.stringify(failure)).not.toContain('user-refresh');
    expect(mockModelRuntimeCreate).not.toHaveBeenCalled();
  });

  test('delivered credentials outrank competing host and request API keys', async () => {
    fileCreds.anthropic = { type: 'oauth' };
    process.env.ANTHROPIC_API_KEY = 'host-key';
    resetScript(scriptedAgentEnd());
    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'anthropic/claude-haiku-4-5',
        env: { ANTHROPIC_API_KEY: 'project-key' },
        userCredentials: [anthropicKey],
      })
    );
    expect(mockModelRuntimeCreate.mock.calls[0]?.[0]?.credentials).toBeDefined();
    expect(mockSetRuntimeApiKey).not.toHaveBeenCalled();
  });

  test('a backend error that echoes a delivered key is masked before Pi sees it', async () => {
    const secret = 'sk-delivered-echo-5d1e';
    // The backend answers both attempts with an error that quotes the key it was sent.
    mockStreamSimple.mockImplementation(model => {
      const stream = createAssistantMessageEventStream();
      const error: AssistantMessage = {
        ...(scriptedAgentEnd()[0] as { messages: AssistantMessage[] }).messages[0],
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: 'error',
        errorMessage: `503 service unavailable: key ${secret} is throttled`,
      };
      stream.push({ type: 'error', reason: 'error', error });
      return stream;
    });
    // Pi's session calls the backend through the runtime it was given: once for an
    // attempt it retries, once for the attempt that ends the turn.
    let runtime: ModelRuntime | undefined;
    mockCreateAgentSession.mockImplementationOnce(async options => {
      runtime = options?.modelRuntime;
      return createMockSessionResult();
    });
    mockPrompt.mockImplementationOnce(async () => {
      const call = async (): Promise<AssistantMessage> =>
        (runtime as ModelRuntime)
          .streamSimple(createMockModel('anthropic', 'claude-haiku-4-5'), { messages: [] })
          .result();
      const retried = await call();
      capturedListener?.({
        type: 'auto_retry_start',
        attempt: 1,
        maxAttempts: 1,
        delayMs: 0,
        errorMessage: retried.errorMessage ?? '',
      });
      const final = await call();
      capturedListener?.({ type: 'agent_end', willRetry: false, messages: [final] });
    });
    fileCreds.anthropic = { type: 'api_key' };
    const { chunks, failure } = await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'anthropic/claude-haiku-4-5',
        userCredentials: [{ vendor: 'anthropic', kind: 'api_key', key: secret }],
      })
    );
    expect(mockStreamSimple).toHaveBeenCalledTimes(2);
    expect(chunks).toContainEqual({
      type: 'warning',
      code: 'pi.auto_retry',
      message: 'retry 1/1: 503 service unavailable: key [REDACTED] is throttled',
    });
    // The failure keeps the status text its class is read from.
    expect(failure).toEqual({
      class: 'transient',
      evidence: '503 service unavailable: key [REDACTED] is throttled',
    });
    expect(chunks.find(chunk => (chunk as { type: string }).type === 'result')).toMatchObject({
      errors: ['503 service unavailable: key [REDACTED] is throttled'],
    });
    expect(JSON.stringify(chunks)).not.toContain(secret);
    expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain(secret);
  });

  test('a thrown SDK error that echoes a delivered key is redacted in the failure', async () => {
    const secret = 'sk-delivered-throw-8c2a';
    mockModelRuntimeCreate.mockImplementationOnce(async () => {
      throw new Error(`rejected credential ${secret}`);
    });
    const { failure } = await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'openrouter/m1',
        userCredentials: [{ vendor: 'openrouter', kind: 'api_key', key: secret }],
      })
    );
    expect(failure?.evidence).toContain('rejected credential [REDACTED]');
    expect(failure?.evidence).not.toContain(secret);
    // The diagnostic is logged, and neither its message nor any stack it carries holds
    // the credential.
    const logged = mockLogger.error.mock.calls.filter(
      call => call[1] === 'pi.auth_storage_init_failed'
    );
    expect(logged).toHaveLength(1);
    expect(JSON.stringify(logged[0]?.[0])).toContain('rejected credential [REDACTED]');
    expect(
      JSON.stringify(logged, (_key, value: unknown) =>
        value instanceof Error ? { message: value.message, stack: value.stack } : value
      )
    ).not.toContain(secret);
  });

  test("credentials for another backend leave Pi on the user's own auth.json", async () => {
    fileCreds.anthropic = { type: 'oauth' };
    resetScript(scriptedAgentEnd());
    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'anthropic/claude-haiku-4-5',
        userCredentials: [{ vendor: 'openrouter', kind: 'api_key', key: 'other' }],
      })
    );
    expect(mockModelRuntimeCreate).toHaveBeenCalledWith({});
  });

  test('ModelRuntime.create() throwing surfaces a contextualized error', async () => {
    // ModelRuntime.create() reads the auth.json from disk and can throw on
    // malformed JSON or filesystem errors. Wrap with try/catch and surface a
    // Pi-framed error so operators see the cause rather than a raw SDK stack
    // trace.
    mockModelRuntimeCreate.mockImplementationOnce(async () => {
      throw new Error('Unexpected token } in JSON at position 42');
    });

    const { failure } = await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
      })
    );

    expect(failure?.class).toBe('unknown');
    expect(failure?.evidence).toContain('Pi auth storage init failed');
    expect(failure?.evidence).toContain('Unexpected token');
    expect(failure?.evidence).toContain('~/.pi/agent/auth.json');
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ piProvider: 'google' }),
      'pi.auth_storage_init_failed'
    );
  });

  test('reports a failure when env var missing AND auth.json has no entry', async () => {
    // GEMINI_API_KEY not set (beforeEach deletes it), fileCreds empty
    const { failure } = await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
      })
    );
    expect(failure?.class).toBe('auth');
    expect(failure?.evidence).toContain('no credentials for provider');
    expect(failure?.evidence).toContain('GEMINI_API_KEY');
    expect(failure?.evidence).toContain('/login');
  });

  test('uses OAuth credential from ~/.pi/agent/auth.json when no env var set', async () => {
    // Simulate user running `pi /login` → auth.json has OAuth entry
    fileCreds.anthropic = { type: 'oauth' };
    resetScript(scriptedAgentEnd());

    const { error } = await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'anthropic/claude-haiku-4-5',
      })
    );
    expect(error).toBeUndefined();
    // Runtime override NOT set — no env var present — so Pi's getAuth
    // resolves through the OAuth code path.
    expect(mockSetRuntimeApiKey).not.toHaveBeenCalled();
    expect(mockGetAuth).toHaveBeenCalledWith('anthropic', { signal: undefined });
  });

  test('a configured login that resolves to nothing names no env var the provider lacks', async () => {
    fileCreds['local-oauth'] = { type: 'oauth' };
    mockGetAuth.mockImplementationOnce(async () => undefined);
    resetScript(scriptedAgentEnd());

    const { failure } = await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, { model: 'local-oauth/model' })
    );

    expect(failure?.class).toBe('auth');
    expect(failure?.evidence).toContain("no credentials for provider 'local-oauth'");
    expect(failure?.evidence).not.toContain('undefined');
  });

  test('a Pi turn on an Anthropic model with only an Archon-delivered subscription fails before the session starts and names provider: claude', async () => {
    resetScript(scriptedAgentEnd());

    // The env bag chat delivery built from a stored Claude subscription.
    const { failure } = await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'anthropic/claude-haiku-4-5',
        env: {
          CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-delivered',
          ANTHROPIC_OAUTH_TOKEN: 'sk-ant-oat01-delivered',
        },
      })
    );

    expect(failure?.class).toBe('auth');
    expect(failure?.evidence).toContain('provider: claude');
    expect(failure?.evidence).toContain('ANTHROPIC_API_KEY');
    expect(failure?.evidence).not.toContain('sk-ant-oat01-delivered');
    expect(mockSetRuntimeApiKey).not.toHaveBeenCalled();
    expect(mockCreateAgentSession).not.toHaveBeenCalled();
  });

  test('request env (codebase env vars) overrides process.env via setRuntimeApiKey', async () => {
    process.env.GEMINI_API_KEY = 'from-process-env';
    resetScript(scriptedAgentEnd());

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'google/gemini-2.5-pro',
        env: { GEMINI_API_KEY: 'from-request-env' },
      })
    );

    expect(mockSetRuntimeApiKey).toHaveBeenCalledWith('google', 'from-request-env');
    // Runtime override is priority #1 in Pi's resolution chain, so getApiKey
    // returns 'from-request-env' (via our mock's runtimeOverrides map).
    expect(runtimeOverrides.google).toBe('from-request-env');
  });

  test('env var overrides auth.json api_key entry', async () => {
    // Both present: env var wins (mirrors Pi's resolution priority)
    fileCreds.anthropic = { type: 'api_key', key: 'from-auth-json' };
    process.env.ANTHROPIC_API_KEY = 'from-env';
    resetScript(scriptedAgentEnd());

    await consume(
      new PiProvider().sendQuery('hi', '/tmp', undefined, {
        model: 'anthropic/claude-haiku-4-5',
      })
    );
    expect(mockSetRuntimeApiKey).toHaveBeenCalledWith('anthropic', 'from-env');
  });
});
