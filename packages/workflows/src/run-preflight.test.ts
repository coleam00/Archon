// @archon-test-isolated
import { getArchonConfigPath } from '@archon/paths/archon-paths';
import { providerRegistry } from '@archon/providers';
import { readRecordedRunDefaults } from '@archon/providers/recorded-config';
import { beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';
import type {
  CredentialStatus,
  ProviderDefaultsMap,
  ProviderModelCatalog,
} from '@archon/provider-contract';
import type {
  ClaudeProviderDefaults,
  CodexProviderDefaults,
  IAgentProvider,
} from '@archon/providers/types';
import type { RunCredentialSelection, WorkflowConfig } from './deps';
import type { WorkflowRun } from './schemas';
import { buildBaseAiProfile, UserAiPrefsError } from './base-ai-profile';
import { makeTestResolvedWorkflow, makeTestComposedWorkflow, makeTestWorkflow } from './test-utils';
import {
  prepareRunAiConfiguration,
  assertRunCredentials,
  resolveDryRunAiProfile,
  type InconclusiveCredentialCheck,
  WorkflowCredentialPreflightError,
} from './run-preflight';
import { RunModelPresetValidationError } from './model-validation';

beforeAll(() => {
  registerBuiltinProviders();
  registerCommunityProviders();
});
const config: WorkflowConfig = {
  assistant: 'claude',
  assistants: { claude: {}, codex: {}, pi: { model: 'anthropic/sonnet' } },
  commands: {},
};
function fixture(status: CredentialStatus = { state: 'not_checked', source: 'native' }) {
  const checkCredential = mock<IAgentProvider['checkCredential']>(async () => status);
  const provider: IAgentProvider = {
    checkCredential,
    listModels: async () => ({ state: 'unsupported' }),
    getType: () => 'claude',
    getCapabilities: () => ({
      backgroundWork: 'unobserved',
      sessionResume: false,
      mcp: false,
      hooks: false,
      skills: false,
      plugins: false,
      agents: false,
      toolRestrictions: false,
      structuredOutput: false,
      envInjection: true,
      costControl: false,
      costReporting: false,
      effortControl: false,
      fallbackModel: false,
      sandbox: false,
      settingSources: false,
      nativeTools: false,
      containerExec: false,
      requiresAllPropertiesRequired: false,
    }),
    async *sendQuery() {},
  };
  const selectRunCredential = mock(
    async (_codebaseId: string | undefined, _vendor: string): Promise<RunCredentialSelection> => ({
      state: 'native',
    })
  );
  return {
    checkCredential,
    provider,
    deps: {
      providers: providerRegistry,
      readRecordedProviderDefaults: readRecordedRunDefaults,
      loadConfig: mock(async () => structuredClone(config)),
      store: { getCodebaseEnvVars: mock(async () => ({ DB_SETTING: 'db' })) },
      getAgentProvider: mock(() => provider),
      selectRunCredential,
    },
  };
}

/** The install default `work`, unless a test names another credential. */
function stored(
  getStatus: () => Promise<CredentialStatus>,
  kind: 'api_key' | 'oauth' = 'api_key'
): RunCredentialSelection {
  return { state: 'stored', name: 'work', scope: 'install', kind, getStatus };
}

describe('run credential preflight', () => {
  test('enumerates actual aliases, loop scopes and conditional nodes, excluding coordination nodes', async () => {
    const workflow = makeTestResolvedWorkflow({
      name: 'graph',
      nodes: [
        { id: 'shell', bash: 'true' },
        { id: 'a', prompt: 'a', model: '@other' },
        { id: 'b', prompt: 'b', model: '@other', when: '$a.output == false' },
        {
          id: 'group',
          provider: 'pi',
          model: 'openai/gpt',
          loop: {
            max_iterations: 2,
            until_bash: 'true',
            nodes: [
              { id: 'inner', prompt: 'c' },
              {
                id: 'nested',
                provider: 'claude',
                loop: {
                  max_iterations: 2,
                  until_bash: 'true',
                  nodes: [{ id: 'leaf', prompt: 'd' }],
                },
              },
            ],
          },
        },
        { id: 'child', workflow: 'child' },
      ],
    });
    const { deps } = fixture();
    deps.loadConfig.mockResolvedValue({
      ...config,
      aliases: { '@other': { provider: 'codex', model: 'gpt' } },
    });
    const prepared = await prepareRunAiConfiguration(deps, workflow, '/project');
    expect(prepared.requirements).toEqual([
      { provider: 'codex', model: 'gpt', vendor: 'openai' },
      { provider: 'pi', model: 'openai/gpt', vendor: 'openai' },
      { provider: 'claude', model: undefined, vendor: 'anthropic' },
    ]);
  });

  test('composition preserves the included provider and deterministic graphs make no checks', async () => {
    const composed = makeTestComposedWorkflow(
      [
        makeTestWorkflow({
          name: 'child',
          provider: 'codex',
          nodes: [{ id: 'ai', prompt: 'run' }],
        }),
        makeTestWorkflow({ name: 'parent', nodes: [{ id: 'include', include: 'child' }] }),
      ],
      'parent'
    );
    const { deps, checkCredential } = fixture();
    expect((await prepareRunAiConfiguration(deps, composed, '/p')).requirements[0]?.provider).toBe(
      'codex'
    );
    const workflow = makeTestResolvedWorkflow({
      name: 'shell',
      nodes: [{ id: 'sh', bash: 'true' }],
    });
    await assertRunCredentials(deps, await prepareRunAiConfiguration(deps, workflow, '/p'), {
      cwd: '/p',
    });
    expect(checkCredential).not.toHaveBeenCalled();
    expect(deps.selectRunCredential).not.toHaveBeenCalled();
  });

  test('an unusable stored credential blocks without native fallback and names the provider', async () => {
    const workflow = makeTestResolvedWorkflow({ name: 'ai' });
    const { deps, checkCredential } = fixture();
    deps.selectRunCredential.mockResolvedValue(
      stored(async () => ({ state: 'unusable', source: 'archon', evidence: 'cannot read' }))
    );
    const prepared = await prepareRunAiConfiguration(deps, workflow, '/p', { codebaseId: 'cb' });
    await expect(assertRunCredentials(deps, prepared, { cwd: '/p' })).rejects.toThrow(
      "provider 'claude' (vendor 'anthropic')"
    );
    expect(checkCredential).not.toHaveBeenCalled();
    expect(deps.selectRunCredential).toHaveBeenCalledWith('cb', 'anthropic');
  });

  test('a stored setup token, whose expiry nobody can see, starts the run', async () => {
    const workflow = makeTestResolvedWorkflow({ name: 'ai' });
    const { deps, checkCredential } = fixture();
    deps.selectRunCredential.mockResolvedValue(
      stored(async () => ({ state: 'not_checked', source: 'archon' }), 'oauth')
    );
    const prepared = await prepareRunAiConfiguration(deps, workflow, '/p');
    expect((await assertRunCredentials(deps, prepared, { cwd: '/p' })).credentials).toEqual([]);
    expect(checkCredential).not.toHaveBeenCalled();
  });

  test('a stored check that cannot decide passes as connected, without native fallback', async () => {
    const workflow = makeTestResolvedWorkflow({ name: 'ai' });
    const { deps, checkCredential } = fixture();
    deps.selectRunCredential.mockResolvedValue(
      stored(
        async () => ({ state: 'check_failed', source: 'archon', evidence: 'refresh unavailable' }),
        'oauth'
      )
    );
    const prepared = await prepareRunAiConfiguration(deps, workflow, '/p');
    expect((await assertRunCredentials(deps, prepared, { cwd: '/p' })).credentials).toEqual([
      {
        provider: 'claude',
        vendor: 'anthropic',
        source: 'archon',
        evidence: 'refresh unavailable',
      },
    ]);
    expect(checkCredential).not.toHaveBeenCalled();
    expect(prepared.credentialSources).toEqual([
      { provider: 'claude', vendor: 'anthropic', source: 'archon', name: 'work', scope: 'install' },
    ]);
  });

  test('a shared stored vendor is checked once and unused vendors are never read', async () => {
    const workflow = makeTestResolvedWorkflow({
      name: 'ai',
      nodes: [
        { id: 'a', prompt: 'a', provider: 'claude' },
        { id: 'b', prompt: 'b', provider: 'pi' },
      ],
    });
    const { deps, checkCredential } = fixture();
    const getStatus = mock(
      async (): Promise<CredentialStatus> => ({ state: 'usable', source: 'archon' })
    );
    deps.selectRunCredential.mockImplementation(async () => stored(getStatus));
    await assertRunCredentials(deps, await prepareRunAiConfiguration(deps, workflow, '/p'), {
      cwd: '/p',
    });
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(deps.selectRunCredential).toHaveBeenCalledTimes(1);
    expect(checkCredential).not.toHaveBeenCalled();
  });

  test.each([
    [{ state: 'usable', source: 'native' }, []],
    [{ state: 'not_checked', source: 'native' }, []],
    [
      { state: 'check_failed', source: 'native', evidence: 'unreachable' },
      [{ provider: 'claude', vendor: 'anthropic', source: 'native', evidence: 'unreachable' }],
    ],
  ] satisfies [CredentialStatus, InconclusiveCredentialCheck[]][])(
    'native %# starts the run, returning any inconclusive check',
    async (status, inconclusive) => {
      const workflow = makeTestResolvedWorkflow({ name: 'ai' });
      const { deps, checkCredential } = fixture(status);
      const prepared = await prepareRunAiConfiguration(deps, workflow, '/p');
      expect((await assertRunCredentials(deps, prepared, { cwd: '/p' })).credentials).toEqual(
        inconclusive
      );
      expect(checkCredential).toHaveBeenCalledTimes(1);
    }
  );

  test.each([
    [{ state: 'not_connected', source: 'native' }, 'no usable login'],
    [
      { state: 'unusable', source: 'native', evidence: 'rejected' },
      'credential cannot be used: rejected',
    ],
  ] satisfies [CredentialStatus, string][])(
    'a definite bad native credential refuses the run: %#',
    async (status, reason) => {
      const workflow = makeTestResolvedWorkflow({ name: 'ai' });
      const { deps } = fixture(status);
      const prepared = await prepareRunAiConfiguration(deps, workflow, '/p');
      const check = assertRunCredentials(deps, prepared, { cwd: '/p' });
      await expect(check).rejects.toBeInstanceOf(WorkflowCredentialPreflightError);
      await expect(check).rejects.toThrow(
        `Credential preflight failed for provider 'claude' (vendor 'anthropic'): ${reason}`
      );
    }
  );

  test('a native probe that throws is inconclusive and keeps its error out of the evidence', async () => {
    const workflow = makeTestResolvedWorkflow({ name: 'ai' });
    const { deps, checkCredential } = fixture();
    checkCredential.mockRejectedValue(new Error('probe unavailable'));
    const prepared = await prepareRunAiConfiguration(deps, workflow, '/p');
    expect((await assertRunCredentials(deps, prepared, { cwd: '/p' })).credentials).toEqual([
      {
        provider: 'claude',
        vendor: 'anthropic',
        source: 'native',
        evidence: 'the native authentication check failed unexpectedly',
      },
    ]);
    expect(checkCredential).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['throws on abort', (signal: AbortSignal) => Promise.reject(signal.reason)],
    [
      'reports its abort as a failed check',
      (): Promise<CredentialStatus> =>
        Promise.resolve({ state: 'check_failed', source: 'native', evidence: 'aborted' }),
    ],
  ] as const)(
    'a timed-out native probe that %s starts with a timeout warning',
    async (_, probe) => {
      const timeout = spyOn(AbortSignal, 'timeout').mockImplementation(() =>
        AbortSignal.abort(new DOMException('The operation timed out.', 'TimeoutError'))
      );
      try {
        const workflow = makeTestResolvedWorkflow({ name: 'ai' });
        const { deps, checkCredential } = fixture();
        checkCredential.mockImplementation(({ signal }) => probe(signal));
        const prepared = await prepareRunAiConfiguration(deps, workflow, '/p');
        const [check, ...rest] = (await assertRunCredentials(deps, prepared, { cwd: '/p' }))
          .credentials;
        expect(rest).toEqual([]);
        expect(check?.evidence).toStartWith('native authentication check timed out after 60s');
        expect(timeout).toHaveBeenCalledWith(60_000);
      } finally {
        timeout.mockRestore();
      }
    }
  );

  test('a selected credential removed after launch refuses the resume instead of switching to native authentication', async () => {
    const workflow = makeTestResolvedWorkflow({ name: 'ai' });
    const { deps, checkCredential } = fixture({ state: 'usable', source: 'native' });
    const message = 'the project default anthropic credential client is gone';
    deps.selectRunCredential
      .mockResolvedValueOnce(stored(async () => ({ state: 'usable', source: 'archon' })))
      .mockResolvedValueOnce({ state: 'refused', message });
    const prepared = await prepareRunAiConfiguration(deps, workflow, '/p');
    await assertRunCredentials(deps, prepared, { cwd: '/p' });
    const resume = assertRunCredentials(deps, prepared, { cwd: '/p' });
    await expect(resume).rejects.toBeInstanceOf(WorkflowCredentialPreflightError);
    await expect(resume).rejects.toThrow(`provider 'claude' (vendor 'anthropic'): ${message}`);
    expect(checkCredential).not.toHaveBeenCalled();
  });

  test('each check selects again and replaces the sources an earlier check recorded', async () => {
    const workflow = makeTestResolvedWorkflow({ name: 'ai' });
    const { deps } = fixture({ state: 'usable', source: 'native' });
    deps.selectRunCredential
      .mockResolvedValueOnce(stored(async () => ({ state: 'usable', source: 'archon' })))
      .mockResolvedValueOnce({
        state: 'stored',
        name: 'client',
        scope: 'project',
        kind: 'api_key',
        getStatus: async () => ({ state: 'usable', source: 'archon' }),
      });
    const prepared = await prepareRunAiConfiguration(deps, workflow, '/p', { codebaseId: 'cb' });
    await assertRunCredentials(deps, prepared, { cwd: '/p' });
    await assertRunCredentials(deps, prepared, { cwd: '/p' });
    expect(prepared.credentialSources).toEqual([
      {
        provider: 'claude',
        vendor: 'anthropic',
        source: 'archon',
        name: 'client',
        scope: 'project',
      },
    ]);
    expect(deps.selectRunCredential).toHaveBeenCalledTimes(2);
  });

  test('a selected credential whose store row is gone refuses rather than authenticating natively', async () => {
    const workflow = makeTestResolvedWorkflow({ name: 'ai' });
    const { deps, checkCredential } = fixture({ state: 'usable', source: 'native' });
    deps.selectRunCredential.mockResolvedValue(
      stored(async () => ({ state: 'not_connected', source: 'archon' }))
    );
    const prepared = await prepareRunAiConfiguration(deps, workflow, '/p');
    await expect(assertRunCredentials(deps, prepared, { cwd: '/p' })).rejects.toThrow(
      "provider 'claude' (vendor 'anthropic'): no usable login"
    );
    expect(checkCredential).not.toHaveBeenCalled();
  });

  test('a selector that throws refuses the run', async () => {
    const workflow = makeTestResolvedWorkflow({ name: 'ai' });
    const { deps, checkCredential } = fixture({ state: 'usable', source: 'native' });
    deps.selectRunCredential.mockRejectedValue(new Error('database unavailable'));
    const prepared = await prepareRunAiConfiguration(deps, workflow, '/p');
    await expect(assertRunCredentials(deps, prepared, { cwd: '/p' })).rejects.toThrow(
      'could not read which stored credential to use'
    );
    expect(checkCredential).not.toHaveBeenCalled();
  });

  test.each(['pi', 'claude'])(
    'only a consumer resolves stored credential health: %s',
    async provider => {
      const { deps, checkCredential } = fixture({ state: 'usable', source: 'native' });
      const getStatus = mock(async (): Promise<CredentialStatus> => {
        throw new Error('vault key unavailable');
      });
      deps.selectRunCredential.mockResolvedValue(stored(getStatus, 'oauth'));
      const prepared = await prepareRunAiConfiguration(
        deps,
        makeTestResolvedWorkflow({ name: 'credential-health', provider }),
        '/p'
      );
      const check = assertRunCredentials(deps, prepared, { cwd: '/p' });
      if (provider === 'pi') {
        await check;
        expect(getStatus).not.toHaveBeenCalled();
        expect(checkCredential).toHaveBeenCalledTimes(1);
        expect(prepared.credentialSources).toEqual([
          { provider: 'pi', vendor: 'anthropic', source: 'native' },
        ]);
      } else {
        await expect(check).rejects.toThrow('could not verify the stored credential');
        expect(getStatus).toHaveBeenCalledTimes(1);
        expect(checkCredential).not.toHaveBeenCalled();
      }
    }
  );

  test('a Pi node cannot use a stored Claude subscription and fails preflight naming provider: claude', async () => {
    const workflow = makeTestResolvedWorkflow({ name: 'pi', provider: 'pi' });
    const { deps, checkCredential } = fixture({ state: 'not_connected', source: 'native' });
    deps.selectRunCredential.mockResolvedValue(
      stored(async () => ({ state: 'usable', source: 'archon' }), 'oauth')
    );
    const prepared = await prepareRunAiConfiguration(deps, workflow, '/p');
    await expect(assertRunCredentials(deps, prepared, { cwd: '/p' })).rejects.toThrow(
      "provider 'pi' (vendor 'anthropic'): the anthropic subscription connected in Archon runs on `provider: claude`, not on pi. Use `provider: claude`, or give pi its own anthropic API key."
    );
    expect(checkCredential).toHaveBeenCalledTimes(1);
  });

  test('a Pi node with its own native Anthropic login runs beside a stored Claude subscription', async () => {
    const workflow = makeTestResolvedWorkflow({
      name: 'mixed',
      nodes: [
        { id: 'a', prompt: 'a', provider: 'claude' },
        { id: 'b', prompt: 'b', provider: 'pi' },
      ],
    });
    const { deps, checkCredential } = fixture({ state: 'usable', source: 'native' });
    deps.selectRunCredential.mockResolvedValue(
      stored(async () => ({ state: 'usable', source: 'archon' }), 'oauth')
    );
    const prepared = await prepareRunAiConfiguration(deps, workflow, '/p');
    await assertRunCredentials(deps, prepared, { cwd: '/p' });
    // The Claude node consumes the stored subscription; only the Pi node checks natively.
    expect(prepared.credentialSources).toEqual([
      { provider: 'claude', vendor: 'anthropic', source: 'archon', name: 'work', scope: 'install' },
      { provider: 'pi', vendor: 'anthropic', source: 'native' },
    ]);
    expect(checkCredential.mock.calls.map(([r]) => r.model)).toEqual(['anthropic/sonnet']);
    expect(deps.selectRunCredential).toHaveBeenCalledTimes(1);
  });

  test('native checks receive each model, assistant settings and effective env', async () => {
    const workflow = makeTestResolvedWorkflow({
      name: 'ai',
      nodes: [
        { id: 'a', prompt: 'a', model: 'one' },
        { id: 'b', prompt: 'b', model: 'two' },
      ],
    });
    const { deps, checkCredential } = fixture();
    deps.loadConfig.mockResolvedValue({ ...config, envVars: { SETTING: 'file' } });
    const prepared = await prepareRunAiConfiguration(deps, workflow, '/p', { codebaseId: 'cb' });
    await assertRunCredentials(deps, prepared, { cwd: '/p' });
    expect(checkCredential.mock.calls.map(([r]) => r.model)).toEqual(['one', 'two']);
    expect(checkCredential.mock.calls[0]?.[0]).toMatchObject({
      assistantConfig: {},
      env: { SETTING: 'file', DB_SETTING: 'db' },
    });
  });

  test('provider native default is frozen before stored vendor selection', async () => {
    const workflow = makeTestResolvedWorkflow({ name: 'pi', provider: 'pi' });
    const { deps, provider, checkCredential } = fixture();
    deps.loadConfig.mockResolvedValue({ ...config, assistants: { claude: {}, codex: {}, pi: {} } });
    provider.resolveCredentialModel = mock(async () => 'openai/native-model');
    deps.selectRunCredential.mockResolvedValue(
      stored(async () => ({ state: 'unusable', source: 'archon', evidence: 'dead' }))
    );
    const prepared = await prepareRunAiConfiguration(deps, workflow, '/project');
    expect(prepared.config.assistants.pi?.model).toBe('openai/native-model');
    await expect(assertRunCredentials(deps, prepared, { cwd: '/project' })).rejects.toThrow(
      "vendor 'openai'"
    );
    expect(provider.resolveCredentialModel).toHaveBeenCalledWith({
      cwd: '/project',
      assistantConfig: {},
    });
    expect(checkCredential).not.toHaveBeenCalled();
  });
});

function savedRun(metadata: Record<string, unknown>): WorkflowRun {
  return {
    id: 'run',
    workflow_name: 'ai',
    origin: { conversationId: 'conversation' },
    conversation_id: 'conversation',
    parent_conversation_id: null,
    codebase_id: null,
    status: 'paused',
    outcome: null,
    completed_outcome: null,
    user_message: '',
    metadata,
    active_phase_started_at: null,
    started_at: new Date(),
    completed_at: null,
    last_activity_at: null,
    working_path: '/p',
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
  };
}

/** Loaded config carries provider-native settings beyond WorkflowConfig's narrow view. */
function loadedAssistants(
  assistants: { claude: ClaudeProviderDefaults; codex: CodexProviderDefaults } & ProviderDefaultsMap
): WorkflowConfig['assistants'] {
  return assistants;
}

test('continuation retains launch AI values while native settings and environment stay live', async () => {
  const { deps } = fixture();
  const workflow = makeTestResolvedWorkflow({
    name: 'ai',
    nodes: [{ id: 'ai', prompt: 'go', model: '@custom' }],
  });
  deps.loadConfig.mockResolvedValue({
    ...config,
    assistants: loadedAssistants({
      claude: { model: 'sonnet', settingSources: ['user'], claudeBinaryPath: '/launch/claude' },
      codex: {
        model: 'gpt-launch',
        modelReasoningEffort: 'high',
        webSearchMode: 'disabled',
        additionalDirectories: ['/launch/context'],
        codexBinaryPath: '/launch/codex',
      },
      pi: { model: 'openai/native', env: { TOKEN: 'launch-secret' } },
    }),
    tiers: { small: { provider: 'claude', model: 'haiku' } },
    aliases: { '@custom': { provider: 'claude', model: 'sonnet' } },
    envVars: { TOKEN: 'launch-secret' },
  });
  const launch = await prepareRunAiConfiguration(deps, workflow, '/p');
  // The persisted record is a JSON round-trip, as it is in both database adapters.
  const metadata = JSON.parse(JSON.stringify({ ai_configuration: launch.aiConfigurationSnapshot }));
  deps.loadConfig.mockResolvedValue({
    ...config,
    assistant: 'codex',
    assistants: loadedAssistants({
      claude: { model: 'opus', settingSources: ['project'], claudeBinaryPath: '/live/claude' },
      codex: {
        model: 'gpt-live',
        modelReasoningEffort: 'low',
        webSearchMode: 'live',
        additionalDirectories: ['/live/context'],
        codexBinaryPath: '/live/codex',
      },
      pi: { env: { TOKEN: 'live-secret' } },
    }),
    aliases: { '@custom': { provider: 'codex', model: 'gpt' } },
    envVars: { TOKEN: 'live-secret' },
  });
  const resumed = await prepareRunAiConfiguration(deps, workflow, '/changed', {
    continuationRun: savedRun(metadata),
  });
  // A record does not say which layer set a name.
  expect(resumed.aiProfile).toEqual({ ...launch.aiProfile, setBy: undefined });
  expect(resumed.scope).toEqual(launch.scope);
  expect(resumed.config.assistant).toBe('claude');
  // Widen to the providers' own shapes: native settings ride beyond WorkflowConfig's view.
  const claude: ClaudeProviderDefaults = resumed.config.assistants.claude;
  const codex: CodexProviderDefaults = resumed.config.assistants.codex;
  expect(claude).toEqual({
    model: 'sonnet',
    settingSources: ['project'],
    claudeBinaryPath: '/live/claude',
  });
  expect(codex).toEqual({
    model: 'gpt-launch',
    modelReasoningEffort: 'high',
    webSearchMode: 'live',
    additionalDirectories: ['/live/context'],
    codexBinaryPath: '/live/codex',
  });
  expect(launch.aiConfigurationSnapshot.assistants.claude).toEqual({ model: 'sonnet' });
  expect(launch.aiConfigurationSnapshot.assistants.codex).toEqual({
    model: 'gpt-launch',
    modelReasoningEffort: 'high',
  });
  expect(resumed.config.assistants.pi?.model).toBe('openai/native');
  expect(resumed.config.assistants.pi?.env).toEqual({ TOKEN: 'live-secret' });
  expect(resumed.config.envVars?.TOKEN).toBe('live-secret');
  expect(JSON.stringify(metadata)).not.toContain('launch-secret');
});

test('a recorded configuration with keys this binary does not know resumes and adopts the same', async () => {
  const { deps } = fixture();
  const workflow = makeTestResolvedWorkflow({
    name: 'ai',
    nodes: [{ id: 'plan', prompt: 'go', model: '@x' }],
  });
  deps.loadConfig.mockResolvedValue({
    ...config,
    assistants: loadedAssistants({
      claude: { model: 'sonnet' },
      codex: {},
      pi: { model: 'openai/native', nodes: { plan: { interactive: false } } },
    }),
  });
  const launch = await prepareRunAiConfiguration(deps, workflow, '/p', {
    modelOverrideLayer: {
      kind: 'raw',
      overrides: { tiers: { large: 'claude/opus' }, aliases: { '@x': 'claude/haiku' } },
    },
  });
  const plain = JSON.parse(JSON.stringify({ ai_configuration: launch.aiConfigurationSnapshot }));
  const extended = structuredClone(plain);
  const record = extended.ai_configuration;
  record.newerField = { unknown: 1 };
  record.modelOverrides.newerField = 'unknown';
  record.modelOverrides.tiers.large.newerField = 'unknown';
  record.modelOverrides.tiers.newerTier = { provider: 'codex', model: 'newerField' };
  record.modelOverrides.aliases['@x'].newerField = 'unknown';
  const [baseBinding] = Object.values(record.baseAiProfile.aliases);
  expect(baseBinding).toBeDefined();
  Object.assign(baseBinding as object, { newerField: 'unknown' });
  record.assistants.claude.newerField = 'unknown';
  record.assistants.pi.nodes.plan.newerField = 'unknown';

  for (const metadata of [plain, extended]) {
    for (const options of [
      { continuationRun: savedRun(metadata) },
      { aiConfigurationRun: savedRun(metadata) },
    ]) {
      const prepared = await prepareRunAiConfiguration(deps, workflow, '/p', options);
      expect(prepared.aiProfile).toEqual({ ...launch.aiProfile, setBy: undefined });
      expect(prepared.scope).toEqual(launch.scope);
      expect(prepared.config.assistant).toBe(launch.config.assistant);
      expect(prepared.config.assistants).toEqual(launch.config.assistants);
      expect(prepared.aiConfigurationSnapshot).toEqual(launch.aiConfigurationSnapshot);
      expect(JSON.stringify(prepared)).not.toContain('newerField');
    }
  }
});

test('legacy continuation reloads configuration and retains only explicit model overrides', async () => {
  const { deps } = fixture();
  const workflow = makeTestResolvedWorkflow({ name: 'ai', model: 'large' });
  const launch = await prepareRunAiConfiguration(deps, workflow, '/p', {
    modelOverrideLayer: { kind: 'raw', overrides: { tiers: { large: 'claude/opus' } } },
  });
  deps.loadConfig.mockResolvedValue({
    ...config,
    assistant: 'codex',
    aliases: { '@new': { provider: 'codex', model: 'gpt' } },
  });
  const resumed = await prepareRunAiConfiguration(deps, workflow, '/p', {
    continuationRun: savedRun({ model_bindings: launch.modelBindingsMetadata }),
  });
  expect(resumed.baseAiProfile.defaultProvider).toBe('codex');
  expect(resumed.aiProfile.aliases.large).toEqual(launch.aiProfile.aliases.large);
  expect(resumed.aiProfile.aliases['@new']?.model).toBe('gpt');
});

test('restoration skips user preferences and native model rediscovery', async () => {
  const { deps, provider } = fixture();
  const workflow = makeTestResolvedWorkflow({ name: 'ai', provider: 'pi' });
  deps.loadConfig.mockResolvedValue({ ...config, assistants: { claude: {}, codex: {}, pi: {} } });
  provider.resolveCredentialModel = mock(async () => 'openai/native-model');
  const getUserAiPrefs = mock(async () => ({ defaultProvider: 'claude' }));
  const launch = await prepareRunAiConfiguration({ ...deps, getUserAiPrefs }, workflow, '/p', {
    userId: 'launcher',
  });
  getUserAiPrefs.mockRejectedValue(new Error('preferences must not be read'));
  const resumed = await prepareRunAiConfiguration({ ...deps, getUserAiPrefs }, workflow, '/p', {
    continuationRun: {
      ...savedRun({ ai_configuration: launch.aiConfigurationSnapshot }),
      user_id: 'launcher',
    },
  });
  expect(resumed.config.assistants.pi?.model).toBe('openai/native-model');
  expect(getUserAiPrefs).toHaveBeenCalledTimes(1);
  expect(provider.resolveCredentialModel).toHaveBeenCalledTimes(1);
});

describe('user AI preferences that cannot be used', () => {
  const failing = async () => {
    throw new Error('db down');
  };
  const sealRunConfig = () => ({
    version: 1 as const,
    source: { kind: 'cli' as const, label: 'test' },
    ciphertext: 'test',
    keys: ['tiers'],
  });
  const start = (
    workflow: ReturnType<typeof makeTestResolvedWorkflow>,
    options: Parameters<typeof prepareRunAiConfiguration>[3] = {}
  ) =>
    prepareRunAiConfiguration(
      { ...fixture().deps, getUserAiPrefs: failing, sealRunConfig },
      workflow,
      '/p',
      { userId: 'u', ...options }
    );
  const agent = (model?: string | string[]) =>
    makeTestResolvedWorkflow({
      name: 'ai',
      nodes: [{ id: 'a', prompt: 'a', provider: 'claude', ...(model ? { model } : {}) }],
    });
  const runTiers = {
    runConfig: {
      layer: { tiers: { large: { provider: 'claude', model: 'opus' } } },
      source: { kind: 'cli' as const, label: 'test' },
    },
  };
  const override = (tiers: Record<string, string>) => ({
    modelOverrideLayer: { kind: 'raw' as const, overrides: { tiers } },
  });

  test.each([
    ['a tier', agent('large'), {}],
    ['an alias', agent('@reviewer'), {}],
    // The user could define the alias, so the literal is not known to be the choice.
    ['a preference list ending in a literal model', agent(['@reviewer', 'sonnet']), {}],
    // The user could define small, so falling back to the run's large would be a guess.
    ['a tier beside the one the run config binds', agent('small'), runTiers],
    ['an override that names a tier', agent('large'), override({ large: 'small' })],
    [
      'a child run',
      makeTestResolvedWorkflow({ name: 'p', nodes: [{ id: 'c', workflow: 'child' }] }),
      {},
    ],
  ])('%s refuses the start', async (_case, workflow, options) => {
    await expect(start(workflow, options)).rejects.toBeInstanceOf(UserAiPrefsError);
  });

  test.each([
    ['a literal model', agent('sonnet'), {}],
    ['no model', agent(), {}],
    ['a tier the run config binds', agent('large'), runTiers],
    ['a tier an override binds outright', agent('large'), override({ large: 'claude/opus' })],
  ])('%s starts', async (_case, workflow, options) => {
    const prepared = await start(workflow, options);
    expect(prepared.requirements.map(r => r.provider)).toEqual(['claude']);
    // A run that adopts this one must not read install bindings as the user's.
    expect(prepared.aiConfigurationSnapshot.baseAiProfile.aliases.small).toBeUndefined();
    expect(prepared.aiConfigurationSnapshot.baseAiProfile).not.toHaveProperty('userPrefsError');
  });

  describe('a stored binding whose provider is not installed', () => {
    const retired = { provider: 'retired', model: 'm' };
    const prefs = {
      tiers: { large: retired },
      aliases: { '@fine': { provider: 'claude', model: 'opus' }, '@retired': retired },
      unusable: {
        large: new UserAiPrefsError({ uninstalled: 'large' }, new Error('not installed')),
        '@retired': new UserAiPrefsError({ uninstalled: '@retired' }, new Error('not installed')),
      },
    };
    const startWith = (
      workflow: ReturnType<typeof makeTestResolvedWorkflow>,
      options: Parameters<typeof prepareRunAiConfiguration>[3] = {}
    ) =>
      prepareRunAiConfiguration(
        { ...fixture().deps, getUserAiPrefs: async () => prefs, sealRunConfig },
        workflow,
        '/p',
        { userId: 'u', ...options }
      );

    test.each([
      ['its alias', agent('@retired'), prefs.unusable['@retired']],
      ['a list that reaches it', agent(['@retired', 'sonnet']), prefs.unusable['@retired']],
      ['its tier', agent('large'), prefs.unusable.large],
    ])('refuses a start that needs %s', async (_case, workflow, error) => {
      await expect(startWith(workflow)).rejects.toBe(error);
    });

    test.each([
      ['another alias', agent('@fine'), {}],
      ['another tier', agent('small'), {}],
      ['the tier, bound by the run config', agent('large'), runTiers],
      ['the tier, bound by an override', agent('large'), override({ large: 'claude/opus' })],
      [
        'a child run',
        makeTestResolvedWorkflow({
          name: 'p',
          nodes: [
            { id: 'a', prompt: 'a', provider: 'claude', model: 'sonnet' },
            { id: 'c', workflow: 'child' },
          ],
        }),
        {},
      ],
    ])('does not refuse a start that needs %s', async (_case, workflow, options) => {
      const prepared = await startWith(workflow, options);
      expect(prepared.requirements.map(r => r.provider)).toEqual(['claude']);
      // Recorded as stored, so a child or adopting run never falls back past it.
      const recorded = prepared.aiConfigurationSnapshot.baseAiProfile;
      expect(recorded.aliases['@retired']).toEqual(retired);
      expect(recorded).not.toHaveProperty('unusableUserBindings');
    });
  });

  describe('a stored default that cannot be used', () => {
    const unusableDefault = new UserAiPrefsError(
      'default provider or model',
      new Error('not installed')
    );
    const opus = { provider: 'claude', model: 'opus' };
    const prefs = { tiers: { large: opus }, aliases: { '@fine': opus }, unusableDefault };
    const startWith = (
      workflow: ReturnType<typeof makeTestResolvedWorkflow>,
      options: Parameters<typeof prepareRunAiConfiguration>[3] = {},
      tiers: Partial<Record<'small' | 'medium', typeof opus>> = {},
      installTiers: typeof tiers = {}
    ) => {
      const { deps } = fixture();
      return prepareRunAiConfiguration(
        {
          ...deps,
          loadConfig: async () => ({ ...(await deps.loadConfig()), tiers: installTiers }),
          getUserAiPrefs: async () => ({ ...prefs, tiers: { ...prefs.tiers, ...tiers } }),
          sealRunConfig,
        },
        workflow,
        '/p',
        { userId: 'u', ...options }
      );
    };
    const parent = makeTestResolvedWorkflow({
      name: 'p',
      nodes: [
        { id: 'a', prompt: 'a', provider: 'claude', model: '@fine' },
        { id: 'c', workflow: 'child' },
      ],
    });
    const runAssistant = {
      runConfig: {
        layer: { assistant: 'claude' },
        source: { kind: 'cli' as const, label: 'test' },
      },
    };

    test.each([
      ['a tier only the default binds', agent('small')],
      // The child reads this run's record, which has no small or medium tier.
      ['a child run', parent],
    ])('refuses a start that needs %s', async (_case, workflow) => {
      await expect(startWith(workflow)).rejects.toBe(unusableDefault);
    });

    test.each([
      ['an alias', agent('@fine'), {}, {}, {}],
      ['a tier the user binds', agent('large'), {}, {}, {}],
      ['a tier the install config binds', agent('small'), {}, {}, { small: opus }],
      ['a tier an override binds', agent('small'), override({ small: 'claude/haiku' }), {}, {}],
      ['a tier of the assistant the run config names', agent('small'), runAssistant, {}, {}],
      ['a child run, with every tier bound', parent, {}, { small: opus, medium: opus }, {}],
    ])(
      'does not refuse a start that needs %s',
      async (_case, workflow, options, tiers, installTiers) => {
        const prepared = await startWith(workflow, options, tiers, installTiers);
        expect(prepared.requirements.map(r => r.provider)).toEqual(['claude']);
      }
    );
  });
});

test('AI-only inheritance uses the new actor and refuses conflicting adoption inputs', async () => {
  const { deps } = fixture();
  const workflow = makeTestResolvedWorkflow({ name: 'ai' });
  const launch = await prepareRunAiConfiguration(deps, workflow, '/p');
  const ancestor = {
    ...savedRun({ ai_configuration: launch.aiConfigurationSnapshot }),
    user_id: 'ancestor',
  };
  const adopted = await prepareRunAiConfiguration(deps, workflow, '/p', {
    aiConfigurationRun: ancestor,
    userId: 'new-actor',
  });
  expect(adopted.executionUserId).toBe('new-actor');
  expect(adopted.aiConfigurationSnapshot).toEqual(launch.aiConfigurationSnapshot);
  await expect(
    prepareRunAiConfiguration(deps, workflow, '/p', {
      aiConfigurationRun: ancestor,
      modelOverrideLayer: { kind: 'raw', overrides: {} },
    })
  ).rejects.toThrow('Cannot override AI configuration');
});

test('preflight protects only effective database values after run overrides', async () => {
  const { deps } = fixture();
  const workflow = makeTestResolvedWorkflow({
    name: 'setup',
    nodes: [{ id: 'shell', bash: 'true' }],
  });
  const prepared = await prepareRunAiConfiguration(deps, workflow, '/p', { codebaseId: 'cb' });
  expect(prepared.config.protectedCredentialValues).toEqual(['db']);
  const overridden = await prepareRunAiConfiguration(
    {
      ...deps,
      sealRunConfig: () => ({
        version: 1,
        source: { kind: 'cli', label: 'test' },
        ciphertext: 'test',
        keys: ['envVars'],
      }),
    },
    workflow,
    '/p',
    {
      codebaseId: 'cb',
      runConfig: {
        layer: { envVars: { DB_SETTING: 'override' } },
        source: { kind: 'cli', label: 'test' },
      },
    }
  );
  expect(overridden.config.protectedCredentialValues).not.toContain('db');
});

test.each(['claude', 'codex', 'pi'])(
  'files check native %s authentication with a CLI user and never read stored credentials',
  async provider => {
    const { deps, checkCredential } = fixture({ state: 'usable', source: 'native' });
    deps.loadConfig.mockResolvedValue({
      ...config,
      envVars: { NATIVE_AUTH: 'environment-credential' },
    });
    deps.selectRunCredential.mockRejectedValue(new Error('SQL must not be read'));
    const files = { ...deps, credentialStore: 'files' as const };
    const ai = makeTestResolvedWorkflow({ name: 'ai', provider });
    const prepared = await prepareRunAiConfiguration(files, ai, '/p', { userId: 'origin' });
    await assertRunCredentials(files, prepared, { cwd: '/p' });
    expect(prepared.executionUserId).toBe('origin');
    expect(checkCredential).toHaveBeenCalledTimes(1);
    expect(checkCredential).toHaveBeenCalledWith(
      expect.objectContaining({
        assistantConfig: prepared.config.assistants[provider],
        env: expect.objectContaining({ NATIVE_AUTH: 'environment-credential' }),
      })
    );
    expect(deps.selectRunCredential).not.toHaveBeenCalled();
    expect(prepared.credentialSources.every(source => source.source === 'native')).toBe(true);
    const shell = makeTestResolvedWorkflow({
      name: 'shell',
      nodes: [{ id: 'shell', bash: 'true' }],
    });
    await assertRunCredentials(
      files,
      await prepareRunAiConfiguration(files, shell, '/p', { userId: 'origin' }),
      { cwd: '/p' }
    );
    expect(checkCredential).toHaveBeenCalledTimes(1);
    expect(deps.selectRunCredential).not.toHaveBeenCalled();
  }
);

test('files report a missing native login at preflight with a CLI user', async () => {
  const { deps, checkCredential } = fixture({ state: 'not_connected', source: 'native' });
  const files = { ...deps, credentialStore: 'files' as const };
  const ai = makeTestResolvedWorkflow({ name: 'ai', provider: 'claude' });
  const prepared = await prepareRunAiConfiguration(files, ai, '/p', { userId: 'origin' });
  await expect(assertRunCredentials(files, prepared, { cwd: '/p' })).rejects.toThrow(
    "Credential preflight failed for provider 'claude' (vendor 'anthropic'): no usable login"
  );
  expect(checkCredential).toHaveBeenCalledTimes(1);
  expect(deps.selectRunCredential).not.toHaveBeenCalled();
});

test('a host without a stored-credential port leaves a project run to native authentication', async () => {
  const { deps, checkCredential } = fixture();
  const { selectRunCredential: _absent, ...host } = deps;
  const ai = makeTestResolvedWorkflow({ name: 'ai', provider: 'claude' });
  const prepared = await prepareRunAiConfiguration(host, ai, '/p', { codebaseId: 'cb' });
  await expect(assertRunCredentials(host, prepared, { cwd: '/p' })).resolves.toEqual({
    credentials: [],
    modelListings: [],
  });
  expect(checkCredential).toHaveBeenCalledTimes(1);
  expect(prepared.credentialSources).toEqual([
    { provider: 'claude', vendor: 'anthropic', source: 'native' },
  ]);
});

test.each([
  ['no model', {}],
  ['a literal model', { model: 'some-model' }],
])('a run whose node has %s fails in preflight when no default is set', async (_case, model) => {
  const { deps } = fixture();
  deps.loadConfig.mockResolvedValue({ ...config, assistant: undefined });
  const workflow = makeTestResolvedWorkflow({
    name: 'default-needed',
    nodes: [{ id: 'ai', prompt: 'never spend', ...model }],
  });
  await expect(prepareRunAiConfiguration(deps, workflow, '/project')).rejects.toThrow(
    `No default provider: set 'defaultAssistant' in ${getArchonConfigPath()} or run archon setup`
  );
  expect(deps.getAgentProvider).not.toHaveBeenCalled();
  await expect(
    prepareRunAiConfiguration(
      { ...deps, providers: { get: () => undefined, list: () => [] } },
      workflow,
      '/project'
    )
  ).rejects.toThrow('No providers installed. Run: archon provider add <claude|codex|pi>');
});

// A dry run checks the model bindings with the run's own function, so both refuse alike. A
// node a `when:` may skip is checked too: the run checks every AI node before it spends.
test.each([
  ['an alias whose provider is not installed', { model: '@gone' }, "Unknown provider: 'retired'"],
  ['a node provider that is not installed', { provider: 'retired' }, "Unknown provider: 'retired'"],
  ['a tier whose provider is not installed', { model: 'large' }, "Unknown provider: 'retired'"],
  [
    'an unknown alias on a node a condition may skip',
    { model: '@nope', when: "$gate.output == 'yes'", depends_on: ['gate'] },
    "Unknown alias '@nope'",
  ],
])('run and dry run refuse %s', async (_case, node, message) => {
  const { deps } = fixture();
  const withAlias = {
    ...config,
    aliases: { '@gone': { provider: 'retired', model: 'm' } },
    tiers: { large: { provider: 'retired', model: 'm' } },
  };
  deps.loadConfig.mockResolvedValue(withAlias);
  const workflow = makeTestResolvedWorkflow({
    name: 'bindings',
    nodes: [
      { id: 'gate', bash: 'echo no' },
      { id: 'ai', prompt: 'never spend', ...node },
    ],
  });
  await expect(prepareRunAiConfiguration(deps, workflow, '/project')).rejects.toThrow(message);
  expect(() =>
    resolveDryRunAiProfile(
      providerRegistry,
      workflow,
      withAlias,
      buildBaseAiProfile({}, withAlias),
      undefined
    )
  ).toThrow(message);
  expect(deps.getAgentProvider).not.toHaveBeenCalled();
});

// Admission refuses the provider a node runs on. A `provider:` no node runs on, or one a
// node's model ref overrides (reported through `providerConflict`), does not block the run.
test.each([
  [
    'declared on a bash-only workflow',
    [makeTestWorkflow({ name: 'w', provider: 'retired', nodes: [{ id: 'sh', bash: 'true' }] })],
    {},
    [],
  ],
  [
    'declared on a workflow whose AI nodes all override it',
    [
      makeTestWorkflow({
        name: 'w',
        provider: 'retired',
        nodes: [
          { id: 'sh', bash: 'true' },
          { id: 'ai', prompt: 'p', provider: 'claude' },
        ],
      }),
    ],
    {},
    ['claude'],
  ],
  [
    'declared on an included bash-only block',
    [
      makeTestWorkflow({ name: 'child', provider: 'retired', nodes: [{ id: 'sh', bash: 'true' }] }),
      makeTestWorkflow({ name: 'w', nodes: [{ id: 'reuse', include: 'child' }] }),
    ],
    {},
    [],
  ],
  [
    'on a node whose model tier resolves to another provider',
    [
      makeTestWorkflow({
        name: 'w',
        nodes: [{ id: 'ai', prompt: 'p', provider: 'retired', model: 'medium' }],
      }),
    ],
    { tiers: { medium: { provider: 'claude', model: 'sonnet' } } },
    ['claude'],
  ],
])('a provider: no node runs on does not block the run when %s', async (_, defs, extra, used) => {
  const { deps } = fixture();
  const runConfig = { ...config, ...extra };
  deps.loadConfig.mockResolvedValue(runConfig);
  const workflow = makeTestComposedWorkflow(defs, 'w');
  const prepared = await prepareRunAiConfiguration(deps, workflow, '/project');
  expect(prepared.requirements.map(requirement => requirement.provider)).toEqual(used);
  expect(() =>
    resolveDryRunAiProfile(
      providerRegistry,
      workflow,
      runConfig,
      buildBaseAiProfile({}, runConfig),
      undefined
    )
  ).not.toThrow();
});

test('run and dry run refuse an included fan-out body on a provider that is not installed', async () => {
  const { deps } = fixture();
  deps.loadConfig.mockResolvedValue(config);
  const workflow = makeTestComposedWorkflow(
    [
      makeTestWorkflow({
        name: 'block',
        nodes: [{ id: 'ai', prompt: 'p', provider: 'retired' }],
      }),
      makeTestWorkflow({
        name: 'w',
        nodes: [
          { id: 'list', bash: 'echo \'["a"]\'' },
          {
            id: 'fan',
            include: 'block',
            depends_on: ['list'],
            fan_out: { items: '$list.output', as: 'item' },
          },
        ],
      }),
    ],
    'w'
  );
  await expect(prepareRunAiConfiguration(deps, workflow, '/project')).rejects.toThrow(
    "Unknown provider: 'retired'"
  );
  expect(() =>
    resolveDryRunAiProfile(
      providerRegistry,
      workflow,
      config,
      buildBaseAiProfile({}, config),
      undefined
    )
  ).toThrow("Unknown provider: 'retired'");
  expect(deps.getAgentProvider).not.toHaveBeenCalled();
});

test('an unset default permits deterministic nodes and explicitly selected AI nodes', async () => {
  const { deps } = fixture();
  deps.loadConfig.mockResolvedValue({ ...config, assistant: undefined });
  const workflow = makeTestResolvedWorkflow({
    name: 'explicit-only',
    nodes: [
      {
        id: 'group',
        loop: {
          max_iterations: 1,
          until_bash: 'true',
          nodes: [
            { id: 'shell', bash: 'true' },
            { id: 'ai', provider: 'codex', prompt: 'explicit' },
          ],
        },
      },
    ],
  });
  const prepared = await prepareRunAiConfiguration(deps, workflow, '/project');
  expect(prepared.requirements.map(requirement => requirement.provider)).toEqual(['codex']);
  expect(prepared.config.assistant).toBeUndefined();
  expect(prepared.aiConfigurationSnapshot.assistant).toBeUndefined();
});

test('an implicit built-in tier cannot choose a provider when the default is unset', async () => {
  const { deps } = fixture();
  deps.loadConfig.mockResolvedValue({ ...config, assistant: undefined });
  const workflow = makeTestResolvedWorkflow({
    name: 'tier-default',
    nodes: [{ id: 'ai', prompt: 'never spend', model: 'large' }],
  });
  await expect(prepareRunAiConfiguration(deps, workflow, '/project')).rejects.toThrow(
    'No default provider'
  );
  await expect(
    prepareRunAiConfiguration(
      { ...deps, providers: { get: () => undefined, list: () => [] } },
      workflow,
      '/project'
    )
  ).rejects.toThrow('No providers installed');
});

test('credential preflight retains each node setting scope and target cwd', async () => {
  const { deps, checkCredential } = fixture({ state: 'usable', source: 'native' });
  const workflow = makeTestResolvedWorkflow({
    name: 'scopes',
    nodes: [
      { id: 'default', prompt: 'a' },
      { id: 'disabled', prompt: 'b', settingSources: [] },
      { id: 'project', prompt: 'c', settingSources: ['project'] },
      { id: 'same', prompt: 'd', settingSources: ['project'] },
    ],
  });
  const prepared = await prepareRunAiConfiguration(deps, workflow, '/target-project');
  await assertRunCredentials({ ...deps, credentialStore: 'files' }, prepared, {
    cwd: '/target-project',
  });
  expect(
    checkCredential.mock.calls.map(([request]) => ({
      cwd: request.cwd,
      settingSources: request.settingSources,
    }))
  ).toEqual([
    { cwd: '/target-project', settingSources: undefined },
    { cwd: '/target-project', settingSources: [] },
    { cwd: '/target-project', settingSources: ['project'] },
  ]);
});

test('a usable same-model node cannot hide another node with no native credential in its scope', async () => {
  const { deps, checkCredential } = fixture();
  checkCredential.mockImplementation(async request => ({
    state: request.settingSources?.includes('project') ? 'usable' : 'not_connected',
    source: 'native',
  }));
  const workflow = makeTestResolvedWorkflow({
    name: 'scopes',
    nodes: [
      { id: 'disabled', prompt: 'b', settingSources: [] },
      { id: 'project', prompt: 'a', settingSources: ['project'] },
    ],
  });
  const prepared = await prepareRunAiConfiguration(deps, workflow, '/target-project');
  await expect(
    assertRunCredentials({ ...deps, credentialStore: 'files' }, prepared, {
      cwd: '/target-project',
    })
  ).rejects.toThrow('no usable login');
  expect(checkCredential).toHaveBeenCalledTimes(1);
});

for (const execContext of [
  { kind: 'host' },
  { kind: 'container', containerId: 'runner' },
] as const) {
  test(`native preflight uses resolved execution context: ${execContext.kind}`, async () => {
    const { deps, checkCredential } = fixture({ state: 'usable', source: 'native' });
    const workflow = makeTestResolvedWorkflow({
      name: 'isolated',
      nodes: [{ id: 'ai', prompt: 'hello' }],
    });
    const prepared = await prepareRunAiConfiguration(deps, workflow, '/launch');
    await assertRunCredentials({ ...deps, credentialStore: 'files' }, prepared, {
      cwd: '/execution',
      execContext,
    });
    expect(checkCredential.mock.calls[0]?.[0]).toMatchObject({ cwd: '/execution', execContext });
    if (execContext.kind === 'container')
      expect(checkCredential.mock.calls[0]?.[0].env.PATH).toBeUndefined();
  });
}

test('before its container exists, preflight refuses a stored credential but defers native authentication', async () => {
  const { deps, checkCredential } = fixture({ state: 'not_connected', source: 'native' });
  const workflow = makeTestResolvedWorkflow({ name: 'pending', provider: 'claude' });
  const prepared = await prepareRunAiConfiguration(deps, workflow, '/launch');
  await assertRunCredentials(deps, prepared, 'pending-container');
  await assertRunCredentials({ ...deps, credentialStore: 'files' }, prepared, 'pending-container');
  deps.selectRunCredential.mockResolvedValue(
    stored(async () => ({ state: 'unusable', source: 'archon', evidence: 'revoked' }))
  );
  await expect(assertRunCredentials(deps, prepared, 'pending-container')).rejects.toThrow(
    'credential cannot be used: revoked'
  );
  expect(checkCredential).not.toHaveBeenCalled();
});

describe('model effort preflight', () => {
  const listing: ProviderModelCatalog = {
    state: 'models',
    models: [{ id: 'm', label: 'M', reasoningLevels: ['low', 'high'] }],
  };
  const tierWorkflow = makeTestResolvedWorkflow({
    name: 'tiered',
    nodes: [{ id: 'ai', prompt: 'run', model: 'large' }],
  });

  function effortFixture(model = 'm', catalog: ProviderModelCatalog = listing) {
    const { deps } = fixture();
    deps.loadConfig.mockResolvedValue({
      ...config,
      tiers: { large: { provider: 'claude', model, effort: 'max' } },
    });
    const listRunModels = mock(
      async (_provider: string, _credentials: readonly { vendor: string; name: string }[]) =>
        catalog
    );
    return { deps: { ...deps, listRunModels }, listRunModels };
  }

  test('refuses a tier whose effort the listed model does not offer, naming all of it', async () => {
    const { deps } = effortFixture();
    const prepared = await prepareRunAiConfiguration(deps, tierWorkflow, '/p');
    const refusal = assertRunCredentials(deps, prepared, { cwd: '/p' });
    await expect(refusal).rejects.toBeInstanceOf(RunModelPresetValidationError);
    const error = (await refusal.catch(e => e)) as RunModelPresetValidationError;
    expect(error.issue).toEqual({
      kind: 'effort-not-offered',
      binding: { kind: 'tier', name: 'large' },
      provider: 'claude',
      model: 'm',
      effort: 'max',
      offered: ['low', 'high'],
      field: 'effort',
    });
    expect(error.message).toBe(
      "Tier 'large' sets effort 'max' on claude model 'm', which the model does not offer. Offered: low, high. Change the effort or the model in Settings or with `archon ai tier set`."
    );
  });

  test("a loop body that inherits its group's tier is blamed on that tier", async () => {
    const { deps } = effortFixture();
    const workflow = makeTestResolvedWorkflow({
      name: 'looped',
      nodes: [
        {
          id: 'group',
          model: 'large',
          loop: {
            max_iterations: 2,
            until_bash: 'true',
            nodes: [{ id: 'body', prompt: 'b' }],
          },
        },
      ],
    });
    const prepared = await prepareRunAiConfiguration(deps, workflow, '/p');
    const error = (await assertRunCredentials(deps, prepared, { cwd: '/p' }).catch(
      e => e
    )) as RunModelPresetValidationError;
    expect(error.issue).toMatchObject({ binding: { kind: 'tier', name: 'large' }, model: 'm' });
  });

  test('a node effort is blamed on the node', async () => {
    const { deps } = effortFixture();
    const workflow = makeTestResolvedWorkflow({
      name: 'node-effort',
      nodes: [{ id: 'ai', prompt: 'run', model: 'large', effort: 'minimal' }],
    });
    const prepared = await prepareRunAiConfiguration(deps, workflow, '/p');
    const error = (await assertRunCredentials(deps, prepared, { cwd: '/p' }).catch(
      e => e
    )) as RunModelPresetValidationError;
    expect(error.issue).toMatchObject({
      binding: { kind: 'node', nodeId: 'ai' },
      effort: 'minimal',
    });
  });

  test('a failed listing starts the run and is returned to record; unsupported records nothing', async () => {
    const failed = effortFixture('m', { state: 'failed', reason: 'discovery is down' });
    const prepared = await prepareRunAiConfiguration(failed.deps, tierWorkflow, '/p');
    expect(
      (await assertRunCredentials(failed.deps, prepared, { cwd: '/p' })).modelListings
    ).toEqual([{ provider: 'claude', reason: 'discovery is down' }]);
    const unsupported = effortFixture('m', { state: 'unsupported' });
    expect(
      await assertRunCredentials(
        unsupported.deps,
        await prepareRunAiConfiguration(unsupported.deps, tierWorkflow, '/p'),
        { cwd: '/p' }
      )
    ).toEqual({ credentials: [], modelListings: [] });
  });

  test('a model the listing does not name is not refused', async () => {
    const { deps } = effortFixture('manual-model-id');
    const prepared = await prepareRunAiConfiguration(deps, tierWorkflow, '/p');
    await expect(assertRunCredentials(deps, prepared, { cwd: '/p' })).resolves.toEqual({
      credentials: [],
      modelListings: [],
    });
  });

  test('the listing judged is the one for the credential the run spends', async () => {
    const native = effortFixture('m', { state: 'unsupported' });
    await assertRunCredentials(
      native.deps,
      await prepareRunAiConfiguration(native.deps, tierWorkflow, '/p'),
      { cwd: '/p' }
    );
    expect(native.listRunModels).toHaveBeenCalledWith('claude', []);

    const project = effortFixture('m', { state: 'unsupported' });
    project.deps.selectRunCredential.mockResolvedValue({
      state: 'stored',
      name: 'team',
      scope: 'project',
      kind: 'api_key',
      getStatus: async () => ({ state: 'usable', source: 'archon' }),
    });
    await assertRunCredentials(
      project.deps,
      await prepareRunAiConfiguration(project.deps, tierWorkflow, '/p', { codebaseId: 'cb' }),
      { cwd: '/p' }
    );
    expect(project.listRunModels).toHaveBeenCalledWith('claude', [
      { vendor: 'anthropic', name: 'team' },
    ]);
  });
});
